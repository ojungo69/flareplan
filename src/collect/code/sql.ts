// SQL facts read from literal text only: D1 `prepare()` strings and migration files (spec §8.1).
// Shared by the parser child and the snapshot, so it must stay free of Node and zod imports.

export type SqlOp = "select" | "insert" | "update" | "delete" | "other";

export interface SqlShape {
  op: SqlOp;
  table: string | null;
  /**
   * The write tests the row's state, not only which row: an UPDATE whose WHERE has IS [NOT] NULL or tests a
   * column the UPDATE sets (compare-and-set), a DELETE whose WHERE has IS [NOT] NULL, or INSERT … WHERE NOT EXISTS.
   * A bare AND is not enough: `WHERE date = ? AND time = ?` is a composite key.
   */
  conditional: boolean;
  returning: boolean;
  /** ON CONFLICT, INSERT OR IGNORE/REPLACE or REPLACE: a duplicate does not raise. */
  onConflict: boolean;
  /** ON CONFLICT … DO NOTHING or INSERT OR IGNORE: a duplicate is skipped, so the statement can claim a key. */
  ignoresDuplicate: boolean;
}

/** A `d1.statement` fact keeps at most this much SQL (the schema's cap); longer text is cut. */
export const SQL_FACT_MAX = 500;

const IDENT = String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const NAME = String.raw`(${IDENT}(?:\s*\.\s*${IDENT})?)`;

/** Comments out, whitespace collapsed. A `--` or `/*` inside a string literal or a quoted name is text, not a comment. */
function strip(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === "-" || m[0] === "/" ? " " : m))
    .replace(/\s+/g, " ")
    .trim();
}

