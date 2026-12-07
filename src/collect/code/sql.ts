// SQL facts read from literal text only: D1 `prepare()` strings and migration files (spec §8.1).
// Shared by the parser child and the snapshot, so it must stay free of Node and zod imports.

export type SqlOp = "select" | "insert" | "update" | "delete" | "other";

export interface SqlShape {
  op: SqlOp;
  table: string | null;
  /**
   * The write tests the row's state, not only which row: an UPDATE whose WHERE tests a column the UPDATE sets
   * (compare-and-set), a DELETE whose WHERE has IS [NOT] NULL, or INSERT … WHERE NOT EXISTS. A test of a column the
   * UPDATE does not set (`deleted_at IS NULL`) stays true for every racer, and a bare AND is not enough:
   * `WHERE date = ? AND time = ?` is a composite key.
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

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const NAME = String.raw`(${IDENT}(?:\s*\.\s*${IDENT})?)`;

/**
 * Comments out, string literals blanked to `''`, whitespace collapsed: no keyword or `?` inside a string is read as
 * SQL. A `--` or `/*` inside a string literal or a quoted name is text, not a comment.
 */
function strip(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60[^\x60]*\x60|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === "-" || m[0] === "/" ? " " : m[0] === "'" ? "''" : m))
    .replace(/\s+/g, " ")
    .trim();
}

/** Keep offsets while hiding quoted names from keyword searches. */
const maskNames = (s: string) => s.replace(/"(?:[^"]|"")*"|\x60[^\x60]*\x60|\[[^\]]*\]/g, (name) => "~".repeat(name.length));

/** Stripped SQL with each parameter written `?N`, numbered as SQLite does (a bare `?` takes the largest number so far plus one). */
function numbered(sql: string): { s: string; params: number } {
  let params = 0;
  const s = strip(sql).replace(/"[^"]*"|`[^`]*`|\[[^\]]*\]|\?(\d*)/g, (m, n: string | undefined) => {
    if (m[0] !== "?") return m;
    const k = n ? Number(n) : params + 1;
    params = Math.max(params, k);
    return `?${k}`;
  });
  return { s, params };
}

/** How many arguments the statement's `bind()` must give: its largest parameter number. */
export const paramCount = (sql: string): number => numbered(sql).params;

// A value two statements can be compared on: a parameter, numbered (`?N`), or a number.
// shortcut: string literals are blanked, so a key written as a string ('cron') is never the same value; keep literal
// texts if real code pins a key that way.
const VALUE = String.raw`\?\d+|-?\d+(?:\.\d+)?`;

/** `main."slots"` → `slots`; `"booking.guard"` → `booking.guard`. */
function unquote(name: string): string {
  const trimmed = name.trim();
  let lastDot = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i]!;
    if (c === '"' || c === "\x60" || c === "[") i = closingQuote(trimmed, i);
    else if (c === ".") lastDot = i;
  }
  const part = (lastDot === -1 ? trimmed : trimmed.slice(lastDot + 1)).trim();
  if (part.startsWith('"') && part.endsWith('"')) return part.slice(1, -1).replaceAll('""', '"');
  if (part.startsWith("\x60") && part.endsWith("\x60")) return part.slice(1, -1).replaceAll("\x60\x60", "\x60");
  if (part.startsWith("[") && part.endsWith("]")) return part.slice(1, -1);
  return part;
}

function tableAfter(s: string, keyword: string): string | null {
  const m = new RegExp(String.raw`\b${keyword}\s+${NAME}`, "i").exec(s);
  return m?.[1] ? unquote(m[1]) : null;
}