/** `main."slots"` → `slots`. */
function unquote(name: string): string {
  const last = name.split(/\s*\.\s*(?=["`[A-Za-z_])/).pop() ?? name;
  return last.replace(/^["`[]|["`\]]$/g, "");
}

function tableAfter(s: string, keyword: string): string | null {
  const m = new RegExp(String.raw`\b${keyword}\s+${NAME}`, "i").exec(s);
  return m?.[1] ? unquote(m[1]) : null;
}

/** The WHERE clause of stripped SQL, without the clauses after it; "" when there is none. */
const whereOf = (s: string) => /\bWHERE\b(.*?)(?:\bRETURNING\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i.exec(s)?.[1] ?? "";

/** Names a clause mentions, lower case, qualifiers dropped; text in string literals is skipped. */
const mentioned = (clause: string) =>
  new Set([...clause.replace(/'(?:[^']|'')*'/g, " ").matchAll(new RegExp(NAME, "g"))].map((m) => unquote(m[1] ?? "").toLowerCase()));

/** The columns an UPDATE assigns: `SET a = ?, b = b + 1, (c, d) = (?, ?)`. */
function setColumns(s: string): Set<string> {
  const set = /\bSET\b(.*?)(?:\bFROM\b|\bWHERE\b|\bRETURNING\b|$)/i.exec(s)?.[1] ?? "";
  return new Set(splitTop(set).flatMap((a) => [...mentioned(a.split("=")[0] ?? "")]));
}

/**
 * Columns the WHERE pins with `col = …`, lower case, when its tests are joined by AND only (tests of other shapes
 * pin nothing); null without a WHERE, or with OR or parentheses, which can widen what it matches.
 */
export function equalityColumns(sql: string): string[] | null {
  const where = whereOf(strip(sql));
  if (where === "" || /[()]|\bOR\b/i.test(where)) return null;
  return where.split(/\bAND\b/i).flatMap((test) => {
    const m = new RegExp(String.raw`^\s*${NAME}\s*==?(?!=)`).exec(test);
    return m?.[1] ? [unquote(m[1]).toLowerCase()] : [];
  });
}

export function classifySql(sql: string): SqlShape {
  const s = strip(sql);
  const first = /^\w+/.exec(s)?.[0]?.toUpperCase();
  const op: SqlOp =
    first === "SELECT" ? "select"
    : first === "INSERT" || first === "REPLACE" ? "insert"
    : first === "UPDATE" ? "update"
    : first === "DELETE" ? "delete"
    : "other";
  const table =
    op === "select" || op === "delete" ? tableAfter(s, "FROM")
    : op === "insert" ? tableAfter(s, "INTO")
    : op === "update" ? tableAfter(s, String.raw`UPDATE(?:\s+OR\s+\w+)?`)
    : null;
  const where = whereOf(s);
  const testsNull = /\bIS\s+(?:NOT\s+)?NULL\b/i.test(where);
  const conditional =
    // An IS NULL test guards a claim only on a column the UPDATE itself sets, and that case is the column test below.
    (op === "update" && [...setColumns(s)].some((c) => mentioned(where).has(c))) ||
    (op === "delete" && testsNull) ||
    (op === "insert" && /\bWHERE\s+NOT\s+EXISTS\b/i.test(s));
  return {
    op,
    table,
    conditional,
    returning: /\bRETURNING\b/i.test(s),
    onConflict: /\bON\s+CONFLICT\b/i.test(s) || /^(?:INSERT\s+OR\s+(?:IGNORE|REPLACE)|REPLACE)\b/i.test(s),
    ignoresDuplicate: /\bON\s+CONFLICT\b.*\bDO\s+NOTHING\b/i.test(s) || /^INSERT\s+OR\s+IGNORE\b/i.test(s),
  };
}

/** The column list of an INSERT, lower case; "all" when it has none (every column is given); null for other statements. */
export function insertColumns(sql: string): string[] | "all" | null {
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s*(\(([^)]*)\))?`, "i").exec(strip(sql));
  if (!m) return null;
  return m[3] === undefined ? "all" : columns(m[3]);
}

function columns(list: string): string[] {
  return list
    .split(",")
    .map((c) => unquote(c.trim().split(/\s+/)[0] ?? "").toLowerCase())
    .filter((c) => c !== "");
}

/** Index of the quote closing the one at `i`, or the end of `s`. */
function closingQuote(s: string, i: number): number {
  const end = s.indexOf(s[i] ?? "", i + 1);
  return end === -1 ? s.length : end;
}

/** The text between the bracket at `open` and its match; quoted text is skipped. */
function balanced(s: string, open: number): string {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"') i = closingQuote(s, i);
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return s.slice(open + 1, i);
  }
  return s.slice(open + 1);
}

function splitTop(body: string, sep = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "'" || c === '"') i = closingQuote(body, i);
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === sep && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/** A UNIQUE or PRIMARY KEY constraint; `primaryKey` marks a PRIMARY KEY that is not also declared UNIQUE. */
export type Constraint = { table: string; columns: string[]; primaryKey: boolean };

// Statements of a migration that change which tables and constraints exist, each anchored at a statement's start.
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s*(\()?`, "i");
const UNIQUE_INDEX = new RegExp(String.raw`^CREATE\s+UNIQUE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}\s*\(`, "i");
// An indexed column of a unique index that is a plain column, not an expression such as `lower(slot)`.
const PLAIN_COLUMN = new RegExp(String.raw`^${IDENT}(?:\s+COLLATE\s+\w+)?(?:\s+(?:ASC|DESC))?$`, "i");
const DROP = new RegExp(String.raw`^DROP\s+(TABLE|INDEX)\s+(?:IF\s+EXISTS\s+)?${NAME}`, "i");
// `RENAME TO t` renames the table; `RENAME [COLUMN] a TO b` a column.
const RENAME = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+RENAME\s+(?:(?:COLUMN\s+)?${NAME}\s+)?TO\s+${NAME}`, "i");

/** The column and table constraints in the body of a CREATE TABLE. */
function tableConstraints(table: string, body: string): Constraint[] {
  const out: Constraint[] = [];
  for (const raw of splitTop(body)) {
    const part = raw.trim().replace(new RegExp(String.raw`^CONSTRAINT\s+${IDENT}\s+`, "i"), "");
    const tableLevel = /^(UNIQUE|PRIMARY\s+KEY)\s*\(([^)]*)\)/i.exec(part);
    if (tableLevel) out.push({ table, columns: columns(tableLevel[2] ?? ""), primaryKey: !/^UNIQUE/i.test(tableLevel[1] ?? "") });
    else if (/\b(?:UNIQUE|PRIMARY\s+KEY)\b/i.test(part)) {
      const column = new RegExp(`^${IDENT}`).exec(part)?.[0];
      if (column) out.push({ table, columns: [unquote(column).toLowerCase()], primaryKey: !/\bUNIQUE\b/i.test(part) });
    }
  }
  return out;
}

/**
 * The tables one database's migrations leave, by lower-case name, with their UNIQUE and PRIMARY KEY constraints
 * (column or table level, CREATE UNIQUE INDEX). The statements are replayed in the order the files run, following
 * DROP TABLE, DROP INDEX and ALTER TABLE … RENAME, so the table rebuild drizzle-kit and Prisma write (CREATE TABLE
 * __new_t …; DROP TABLE t; ALTER TABLE __new_t RENAME TO t) leaves the new table's constraints on t, even when an
 * earlier file created t. `whole` is false for a table whose history they do not show (renamed from a table they do
 * not create, or only given an index, or given a unique index on an expression or a partial one): it may have
 * constraints they do not list.
 */
export function migratedTables(sqlTexts: string[]): Map<string, { whole: boolean; constraints: Constraint[] }> {
  const tables = new Map<string, { whole: boolean; constraints: (Constraint & { index?: string })[] }>();
  for (const s of sqlTexts.flatMap((text) => splitTop(strip(text), ";").map((x) => x.trim()))) {
    let m: RegExpExecArray | null;
    if ((m = CREATE_TABLE.exec(s))) {
      const table = unquote(m[2] ?? "");
      // IF NOT EXISTS on a table that is already there changes nothing.
      if (m[1] && tables.has(table.toLowerCase())) continue;
      tables.set(table.toLowerCase(), { whole: true, constraints: m[3] ? tableConstraints(table, balanced(s, m.index + m[0].length - 1)) : [] });
    } else if ((m = UNIQUE_INDEX.exec(s))) {
      const table = unquote(m[2] ?? "");
      const t = tables.get(table.toLowerCase()) ?? { whole: false, constraints: [] };
      const open = m.index + m[0].length - 1;
      const list = balanced(s, open);
      // One on an expression or a partial one (WHERE) makes some duplicates conflict, but on no columns read here.
      if (/\bWHERE\b/i.test(s.slice(open + list.length + 2)) || !splitTop(list).every((c) => PLAIN_COLUMN.test(c.trim()))) t.whole = false;
      else t.constraints.push({ table, columns: columns(list), primaryKey: false, index: unquote(m[1] ?? "").toLowerCase() });
      tables.set(table.toLowerCase(), t);
    } else if ((m = DROP.exec(s))) {
      // A table's indexes go with it.
      const name = unquote(m[2] ?? "").toLowerCase();
      if (/^TABLE$/i.test(m[1] ?? "")) tables.delete(name);
      else for (const t of tables.values()) t.constraints = t.constraints.filter((c) => c.index !== name);
    } else if ((m = RENAME.exec(s))) {
      const from = unquote(m[1] ?? "").toLowerCase();
      const to = unquote(m[3] ?? "");
      const t = tables.get(from);
      if (m[2]) {
        const [a, b] = [unquote(m[2]).toLowerCase(), to.toLowerCase()];
        for (const c of t?.constraints ?? []) c.columns = c.columns.map((col) => (col === a ? b : col));
        continue;
      }
      tables.delete(from);
      tables.set(to.toLowerCase(), { whole: t?.whole ?? false, constraints: (t?.constraints ?? []).map((c) => ({ ...c, table: to })) });
    }
  }
  return tables;
}