/** The WHERE clause of stripped SQL, without the clauses after it; "" when there is none. */
function whereOf(s: string): string {
  const m = /\bWHERE\b(.*?)(?:\bRETURNING\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i.exec(maskNames(s));
  return m ? s.slice(m.index + 5, m.index + 5 + m[1]!.length) : "";
}

/** Names a clause mentions, lower case, qualifiers dropped; text in string literals is skipped. */
const mentioned = (clause: string) =>
  new Set([...clause.replace(/'(?:[^']|'')*'/g, " ").matchAll(new RegExp(NAME, "g"))].map((m) => unquote(m[1] ?? "").toLowerCase()));

/** The columns an UPDATE assigns: `SET a = ?, b = b + 1, (c, d) = (?, ?)`. */
function setColumns(s: string): Set<string> {
  const m = /\bSET\b(.*?)(?:\bFROM\b|\bWHERE\b|\bRETURNING\b|$)/i.exec(maskNames(s));
  const set = m ? s.slice(m.index + 3, m.index + 3 + m[1]!.length) : "";
  return new Set(splitTop(set).flatMap((a) => [...mentioned(a.split("=")[0] ?? "")]));
}

/** The columns an UPDATE sets, lower case. */
export const updatedColumns = (sql: string): Set<string> => setColumns(strip(sql));

/** Columns potentially tested by a SELECT, even when its predicate supplies no comparable values. */
export const predicateColumns = (sql: string): Set<string> => mentioned(whereOf(strip(sql)));

/**
 * The value the WHERE pins each column to with `col = ?N` or `col = <number>`, by lower-case name, when its tests are
 * joined by AND only. A column compared with anything else (another column, an expression, a string) is not pinned
 * to a value this can compare, and nothing is pinned without a WHERE or with OR or parentheses, which can widen it.
 */
export function pinnedValues(sql: string): Map<string, string> {
  const where = whereOf(numbered(sql).s);
  const keywords = maskNames(where);
  if (where === "" || /[()]|\b(?:OR|BETWEEN|CASE)\b/i.test(keywords)) return new Map();
  const cuts = [...keywords.matchAll(/\bAND\b/gi)].map((m) => m.index);
  const tests = cuts.concat(where.length).map((end, i) => where.slice(i === 0 ? 0 : cuts[i - 1]! + 3, end));
  return new Map(
    tests.flatMap((test) => {
      const m = new RegExp(String.raw`^\s*${NAME}\s*==?\s*(${VALUE})\s*$`).exec(test);
      return m?.[1] && m[2] ? [[unquote(m[1]).toLowerCase(), m[2]] as const] : [];
    }),
  );
}

/**
 * The value a one-row `INSERT … (columns) VALUES (…)` gives each column, as pinnedValues writes it; none for other
 * statements.
 * shortcut: without a column list the values follow the table's column order, which is not read here, so such an
 * INSERT gives none; read the order from the migrations if that hides real constraints.
 */
export function insertedValues(sql: string): Map<string, string> {
  const { s } = numbered(sql);
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s*\(([^)]*)\)\s*VALUES\s*\(`, "i").exec(s);
  if (!m) return new Map();
  const open = m.index + m[0].length - 1;
  const row = balanced(s, open);
  const names = columns(m[2] ?? "");
  const values = splitTop(row).map((v) => v.trim());
  // A second row gives the same columns other values.
  if (names.length !== values.length || /^\s*,/.test(s.slice(open + row.length + 2))) return new Map();
  return new Map(names.flatMap((c, i) => (new RegExp(`^(?:${VALUE})$`).test(values[i]!) ? [[c, values[i]!] as const] : [])));
}

export function classifySql(sql: string): SqlShape {
  const s = strip(sql);
  const keywords = maskNames(s);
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
  const testsNull = /\bIS\s+(?:NOT\s+)?NULL\b/i.test(maskNames(where));
  const conditional =
    // An IS NULL test guards a claim only on a column the UPDATE itself sets, and that case is the column test below.
    (op === "update" && [...setColumns(s)].some((c) => mentioned(where).has(c))) ||
    (op === "delete" && testsNull) ||
    (op === "insert" && /\bWHERE\s+NOT\s+EXISTS\b/i.test(keywords));
  return {
    op,
    table,
    conditional,
    returning: /\bRETURNING\b/i.test(keywords),
    onConflict: /\bON\s+CONFLICT\b/i.test(keywords) || /^(?:INSERT\s+OR\s+(?:IGNORE|REPLACE)|REPLACE)\b/i.test(s),
    ignoresDuplicate: /\bON\s+CONFLICT\b.*\bDO\s+NOTHING\b/i.test(keywords) || /^INSERT\s+OR\s+IGNORE\b/i.test(s),
  };
}

/** The column list of an INSERT, lower case; "all" when it has none (every column is given); null for other statements. */
export function insertColumns(sql: string): string[] | "all" | null {
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s*(\(([^)]*)\))?`, "i").exec(strip(sql));
  if (!m) return null;
  return m[3] === undefined ? "all" : columns(m[3]);
}

/** The INSERT names its own conflict handling (`INSERT OR …`, an upsert), which overrides a constraint's ON CONFLICT. */
export const ownsConflict = (sql: string): boolean => /^(?:INSERT\s+OR\s+\w+|REPLACE)\b|\bON\s+CONFLICT\b/i.test(maskNames(strip(sql)));

/** Whether the statement uses SQLite's `INSERT OR IGNORE` conflict clause, which propagates into trigger bodies. */
export const isInsertOrIgnore = (sql: string): boolean => /^INSERT\s+OR\s+IGNORE\b/i.test(strip(sql));

/** The leading name of each entry of a column list, lower case: `a, "b c" COLLATE NOCASE DESC` → `a`, `b c`. */
function columns(list: string): string[] {
  return [...list.matchAll(new RegExp(String.raw`(?:^|,)\s*(${IDENT})`, "g"))].map((m) => unquote(m[1] ?? "").toLowerCase());
}

/** Index of the quote closing the one at `i`, or the end of `s`. */
function closingQuote(s: string, i: number): number {
  const open = s[i]!;
  let end = s.indexOf(open === "[" ? "]" : open, i + 1);
  if (open !== "[") while (end !== -1 && s[end + 1] === open) end = s.indexOf(open, end + 2);
  return end === -1 ? s.length : end;
}

/** The text between the bracket at `open` and its match; quoted text is skipped. */
function balanced(s: string, open: number): string {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"' || c === "[" || c === "\x60") i = closingQuote(s, i);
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
    if (c === "'" || c === '"' || c === "[" || c === "\x60") i = closingQuote(body, i);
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

const CREATE_TRIGGER_START = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER(?=\s|["\x60\[]|$)/i;
const IDENT_CHAR = /[\w$\u0080-\uffff]/;
const RAISE_IGNORE = /(?<![\w$:@\u0080-\uffff])RAISE\s*\(\s*IGNORE\s*\)/i;
const RAISE_ABORT = /(?<![\w$:@\u0080-\uffff])RAISE\s*\(\s*(?:ABORT|FAIL|ROLLBACK)(?![\w$\u0080-\uffff])/i;

/**
 * Split stripped SQL into top-level statements, keeping `CREATE TRIGGER ... BEGIN ... END;` intact even when
 * its body contains multiple `;`-terminated statements or `CASE ... END` expressions.
 */
function splitStatements(sql: string): string[] {
  const masked = maskNames(sql);
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inTrigger = false;
  let caseDepth = 0;
  let afterSemi = false;
  let prevNonSpace = "";
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]!;
    if (/\s/.test(c)) continue;
    if (c === "(") {
      depth++;
      afterSemi = false;
      prevNonSpace = c;
    } else if (c === ")") {
      depth = Math.max(0, depth - 1);
      afterSemi = false;
      prevNonSpace = c;
    } else if (c === ";") {
      if (depth === 0 && !inTrigger) {
        parts.push(sql.slice(start, i));
        start = i + 1;
      } else if (depth === 0 && inTrigger) {
        afterSemi = true;
      }
      prevNonSpace = c;
    } else if (c === ":" || c === "@") {
      while (i + 1 < masked.length && IDENT_CHAR.test(masked[i + 1]!)) i++;
      afterSemi = false;
      prevNonSpace = "W";
    } else if (IDENT_CHAR.test(c)) {
      let end = i + 1;
      while (end < masked.length && IDENT_CHAR.test(masked[end]!)) end++;
      const word = masked.slice(i, end).toUpperCase();
      if (prevNonSpace !== ".") {
        if (!inTrigger) {
          if (depth === 0 && word === "BEGIN" && CREATE_TRIGGER_START.test(masked.slice(start, i).trimStart())) {
            inTrigger = true;
            caseDepth = 0;
            afterSemi = false;
          }
        } else if (word === "CASE") {
          caseDepth++;
          afterSemi = false;
        } else if (word === "END") {
          if (caseDepth > 0) {
            caseDepth--;
            afterSemi = false;
          } else if (depth === 0 && afterSemi) {
            inTrigger = false;
            afterSemi = false;
          }
        } else {
          afterSemi = false;
        }
      } else {
        afterSemi = false;
      }
      prevNonSpace = "W";
      i = end - 1;
    } else {
      afterSemi = false;
      prevNonSpace = c;
    }
  }
  parts.push(sql.slice(start));
  return parts;
}

/** Extract the statements inside a trigger's `BEGIN ... END` block, or null if no `BEGIN` is found. */
function triggerBodyStatements(rest: string, maskedRest: string): string[] | null {
  let depth = 0;
  let beginEnd = -1;
  let prevNonSpace = "";
  for (let i = 0; i < maskedRest.length; i++) {
    const c = maskedRest[i]!;
    if (/\s/.test(c)) continue;
    if (c === "(") {
      depth++;
      prevNonSpace = c;
    } else if (c === ")") {
      depth = Math.max(0, depth - 1);
      prevNonSpace = c;
    } else if (c === ":" || c === "@") {
      while (i + 1 < maskedRest.length && IDENT_CHAR.test(maskedRest[i + 1]!)) i++;
      prevNonSpace = "W";
    } else if (IDENT_CHAR.test(c)) {
      let end = i + 1;
      while (end < maskedRest.length && IDENT_CHAR.test(maskedRest[end]!)) end++;
      if (depth === 0 && prevNonSpace !== "." && maskedRest.slice(i, end).toUpperCase() === "BEGIN") {
        beginEnd = end;
        break;
      }
      prevNonSpace = "W";
      i = end - 1;
    } else {
      prevNonSpace = c;
    }
  }
  if (beginEnd === -1) return null;
  const body = rest.slice(beginEnd).replace(/(?<![\w$:@\u0080-\uffff.])END\s*$/i, "");
  return splitTop(body, ";")
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * A UNIQUE or PRIMARY KEY constraint; `primaryKey` marks a PRIMARY KEY that is not also declared UNIQUE. `ownConflict`
 * marks one written with its own ON CONFLICT REPLACE or IGNORE: an INSERT that names no conflict handling of its own
 * then overwrites the row or skips silently instead of failing.
 */
export type Constraint = { table: string; columns: string[]; primaryKey: boolean; ownConflict: boolean };

/** Hide expressions in parentheses so CHECK, generated values, and REFERENCES arguments are not column clauses. */
const columnClauses = (s: string): string => {
  const masked = maskNames(s);
  let out = "";
  let depth = 0;
  for (const c of masked) {
    if (c === "(") depth++;
    out += depth > 0 ? "~" : c;
    if (c === ")") depth--;
  }
  return out;
};

// Statements of a migration that change which tables and constraints exist, each anchored at a statement's start.
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s*(\()?`, "i");
const INDEX = new RegExp(String.raw`^CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}\s*\(`, "i");
// An indexed column of a unique index that is a plain column, not an expression such as `lower(slot)`.
const PLAIN_COLUMN = new RegExp(String.raw`^${IDENT}(?:\s+COLLATE\s+\w+)?(?:\s+(?:ASC|DESC))?$`, "i");
const DROP = new RegExp(String.raw`^DROP\s+(TABLE|INDEX|TRIGGER)(?:\s+IF\s+EXISTS)?(?:\s+|(?=["\x60\[]))${NAME}`, "i");
// `RENAME TO t` renames the table; `RENAME [COLUMN] a TO b` a column.
const RENAME = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+RENAME\s+(?:(?:COLUMN\s+)?${NAME}\s+)?TO\s+${NAME}`, "i");
const ADD_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+ADD\s+(?:COLUMN\s+)?`, "i");
const DROP_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+DROP\s+(?:COLUMN\s+)?${NAME}$`, "i");
const TRIGGER = new RegExp(
  String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER(?:\s+(IF\s+NOT\s+EXISTS))?(?:\s+|(?=["\x60\[]))${NAME}(?:\s+|(?<=["\x60\]]))(?:(BEFORE|AFTER|INSTEAD\s+OF)\s+)?(INSERT|UPDATE(?:\s+OF(?:\s+|(?=["\x60\[]))${IDENT}(?:\s*,\s*${IDENT})*)?|DELETE)(?:\s+|(?<=["\x60\]]))ON(?:\s+|(?=["\x60\[]))${NAME}(?=\s|$|(?<=["\x60\]])(?:FOR\b|WHEN\b|BEGIN\b))`,
  "i",
);

// Only a fixed non-null literal establishes that competing inserts receive the same omitted value.
const DEFAULT_LITERAL = /^(?:x?''|"(?:[^"]|"")*"|[+-]?\s*(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)|TRUE|FALSE)(?=\s|$)/i;

export type ColumnDefault = "fixed" | "unknown";

function columnDefault(rest: string, clauses: string): ColumnDefault | undefined {
  const clause = [...clauses.matchAll(/\b(SET\s+)?DEFAULT\b/gi)].find((m) => !m[1]);
  if (!clause) return undefined;
  const tail = rest.slice(clause.index + clause[0].length).trimStart();
  const wrapped = tail.startsWith("(");
  const value = wrapped ? balanced(tail, 0).trim() : tail;
  const literal = /^(?:NULL)(?=\s|$)/i.exec(value) ?? DEFAULT_LITERAL.exec(value);
  if (!literal || (wrapped && literal[0] !== value)) return "unknown";
  return literal[0].toUpperCase() === "NULL" ? undefined : "fixed";
}

/** The column and table constraints in the body of a CREATE TABLE. */
function tableDefinition(
  table: string,
  body: string,
): { constraints: Constraint[]; defaults: Map<string, ColumnDefault>; hasChecks: boolean; hasForeignKeys: boolean } {
  const constraints: Constraint[] = [];
  const defaults = new Map<string, ColumnDefault>();
  let hasChecks = false;
  let hasForeignKeys = false;
  for (const raw of splitTop(body)) {
    const part = raw.trim().replace(new RegExp(String.raw`^CONSTRAINT\s+${IDENT}\s+`, "i"), "");
    const tableLevel = /^(UNIQUE|PRIMARY\s+KEY)\s*\(([^)]*)\)/i.exec(part);
    const partClauses = columnClauses(part);
    const ownConflict = /\bON\s+CONFLICT\s+(?:REPLACE|IGNORE)\b/i.test(partClauses);
    if (tableLevel) constraints.push({ table, columns: columns(tableLevel[2] ?? ""), primaryKey: !/^UNIQUE/i.test(tableLevel[1] ?? ""), ownConflict });
    else if (/^CHECK\s*\(/i.test(part)) hasChecks = true;
    else if (/^FOREIGN\s+KEY\b/i.test(partClauses)) hasForeignKeys = true;
    else {
      // Read after the column's name, so a column named "unique" declares nothing.
      const column = new RegExp(`^${IDENT}`).exec(part)?.[0] ?? "";
      if (!column) continue;
      const col = unquote(column).toLowerCase();
      const rest = part.slice(column.length);
      const clauses = columnClauses(rest);
      if (/\b(?:UNIQUE|PRIMARY\s+KEY)\b/i.test(clauses)) constraints.push({ table, columns: [col], primaryKey: !/\bUNIQUE\b/i.test(clauses), ownConflict });
      if (/\b(?:CHECK|NOT\s+NULL)\b/i.test(clauses)) hasChecks = true;
      if (/\bREFERENCES\b/i.test(clauses)) hasForeignKeys = true;
      const gen = /\bAS\b/i.exec(clauses);
      const generated = Boolean(gen && rest.slice(gen.index + gen[0].length).trimStart().startsWith("("));
      const value = generated ? "unknown" : columnDefault(rest, clauses);
      if (value) defaults.set(col, value);
    }
  }
  return { constraints, defaults, hasChecks, hasForeignKeys };
}

/**
 * The tables one database's migrations leave, by lower-case name, with their UNIQUE and PRIMARY KEY constraints
 * (column or table level, CREATE UNIQUE INDEX). The statements are replayed in the order the files run, following
 * DROP TABLE, DROP INDEX, ALTER TABLE … ADD COLUMN and RENAME, so the table rebuild drizzle-kit and Prisma write (CREATE TABLE
 * __new_t …; DROP TABLE t; ALTER TABLE __new_t RENAME TO t) leaves the new table's constraints on t, even when an
 * earlier file created t. `whole` is false for a table whose history they do not show (renamed from a table they do
 * not create, or only given an index, or given a unique index on an expression or a partial one): it may have
 * constraints they do not list.
 */
export function migratedTables(sqlTexts: string[]) {
  type TableState = {
    whole: boolean;
    constraints: (Constraint & { index?: string })[];
    defaults: Map<string, ColumnDefault>;
    hasChecks: boolean;
    hasForeignKeys: boolean;
    strict: boolean;
    canSkipInsert: boolean;
    canAbortInsert: boolean;
    canAbortNonIgnoreInsert: boolean;
  };
  const emptyTable = (): TableState => ({
    whole: false,
    constraints: [],
    defaults: new Map<string, ColumnDefault>(),
    hasChecks: false,
    hasForeignKeys: false,
    strict: false,
    canSkipInsert: false,
    canAbortInsert: false,
    canAbortNonIgnoreInsert: false,
  });
  const tables = new Map<string, TableState>();
  // Every index and trigger, by lower-case name -> its table: both namespaces are schema-wide.
  const indexes = new Map<string, string>();
  type TriggerState = {
    table: string;
    isInsert: boolean;
    isAfter: boolean;
    hasRaiseIgnore: boolean;
    hasRaiseAbort: boolean;
    bodyStmts: string[] | null;
  };
  const triggers = new Map<string, TriggerState>();
  for (const s of sqlTexts.flatMap((text) => splitStatements(strip(text)).map((x) => x.trim()))) {
    let m: RegExpExecArray | null;
    if ((m = CREATE_TABLE.exec(s))) {
      const table = unquote(m[2] ?? "");
      // IF NOT EXISTS on a table that is already there changes nothing.
      if (m[1] && tables.has(table.toLowerCase())) continue;
      const open = m[0].length - 1;
      const body = m[3] ? balanced(s, open) : "";
      const tail = m[3] ? maskNames(s.slice(open + body.length + 2)) : "";
      const def = tableDefinition(table, body);
      tables.set(table.toLowerCase(), {
        ...emptyTable(),
        whole: !!m[3],
        ...def,
        hasChecks: def.hasChecks || /\bWITHOUT\s+ROWID\b/i.test(tail),
        strict: /\bSTRICT\b/i.test(tail),
      });
    } else if ((m = INDEX.exec(s))) {
      const index = unquote(m[3] ?? "").toLowerCase();
      // IF NOT EXISTS on a name an index already has changes nothing.
      if (m[2] && indexes.has(index)) continue;
      const table = unquote(m[4] ?? "");
      indexes.set(index, table.toLowerCase());
      if (!m[1]) continue;
      const t = tables.get(table.toLowerCase()) ?? emptyTable();
      const open = m.index + m[0].length - 1;
      const list = balanced(s, open);
      // One on an expression or a partial one (WHERE) makes some duplicates conflict, but on no columns read here.
      if (/\bWHERE\b/i.test(s.slice(open + list.length + 2)) || !splitTop(list).every((c) => PLAIN_COLUMN.test(c.trim()))) t.whole = false;
      else t.constraints.push({ table, columns: columns(list), primaryKey: false, ownConflict: false, index });
      tables.set(table.toLowerCase(), t);
    } else if ((m = DROP.exec(s))) {
      // A table's indexes and triggers go with it.
      const kind = (m[1] ?? "").toUpperCase();
      const name = unquote(m[2] ?? "").toLowerCase();
      if (kind === "TABLE") {
        tables.delete(name);
        for (const [index, table] of indexes) if (table === name) indexes.delete(index);
        for (const [trigger, tr] of triggers) if (tr.table === name) triggers.delete(trigger);
      } else if (kind === "INDEX") {
        indexes.delete(name);
        for (const t of tables.values()) t.constraints = t.constraints.filter((c) => c.index !== name);
      } else {
        triggers.delete(name);
      }
    } else if ((m = ADD_COLUMN.exec(s))) {
      const name = unquote(m[1] ?? "");
      const t = tables.get(name.toLowerCase());
      if (t) {
        const added = tableDefinition(name, s.slice(m[0].length));
        for (const [col, value] of added.defaults) t.defaults.set(col, value);
        if (added.hasChecks) t.hasChecks = true;
        if (added.hasForeignKeys) t.hasForeignKeys = true;
      }
    } else if ((m = DROP_COLUMN.exec(s))) {
      tables.get(unquote(m[1]!).toLowerCase())?.defaults.delete(unquote(m[2]!).toLowerCase());
    } else if ((m = TRIGGER.exec(s))) {
      const trigger = unquote(m[2] ?? "").toLowerCase();
      if (m[1] && triggers.has(trigger)) continue;
      const table = unquote(m[5] ?? "").toLowerCase();
      const rest = s.slice(m[0].length);
      const maskedRest = maskNames(rest);
      const isInsert = /^INSERT$/i.test(m[4] ?? "");
      const isAfter = /^AFTER$/i.test(m[3] ?? "");
      triggers.set(trigger, {
        table,
        isInsert,
        isAfter,
        // Inspect both WHEN and BEGIN ... END: SQLite allows RAISE(...) inside WHEN expressions too.
        hasRaiseIgnore: isInsert && RAISE_IGNORE.test(maskedRest),
        hasRaiseAbort: isInsert && RAISE_ABORT.test(maskedRest),
        bodyStmts: isInsert ? triggerBodyStatements(rest, maskedRest) : [],
      });
    } else if ((m = RENAME.exec(s))) {
      const from = unquote(m[1] ?? "").toLowerCase();
      const to = unquote(m[3] ?? "");
      const t = tables.get(from);
      if (m[2]) {
        const [a, b] = [unquote(m[2]).toLowerCase(), to.toLowerCase()];
        for (const c of t?.constraints ?? []) c.columns = c.columns.map((col) => (col === a ? b : col));
        const value = t?.defaults.get(a);
        if (t && value) {
          t.defaults.delete(a);
          t.defaults.set(b, value);
        }
        continue;
      }
      tables.delete(from);
      tables.set(to.toLowerCase(), {
        ...emptyTable(),
        whole: t?.whole ?? false,
        constraints: (t?.constraints ?? []).map((c) => ({ ...c, table: to })),
        defaults: t?.defaults ?? new Map(),
        hasChecks: t?.hasChecks ?? false,
        hasForeignKeys: t?.hasForeignKeys ?? false,
        strict: t?.strict ?? false,
      });
      for (const [index, table] of indexes) if (table === from) indexes.set(index, to.toLowerCase());
      for (const tr of triggers.values()) if (tr.table === from) tr.table = to.toLowerCase();
    }
  }
  const insertTriggerTables = new Set([...triggers.values()].filter((tr) => tr.isInsert).map((tr) => tr.table));
  for (const tr of triggers.values()) {
    if (!tr.isInsert) continue;
    const skips = !tr.isAfter && tr.hasRaiseIgnore;
    let abortsAny = tr.hasRaiseAbort;
    let abortsNonIgnore = tr.hasRaiseAbort;
    if (tr.bodyStmts === null) {
      abortsAny = true;
      abortsNonIgnore = true;
    } else {
      for (const stmt of tr.bodyStmts) {
        const stmtShape = classifySql(stmt);
        if (stmtShape.op === "select") continue;
        if (stmtShape.op === "insert" && !/^(?:REPLACE|INSERT\s+OR\s+REPLACE)\b/i.test(stmt)) {
          const destName = stmtShape.table?.toLowerCase();
          const dest = destName ? tables.get(destName) : undefined;
          // Foreign keys, STRICT type checks and cascading triggers can abort even under outer INSERT OR IGNORE.
          if (!dest?.whole || dest.hasForeignKeys || dest.strict || insertTriggerTables.has(destName!)) {
            abortsAny = true;
            abortsNonIgnore = true;
            continue;
          }
          // Outer ON CONFLICT DO NOTHING / plain INSERT do not suppress constraints inside a trigger body.
          if (!/^INSERT\s+OR\s+IGNORE\b/i.test(stmt)) {
            const maskedStmt = maskNames(stmt);
            const untargetedDoNothing = !/\bON\s+CONFLICT\s*\(/i.test(maskedStmt) && /\bON\s+CONFLICT\s+DO\s+NOTHING\b/i.test(maskedStmt);
            if (dest.hasChecks) {
              abortsNonIgnore = true;
            } else if (!untargetedDoNothing) {
              const supplied = insertColumns(stmt);
              if (supplied === null || dest.constraints.some((c) => supplied === "all" || c.columns.every((col) => supplied.includes(col) || dest.defaults.has(col)))) {
                abortsNonIgnore = true;
              }
            }
          }
          continue;
        }
        abortsAny = true;
        abortsNonIgnore = true;
      }
    }
    if (!skips && !abortsAny && !abortsNonIgnore) continue;
    const t = tables.get(tr.table) ?? emptyTable();
    if (skips) t.canSkipInsert = true;
    if (abortsAny) t.canAbortInsert = true;
    if (abortsNonIgnore) t.canAbortNonIgnoreInsert = true;
    tables.set(tr.table, t);
  }
  return tables;
}
