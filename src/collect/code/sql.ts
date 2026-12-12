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
  /** INSERT OR REPLACE or REPLACE INTO: deletes conflicting rows before inserting. */
  replaces: boolean;
  /** INSERT … ON CONFLICT … DO UPDATE: updates conflicting rows in place. */
  upserts: boolean;
}

/** A `d1.statement` fact keeps at most this much SQL (the schema's cap); longer text is cut. */
export const SQL_FACT_MAX = 500;

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[[^\]]+\]|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)`;
const NAME = String.raw`(${IDENT}(?:\s*\.\s*${IDENT})?)`;
const WINDOW_CLAUSE_AFTER = new RegExp(String.raw`^\s+${IDENT}\s+AS\s*\(`, "i");

/**
 * Comments out, string literals blanked to `''`, whitespace collapsed: no keyword or `?` inside a string is read as
 * SQL. A `--` or `/*` inside a string literal or a quoted name is text, not a comment.
 */
function strip(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60[^\x60]*\x60|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) => (m[0] === "-" || m[0] === "/" ? " " : m[0] === "'" ? "''" : m))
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

function unquotePart(part: string): string {
  const trimmed = part.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replaceAll('""', '"');
  if (trimmed.startsWith("\x60") && trimmed.endsWith("\x60")) return trimmed.slice(1, -1).replaceAll("\x60\x60", "\x60");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}

function splitQualified(name: string): { schema: string | null; name: string } {
  const trimmed = name.trim();
  let lastDot = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i]!;
    if (c === '"' || c === "\x60" || c === "[") i = closingQuote(trimmed, i);
    else if (c === ".") lastDot = i;
  }
  if (lastDot === -1) return { schema: null, name: unquotePart(trimmed) };
  return { schema: unquotePart(trimmed.slice(0, lastDot)), name: unquotePart(trimmed.slice(lastDot + 1)) };
}

/** `main."slots"` → `slots`; `"booking.guard"` → `booking.guard`. */
const unquote = (name: string): string => splitQualified(name).name;

function tableAfter(s: string, keyword: string): string | null {
  const m = new RegExp(String.raw`\b${keyword}\s+${NAME}`, "i").exec(s);
  return m?.[1] ? unquote(m[1]) : null;
}

/** Top-level WHERE clause of stripped SQL, ignoring subqueries and compound statements. */
function outerWhere(s: string): { found: boolean; ambiguous: boolean; clause: string } {
  const masked = maskNames(s);
  let depth = 0;
  let unbalanced = false;
  let ambiguous = false;
  let whereStart = -1;
  let whereEnd = -1;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) unbalanced = true;
      else depth--;
      continue;
    }
    if (depth === 0 && ch === ";") {
      if (whereStart >= 0 && whereEnd === -1) whereEnd = i;
      if (masked.slice(i + 1).trim() !== "") ambiguous = true;
      continue;
    }
    if (depth === 0 && /[A-Za-z]/.test(ch) && (i === 0 || !IDENT_CHAR.test(masked[i - 1]!))) {
      let end = i + 1;
      while (end < masked.length && IDENT_CHAR.test(masked[end]!)) end++;
      const word = masked.slice(i, end).toUpperCase();
      if (word === "WHERE") {
        if (whereStart === -1) whereStart = end;
        else ambiguous = true;
      } else if (word === "UNION" || word === "INTERSECT" || word === "EXCEPT") {
        if (whereStart >= 0 && whereEnd === -1) whereEnd = i;
        ambiguous = true;
      } else if (word === "RETURNING" || word === "HAVING" || word === "LIMIT") {
        if (whereStart >= 0 && whereEnd === -1) whereEnd = i;
      } else if (word === "WINDOW" && WINDOW_CLAUSE_AFTER.test(s.slice(end))) {
        if (whereStart >= 0 && whereEnd === -1) whereEnd = i;
      } else if ((word === "GROUP" || word === "ORDER") && /^\s+BY(?![\w$\u0080-\uffff])/i.test(masked.slice(end))) {
        if (whereStart >= 0 && whereEnd === -1) whereEnd = i;
      }
      i = end - 1;
    }
  }
  if (depth !== 0 || unbalanced) return { found: true, ambiguous: true, clause: "" };
  if (ambiguous) return { found: whereStart >= 0, ambiguous: true, clause: "" };
  if (whereStart === -1) return { found: false, ambiguous: false, clause: "" };
  return { found: true, ambiguous: false, clause: s.slice(whereStart, whereEnd === -1 ? s.length : whereEnd) };
}

/** The WHERE clause of stripped SQL, without the clauses after it; "" when there is none or the clause is ambiguous. */
function whereOf(s: string): string {
  const w = outerWhere(s);
  return w.ambiguous || !w.found ? "" : w.clause;
}

/** SQLite folds only ASCII letters when comparing identifiers (non-ASCII characters stay case-sensitive). */
export const sqlLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Names a clause mentions, ASCII lower case, qualifiers dropped; text in string literals is skipped. */
const mentioned = (clause: string) =>
  new Set([...clause.replace(/'(?:[^']|'')*'/g, " ").matchAll(new RegExp(NAME, "g"))].map((m) => sqlLower(unquote(m[1] ?? ""))));

export interface UpdateAssignment {
  column: string;
  selfAssign: boolean;
  pinnedValue: string | null;
}

export interface UpdateAssignments {
  orReplace: boolean;
  hasFrom: boolean;
  targetNames: string[];
  assignments: UpdateAssignment[];
}

function stripOuterParens(expr: string): string {
  let e = expr.trim();
  while (e.startsWith("(") && e.endsWith(")")) {
    const inner = balanced(e, 0);
    if (inner.length + 2 !== e.length) break;
    e = inner.trim();
  }
  return e;
}

function updateClauseSpan(masked: string): { prefixEnd: number; setStart: number; setEnd: number; hasFrom: boolean } | null {
  let depth = 0;
  let setIdx = -1;
  let i = 0;
  while (i < masked.length) {
    const ch = masked[i]!;
    if (ch === "(") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z]/.test(ch) && (i === 0 || !IDENT_CHAR.test(masked[i - 1]!))) {
      let end = i + 1;
      while (end < masked.length && IDENT_CHAR.test(masked[end]!)) end++;
      const word = masked.slice(i, end).toUpperCase();
      if (setIdx === -1) {
        if (word === "SET") setIdx = i;
      } else if (word === "FROM" || word === "WHERE" || word === "RETURNING") {
        return { prefixEnd: setIdx, setStart: setIdx + 3, setEnd: i, hasFrom: word === "FROM" };
      }
      i = end;
      continue;
    }
    i++;
  }
  return setIdx === -1 ? null : { prefixEnd: setIdx, setStart: setIdx + 3, setEnd: masked.length, hasFrom: false };
}

const SQL_LITERAL_KEYWORD = /^(?:NULL|TRUE|FALSE|CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP)$/i;

/** Parses top-level `SET` assignments in an `UPDATE`, identifying no-op self-assignments (`col = col`) and pinned values. */
export function updateAssignments(sql: string): UpdateAssignments {
  const { s } = numbered(sql);
  const masked = maskNames(s);
  const orReplace = /^UPDATE\s+OR\s+REPLACE\b/i.test(masked);
  const empty: UpdateAssignments = { orReplace, hasFrom: false, targetNames: [], assignments: [] };
  if (!/^UPDATE\b/i.test(masked)) return empty;
  const span = updateClauseSpan(masked);
  if (!span) return empty;
  const prefix = s.slice(0, span.prefixEnd).trim();
  const cleanPrefix = prefix.replace(new RegExp(String.raw`\s+(?:INDEXED\s+BY\s+${IDENT}|NOT\s+INDEXED)\s*$`, "i"), "");
  const pm = new RegExp(String.raw`^UPDATE(?:\s+OR\s+(\w+))?\s+${NAME}(?:\s+(?:AS\s+)?(${IDENT}))?\s*$`, "i").exec(cleanPrefix);
  const targetNames = new Set<string>();
  if (pm?.[3]) targetNames.add(sqlLower(unquotePart(pm[3])));
  else if (pm?.[2]) targetNames.add(sqlLower(splitQualified(pm[2]).name));

  const classifyRhs = (column: string, expr: string): UpdateAssignment => {
    const inner = stripOuterParens(expr);
    let selfAssign = false;
    if (!orReplace && !span.hasFrom && !SQL_LITERAL_KEYWORD.test(inner)) {
      const mName = new RegExp(`^${NAME}$`).exec(inner);
      if (mName?.[1]) {
        const q = splitQualified(mName[1]);
        selfAssign = sqlLower(q.name) === column && (q.schema === null || targetNames.has(sqlLower(q.schema)));
      }
    }
    const pinnedValue = new RegExp(`^(${VALUE})$`).test(inner) ? inner : null;
    return { column, selfAssign, pinnedValue };
  };

  const set = s.slice(span.setStart, span.setEnd);
  const raw: UpdateAssignment[] = [];
  for (const part of splitTop(set)) {
    const eq = maskNames(part).indexOf("=");
    if (eq < 0) continue;
    const lhs = part.slice(0, eq).trim();
    const rhs = part.slice(eq + 1).trim();
    if (lhs.startsWith("(") && lhs.endsWith(")") && balanced(lhs, 0).length + 2 === lhs.length) {
      const cols = columns(balanced(lhs, 0));
      if (rhs.startsWith("(") && rhs.endsWith(")") && balanced(rhs, 0).length + 2 === rhs.length) {
        const rhsItems = splitTop(balanced(rhs, 0)).map((v) => v.trim());
        if (rhsItems.length === cols.length) {
          for (let i = 0; i < cols.length; i++) raw.push(classifyRhs(cols[i]!, rhsItems[i]!));
          continue;
        }
      }
      for (const column of cols) raw.push({ column, selfAssign: false, pinnedValue: null });
    } else {
      for (const column of mentioned(lhs)) raw.push(classifyRhs(column, rhs));
    }
  }
  const counts = new Map<string, number>();
  for (const a of raw) counts.set(a.column, (counts.get(a.column) ?? 0) + 1);
  const assignments = raw.map((a) =>
    (counts.get(a.column) ?? 0) > 1 ? { column: a.column, selfAssign: false, pinnedValue: null } : a,
  );
  return { orReplace, hasFrom: span.hasFrom, targetNames: [...targetNames], assignments };
}

/** The columns an UPDATE modifies (excluding no-op self-assignments such as `slot = slot`), lower case. */
export const updatedColumns = (sql: string): Set<string> =>
  new Set(updateAssignments(sql).assignments.filter((a) => !a.selfAssign).map((a) => a.column));

/** The columns an UPDATE modifies, operating on already-stripped SQL. */
const setColumns = (s: string): Set<string> => updatedColumns(s);

/** Columns potentially tested by a SELECT, even when its predicate supplies no comparable values. */
export const predicateColumns = (sql: string): Set<string> => {
  const s = strip(sql);
  const w = outerWhere(s);
  return mentioned(w.ambiguous ? s : w.found ? w.clause : "");
};

export interface WhereConjunct {
  qualifier: string | null;
  column: string;
  token: string;
}

export interface WhereConjuncts {
  hasWhere: boolean;
  allPinned: boolean;
  entries: [string, string][];
  qualified: WhereConjunct[];
}

/**
 * Splits a WHERE clause joined by top-level ANDs into simple `col = ?N` / `col = <number>` pairs, recording whether
 * a WHERE clause existed at all and whether every conjunct in it took that simple pinned form.
 */
export function whereConjuncts(sql: string): WhereConjuncts {
  const { s } = numbered(sql);
  const w = outerWhere(s);
  if (w.ambiguous) return { hasWhere: true, allPinned: false, entries: [], qualified: [] };
  if (!w.found) return { hasWhere: false, allPinned: false, entries: [], qualified: [] };
  const where = w.clause;
  const keywords = maskNames(where);
  if (where.trim() === "" || /[()]|\b(?:OR|BETWEEN|CASE)\b/i.test(keywords)) {
    return { hasWhere: true, allPinned: false, entries: [], qualified: [] };
  }
  const cuts = [...keywords.matchAll(/\bAND\b/gi)].map((m) => m.index);
  const tests = cuts.concat(where.length).map((end, i) => where.slice(i === 0 ? 0 : cuts[i - 1]! + 3, end));
  const entries: [string, string][] = [];
  const qualified: WhereConjunct[] = [];
  let allPinned = true;
  for (const test of tests) {
    const m = new RegExp(String.raw`^\s*${NAME}\s*==?\s*(${VALUE})\s*$`).exec(test);
    if (m?.[1] && m[2]) {
      const q = splitQualified(m[1]);
      const col = sqlLower(q.name);
      const qualifier = q.schema !== null ? sqlLower(q.schema) : null;
      entries.push([col, m[2]]);
      qualified.push({ qualifier, column: col, token: m[2] });
    } else allPinned = false;
  }
  return { hasWhere: true, allPinned, entries, qualified };
}

/**
 * The value the WHERE pins each column to with `col = ?N` or `col = <number>`, by lower-case name, when its tests are
 * joined by AND only. A column compared with anything else (another column, an expression, a string) is not pinned
 * to a value this can compare, and nothing is pinned without a WHERE or with OR or parentheses, which can widen it.
 */
export function pinnedValues(sql: string): Map<string, string> {
  return new Map(whereConjuncts(sql).entries);
}

export const ROWID_ALIASES = new Set(["rowid", "_rowid_", "oid"]);

function parsedSingleRowInsert(sql: string): { names: string[]; values: string[] } | null {
  const { s } = numbered(sql);
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s*\(([^)]*)\)\s*VALUES\s*\(`, "i").exec(s);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const row = balanced(s, open);
  const names = columns(m[2] ?? "");
  const values = splitTop(row).map((v) => v.trim());
  // A second row gives the same columns other values; duplicate column names cannot pin a single column value.
  if (names.length !== values.length || /^\s*,/.test(s.slice(open + row.length + 2))) return null;
  if (names.length !== new Set(names).size) return null;
  return { names, values };
}

/**
 * The values of a columnless single-row `INSERT [OR …] INTO t VALUES (…)`; null for multi-row or other inserts.
 */
export function singleRowColumnlessInsertValues(sql: string): string[] | null {
  const { s } = numbered(sql);
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s+VALUES\s*\(`, "i").exec(s);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const row = balanced(s, open);
  if (s[open + row.length + 1] !== ")" || /^\s*,/.test(s.slice(open + row.length + 2))) return null;
  return splitTop(row).map((v) => v.trim());
}

/**
 * The raw column-to-value map of a single-row `INSERT … (columns) VALUES (…)` including non-VALUE expressions such as NULL,
 * used to check key nullability without silently dropping non-literal or non-VALUE slots.
 */
export function singleRowInsertRawValues(sql: string): Map<string, string> {
  const parsed = parsedSingleRowInsert(sql);
  return parsed ? new Map(parsed.names.map((c, i) => [c, parsed.values[i]!] as const)) : new Map();
}

/**
 * The raw column-to-value map of a single-row `INSERT … (columns) VALUES (…)` without discarding multi-column rowid
 * aliases, used to check key nullability/sameness per column.
 */
export function singleRowInsertValues(sql: string): Map<string, string> {
  const parsed = parsedSingleRowInsert(sql);
  if (!parsed) return new Map();
  return new Map(parsed.names.flatMap((c, i) => (new RegExp(`^(?:${VALUE})$`).test(parsed.values[i]!) ? [[c, parsed.values[i]!] as const] : [])));
}

/**
 * The schema-less column-to-value map of a one-row `INSERT … (columns) VALUES (…)` as `pinnedValues` writes it; none
 * for multi-column INSERTs naming SQLite rowid aliases alongside another column, because without the table schema we
 * cannot tell whether the other column is its INTEGER PRIMARY KEY alias. Schema-aware checks use `singleRowInsertValues`.
 * shortcut: without a column list the values follow the table's column order, which is not read here, so such an
 * INSERT gives none; read the order from the migrations if that hides real constraints.
 */
export function insertedValues(sql: string): Map<string, string> {
  const parsed = parsedSingleRowInsert(sql);
  if (!parsed) return new Map();
  if (parsed.names.length > 1 && parsed.names.some((c) => ROWID_ALIASES.has(c))) return new Map();
  return new Map(parsed.names.flatMap((c, i) => (new RegExp(`^(?:${VALUE})$`).test(parsed.values[i]!) ? [[c, parsed.values[i]!] as const] : [])));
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
    replaces: op === "insert" && /^(?:INSERT\s+OR\s+REPLACE|REPLACE)\b/i.test(keywords),
    upserts: op === "insert" && /\bON\s+CONFLICT\b.*\bDO\s+UPDATE\b/i.test(keywords),
  };
}

/** The column list of an INSERT, lower case; "all" when it has none (every column is given); null for other statements. */
export function insertColumns(sql: string): string[] | "all" | null {
  const m = new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}\s*(\(([^)]*)\))?`, "i").exec(strip(sql));
  if (!m) return null;
  return m[3] === undefined ? "all" : columns(m[3]);
}

/** Whether `sql` is an `INSERT … DEFAULT VALUES` statement (ignoring comments, string literals, and quoted identifiers). */
export function isInsertDefaultValues(sql: string): boolean {
  return new RegExp(String.raw`^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+${NAME}(?:\s+AS\s+${IDENT})?\s+DEFAULT\s+VALUES\b`, "i").test(strip(sql));
}

/** The INSERT names conflict handling (`INSERT OR …`, untargeted `ON CONFLICT`, or a matching target) overriding a constraint's ON CONFLICT. */
export function ownsConflict(sql: string, constraintCols?: readonly string[]): boolean {
  const s = strip(sql);
  const masked = maskNames(s);
  if (/^(?:INSERT\s+OR\s+\w+|REPLACE)\b/i.test(masked)) return true;
  const re = /\bON\s+CONFLICT\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const rest = s.slice(m.index + m[0].length).trimStart();
    if (!rest.startsWith("(")) return true;
    if (!constraintCols) return true;
    const target = balanced(rest, 0);
    const after = maskNames(rest.slice(target.length + 2).trimStart());
    if (/^WHERE\b/i.test(after)) continue;
    const parts = splitTop(target);
    if (!parts.every((c) => PLAIN_COLUMN.test(c.trim()))) continue;
    const cols = columns(target);
    if (cols.length === constraintCols.length && constraintCols.every((c) => cols.includes(c))) return true;
  }
  return false;
}

/** The leading name of each entry of a column list, ASCII lower case: `a, "b c" COLLATE NOCASE DESC` → `a`, `b c`. */
function columns(list: string): string[] {
  return [...list.matchAll(new RegExp(String.raw`(?:^|,)\s*(${IDENT})`, "g"))].map((m) => sqlLower(unquote(m[1] ?? "")));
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

const CREATE_TRIGGER_START = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER(?=\s|['"\x60\[]|$)/i;
const ALTER_TABLE_START = /^ALTER\s+TABLE(?=\s|['"\x60\[]|$)/i;
const IDENT_CHAR = /[\w$\u0080-\uffff]/;

/**
 * Split stripped SQL into top-level statements, keeping `CREATE TRIGGER ... BEGIN ... END;` intact even when
 * its body contains multiple `;`-terminated statements or `CASE ... END` expressions.
 */
function splitStatements(sql: string): { statements: string[]; unclosedTrigger: boolean } {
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
    } else if (/\d/.test(c) || (c === "." && /\d/.test(masked[i + 1] ?? ""))) {
      let end = i + 1;
      const scanDigits = (re: RegExp) => {
        while (end < masked.length && (re.test(masked[end]!) || (masked[end] === "_" && re.test(masked[end + 1] ?? "")))) end++;
      };
      if (c === "0" && (masked[end] === "x" || masked[end] === "X") && /[0-9a-f]/i.test(masked[end + 1] ?? "")) {
        end += 2;
        scanDigits(/[0-9a-f]/i);
      } else {
        scanDigits(/\d/);
        if (c !== "." && masked[end] === ".") {
          end++;
          scanDigits(/\d/);
        }
        if ((masked[end] === "e" || masked[end] === "E") && /^[+-]?\d/.test(masked.slice(end + 1, end + 3))) {
          end++;
          if (masked[end] === "+" || masked[end] === "-") end++;
          scanDigits(/\d/);
        }
      }
      afterSemi = false;
      prevNonSpace = "N";
      i = end - 1;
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
  return { statements: parts, unclosedTrigger: inTrigger };
}

/**
 * A UNIQUE or PRIMARY KEY constraint; `primaryKey` marks a PRIMARY KEY that is not also declared UNIQUE. `ownConflict`
 * marks one written with its own ON CONFLICT REPLACE or IGNORE: an INSERT that names no conflict handling of its own
 * then overwrites the row or skips silently instead of failing.
 */
export type Constraint = {
  table: string;
  columns: string[];
  primaryKey: boolean;
  ownConflict: boolean;
  rowidAlias?: boolean;
  allNotNull?: boolean;
  notNullColumns?: string[];
};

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
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+(?:(TEMP(?:ORARY)?)\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s*(\()?`, "i");
const INDEX = new RegExp(String.raw`^CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}\s*\(`, "i");
// An indexed column of a unique index that is a plain column, not an expression such as `lower(slot)`.
const PLAIN_COLUMN = new RegExp(String.raw`^${IDENT}(?:\s+COLLATE\s+\w+)?(?:\s+(?:ASC|DESC))?$`, "i");
const DROP = new RegExp(String.raw`^DROP\s+(TABLE|INDEX|TRIGGER)(?:\s+IF\s+EXISTS)?(?:\s+|(?=["\x60\[]))${NAME}\s*$`, "i");
// `RENAME TO t` renames the table; `RENAME [COLUMN] a TO b` a column.
const RENAME = new RegExp(
  String.raw`^ALTER\s+TABLE(?:\s+|(?=["\x60\[]))${NAME}(?:\s+|(?<=["\x60\]]))RENAME(?:\s+|(?=["\x60\[]))(?:(?:COLUMN(?:\s+|(?=["\x60\[])))?${NAME}(?:\s+|(?<=["\x60\]])))?TO(?:\s+|(?=["\x60\[]))${NAME}\s*$`,
  "i",
);
const TABLE_TARGET = new RegExp(String.raw`^(?:ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)(?:\s+|(?=["\x60\[]))${NAME}`, "i");
const ADD_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+ADD\s+(?:COLUMN\s+)?`, "i");
const DROP_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+DROP\s+(?:COLUMN\s+)?${NAME}$`, "i");
const TRIGGER = new RegExp(
  String.raw`^CREATE\s+(?:(TEMP(?:ORARY)?)\s+)?TRIGGER(?:\s+(IF\s+NOT\s+EXISTS))?(?:\s+|(?=["\x60\[]))${NAME}(?:\s+|(?<=["\x60\]]))(?:(?:BEFORE|AFTER|INSTEAD\s+OF)\s+)?(INSERT|UPDATE(?:\s+OF(?:\s+|(?=["\x60\[]))${IDENT}(?:\s*,\s*${IDENT})*)?|DELETE)(?:\s+|(?<=["\x60\]]))ON(?:\s+|(?=["\x60\[]))${NAME}(?=\s|$|(?<=["\x60\]])(?:FOR\b|WHEN\b|BEGIN\b))`,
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

function extractFkActions(
  text: string,
  fkDeleteCascadeParents: Set<string>,
  fkDeleteUpdateParents: Set<string>,
  fkUpdateParents: Set<string>,
): void {
  const masked = columnClauses(text);
  const refMatches = [...masked.matchAll(/(?<![\w$\u0080-\uffff])REFERENCES(?![\w$\u0080-\uffff])/gi)];
  const nameRe = new RegExp(String.raw`^\s*${NAME}`);
  for (let i = 0; i < refMatches.length; i++) {
    const start = refMatches[i]!.index + refMatches[i]![0].length;
    const end = i + 1 < refMatches.length ? refMatches[i + 1]!.index : text.length;
    const rawSlice = text.slice(start, end);
    const m = nameRe.exec(rawSlice);
    if (!m?.[1]) continue;
    const refTable = sqlLower(splitQualified(m[1]).name);
    const clauses = columnClauses(rawSlice.slice(m[0].length));
    if (/(?<![\w$\u0080-\uffff])ON\s+DELETE\s+CASCADE(?![\w$\u0080-\uffff])/i.test(clauses)) {
      fkDeleteCascadeParents.add(refTable);
    }
    if (/(?<![\w$\u0080-\uffff])ON\s+DELETE\s+SET\s+(?:NULL|DEFAULT)(?![\w$\u0080-\uffff])/i.test(clauses)) {
      fkDeleteUpdateParents.add(refTable);
    }
    if (/(?<![\w$\u0080-\uffff])ON\s+UPDATE\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT)(?![\w$\u0080-\uffff])/i.test(clauses)) {
      fkUpdateParents.add(refTable);
    }
  }
}

/** The column and table constraints in the body of a CREATE TABLE. */
function tableDefinition(
  table: string,
  body: string,
  withoutRowid = false,
): {
  columns: Set<string>;
  insertableColumns: string[];
  constraints: Constraint[];
  defaults: Map<string, ColumnDefault>;
  notNull: Set<string>;
  notNullSoftConflict: Set<string>;
  fkDeleteCascadeParents: Set<string>;
  fkDeleteUpdateParents: Set<string>;
  fkUpdateParents: Set<string>;
  hasReplaceConflict: boolean;
} {
  const cols = new Set<string>();
  const insertableColumns: string[] = [];
  const constraints: Constraint[] = [];
  const tableLevelPks: Constraint[] = [];
  const defaults = new Map<string, ColumnDefault>();
  const notNull = new Set<string>();
  const notNullSoftConflict = new Set<string>();
  const integerCols = new Set<string>();
  const fkDeleteCascadeParents = new Set<string>();
  const fkDeleteUpdateParents = new Set<string>();
  const fkUpdateParents = new Set<string>();
  let hasReplaceConflict = false;
  for (const raw of splitTop(body)) {
    const part = raw.trim().replace(new RegExp(String.raw`^CONSTRAINT\s+${IDENT}\s+`, "i"), "");
    const tableLevel = /^(UNIQUE|PRIMARY\s+KEY)\s*\(([^)]*)\)/i.exec(part);
    if (tableLevel) {
      const afterCols = columnClauses(part.slice(tableLevel[0].length));
      const ownConflict = /^\s*ON\s+CONFLICT\s+(?:REPLACE|IGNORE)\b/i.test(afterCols);
      if (/^\s*ON\s+CONFLICT\s+REPLACE\b/i.test(afterCols)) hasReplaceConflict = true;
      const c: Constraint = { table, columns: columns(tableLevel[2] ?? ""), primaryKey: !/^UNIQUE/i.test(tableLevel[1] ?? ""), ownConflict };
      constraints.push(c);
      if (c.primaryKey) tableLevelPks.push(c);
    } else if (/^CHECK\s*\(/i.test(part)) continue;
    else if (/^FOREIGN\s+KEY\s*\(/i.test(part)) {
      extractFkActions(part, fkDeleteCascadeParents, fkDeleteUpdateParents, fkUpdateParents);
      continue;
    } else {
      // Read after the column's name, so a column named "unique" declares nothing.
      const column = new RegExp(`^${IDENT}`).exec(part)?.[0] ?? "";
      if (!column) continue;
      const col = sqlLower(unquote(column));
      cols.add(col);
      const rest = part.slice(column.length);
      extractFkActions(rest, fkDeleteCascadeParents, fkDeleteUpdateParents, fkUpdateParents);
      const clauses = columnClauses(rest);
      const isInteger = /^INTEGER(?=\s+(?:CONSTRAINT|PRIMARY|NOT|UNIQUE|CHECK|DEFAULT|COLLATE|REFERENCES|GENERATED|AS)\b|\s*$)/i.test(rest.trimStart());
      if (isInteger) integerCols.add(col);
      const nnClauses = [...clauses.matchAll(/(?<![\w$\u0080-\uffff])NOT\s+NULL(?![\w$\u0080-\uffff])(?:\s+ON\s+CONFLICT\s+(REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?/gi)];
      const hasSoftNotNull = nnClauses.some((mm) => /^(?:REPLACE|IGNORE)$/i.test(mm[1] ?? ""));
      if (nnClauses.some((mm) => /^REPLACE$/i.test(mm[1] ?? ""))) hasReplaceConflict = true;
      if (hasSoftNotNull) notNullSoftConflict.add(col);
      else if (nnClauses.length > 0) notNull.add(col);
      for (const pk of clauses.matchAll(/(?<![\w$\u0080-\uffff])PRIMARY\s+KEY(?![\w$\u0080-\uffff])(?:\s+(ASC|DESC))?(?:\s+ON\s+CONFLICT\s+(REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?/gi)) {
        const ownConflict = /^(?:REPLACE|IGNORE)$/i.test(pk[2] ?? "");
        if (/^REPLACE$/i.test(pk[2] ?? "")) hasReplaceConflict = true;
        const rowidAlias = !withoutRowid && isInteger && !/^DESC$/i.test(pk[1] ?? "");
        constraints.push({ table, columns: [col], primaryKey: true, ownConflict, ...(rowidAlias ? { rowidAlias: true } : {}) });
      }
      for (const uq of clauses.matchAll(/(?<![\w$\u0080-\uffff])UNIQUE(?![\w$\u0080-\uffff])(?:\s+ON\s+CONFLICT\s+(REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))?/gi)) {
        const ownConflict = /^(?:REPLACE|IGNORE)$/i.test(uq[1] ?? "");
        if (/^REPLACE$/i.test(uq[1] ?? "")) hasReplaceConflict = true;
        constraints.push({ table, columns: [col], primaryKey: false, ownConflict });
      }
      const gen = /\bAS\b/i.exec(clauses);
      const generated = Boolean(gen && rest.slice(gen.index + gen[0].length).trimStart().startsWith("("));
      if (!generated) insertableColumns.push(col);
      const value = generated ? "unknown" : columnDefault(rest, clauses);
      if (value) defaults.set(col, value);
    }
  }
  if (!withoutRowid) {
    for (const c of tableLevelPks) {
      if (c.columns.length === 1 && integerCols.has(c.columns[0]!)) c.rowidAlias = true;
    }
  }
  return { columns: cols, insertableColumns, constraints, defaults, notNull, notNullSoftConflict, fkDeleteCascadeParents, fkDeleteUpdateParents, fkUpdateParents, hasReplaceConflict };
}

/**
 * The tables one database's migrations leave, by ASCII lower-case name, with their UNIQUE and PRIMARY KEY constraints
 * (column or table level, CREATE UNIQUE INDEX) and whether a surviving INSERT trigger (or an unparsed trigger/rename
 * statement) leaves trigger effects unresolved. Trigger bodies are never analysed: any surviving INSERT trigger makes
 * the mitigation unknown until resolved by an obligation test.
 */
export function migratedSchema(sqlTexts: string[]) {
  type TableState = {
    created: boolean;
    whole: boolean;
    withoutRowid: boolean;
    strict: boolean;
    columns: Set<string>;
    insertableColumns: string[];
    constraints: (Constraint & { index?: string })[];
    defaults: Map<string, ColumnDefault>;
    notNull: Set<string>;
    notNullSoftConflict: Set<string>;
    hasInsertTrigger: boolean;
    hasUpdateTrigger: boolean;
    hasDeleteTrigger: boolean;
    mayHaveExternalTrigger: boolean;
    fkDeleteCascadeParents: Set<string>;
    fkDeleteUpdateParents: Set<string>;
    fkUpdateParents: Set<string>;
    hasReplaceConflict: boolean;
    unknownSchema: boolean;
  };
  const emptyTable = (): TableState => ({
    created: false,
    whole: false,
    withoutRowid: false,
    strict: false,
    columns: new Set<string>(),
    insertableColumns: [],
    constraints: [],
    defaults: new Map<string, ColumnDefault>(),
    notNull: new Set<string>(),
    notNullSoftConflict: new Set<string>(),
    hasInsertTrigger: false,
    hasUpdateTrigger: false,
    hasDeleteTrigger: false,
    mayHaveExternalTrigger: false,
    fkDeleteCascadeParents: new Set<string>(),
    fkDeleteUpdateParents: new Set<string>(),
    fkUpdateParents: new Set<string>(),
    hasReplaceConflict: false,
    unknownSchema: false,
  });
  const tables = new Map<string, TableState>();
  const tempTables = new Set<string>();
  // Indexes and triggers for persistent tables; temp tables/indexes stay separate so they never shadow main.
  const indexes = new Map<string, string>();
  const tempIndexes = new Map<string, string>();
  const triggers = new Map<string, { table: string; tableSchema: string; isInsert: boolean; isUpdate: boolean; isDelete: boolean }>();
  let unknownTriggers = false;
  let unknownSchema = false;
  for (const text of sqlTexts) {
    const split = splitStatements(strip(text));
    for (const raw of split.statements) {
      const s = raw.trim();
      if (!s) continue;
      let m: RegExpExecArray | null;
      if ((m = CREATE_TABLE.exec(s))) {
        const tq = splitQualified(m[3] ?? "");
        const table = tq.name;
        const lower = sqlLower(table);
        const isTemp = Boolean(m[1]) || sqlLower(tq.schema ?? "") === "temp";
        if (isTemp) {
          if (!m[2] || !tempTables.has(lower)) tempTables.add(lower);
          continue;
        }
        // IF NOT EXISTS on a table that is already there changes nothing.
        if (m[2] && tables.has(lower)) continue;
        const body = m[4] ? balanced(s, m[0].length - 1) : "";
        const afterBody = m[4] ? s.slice(m[0].length + body.length + 1) : "";
        const options = maskNames(afterBody);
        const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(options);
        const strict = /\bSTRICT\b/i.test(options);
        tables.set(lower, {
          ...emptyTable(),
          created: true,
          whole: !!m[4],
          withoutRowid,
          strict,
          ...tableDefinition(table, body, withoutRowid),
        });
      } else if ((m = INDEX.exec(s))) {
        const iq = splitQualified(m[3] ?? "");
        const tq = splitQualified(m[4] ?? "");
        const index = sqlLower(iq.name);
        const table = tq.name;
        const lower = sqlLower(table);
        const onTemp = sqlLower(iq.schema ?? "") === "temp" || sqlLower(tq.schema ?? "") === "temp" || (!iq.schema && !tq.schema && tempTables.has(lower));
        if (onTemp) {
          if (!m[2] || !tempIndexes.has(index)) tempIndexes.set(index, lower);
          continue;
        }
        // IF NOT EXISTS on a name an index already has changes nothing.
        if (m[2] && indexes.has(index)) continue;
        indexes.set(index, lower);
        if (!m[1]) continue;
        const t = tables.get(lower) ?? emptyTable();
        const open = m.index + m[0].length - 1;
        const list = balanced(s, open);
        // One on an expression or a partial one (WHERE) makes some duplicates conflict, but on no columns read here.
        if (/\bWHERE\b/i.test(s.slice(open + list.length + 2)) || !splitTop(list).every((c) => PLAIN_COLUMN.test(c.trim()))) t.whole = false;
        else t.constraints.push({ table, columns: columns(list), primaryKey: false, ownConflict: false, index });
        tables.set(lower, t);
      } else if ((m = DROP.exec(s))) {
        // A table's indexes and triggers go with it.
        const kind = (m[1] ?? "").toUpperCase();
        const q = splitQualified(m[2] ?? "");
        const name = sqlLower(q.name);
        const qSchema = sqlLower(q.schema ?? "");
        if (kind === "TABLE") {
          const dropTemp = qSchema === "temp" || (!q.schema && tempTables.has(name));
          if (dropTemp) {
            tempTables.delete(name);
            for (const [index, table] of tempIndexes) if (table === name) tempIndexes.delete(index);
            for (const [key, tr] of triggers) if (tr.tableSchema === "temp" && tr.table === name) triggers.delete(key);
          } else {
            tables.delete(name);
            for (const [index, table] of indexes) if (table === name) indexes.delete(index);
            for (const [key, tr] of triggers) if (tr.tableSchema !== "temp" && tr.table === name) triggers.delete(key);
          }
        } else if (kind === "INDEX") {
          if (qSchema === "temp" || (!q.schema && tempIndexes.has(name))) {
            tempIndexes.delete(name);
          } else {
            indexes.delete(name);
            for (const t of tables.values()) t.constraints = t.constraints.filter((c) => c.index !== name);
          }
        } else if (q.schema) {
          triggers.delete(`${qSchema}\0${name}`);
        } else if (triggers.has(`temp\0${name}`)) {
          triggers.delete(`temp\0${name}`);
        } else {
          triggers.delete(`main\0${name}`);
        }
      } else if ((m = ADD_COLUMN.exec(s))) {
        const tq = splitQualified(m[1] ?? "");
        const lower = sqlLower(tq.name);
        if (sqlLower(tq.schema ?? "") === "temp" || (!tq.schema && tempTables.has(lower))) continue;
        const t = tables.get(lower);
        if (t) {
          const def = tableDefinition(tq.name, s.slice(m[0].length), t.withoutRowid);
          for (const col of def.columns) t.columns.add(col);
          for (const col of def.insertableColumns) if (!t.insertableColumns.includes(col)) t.insertableColumns.push(col);
          for (const [col, value] of def.defaults) t.defaults.set(col, value);
          for (const col of def.notNull) t.notNull.add(col);
          for (const col of def.notNullSoftConflict) t.notNullSoftConflict.add(col);
          for (const parent of def.fkDeleteCascadeParents) t.fkDeleteCascadeParents.add(parent);
          for (const parent of def.fkDeleteUpdateParents) t.fkDeleteUpdateParents.add(parent);
          for (const parent of def.fkUpdateParents) t.fkUpdateParents.add(parent);
          if (def.hasReplaceConflict) t.hasReplaceConflict = true;
        }
      } else if ((m = DROP_COLUMN.exec(s))) {
        const tq = splitQualified(m[1]!);
        const lower = sqlLower(tq.name);
        if (sqlLower(tq.schema ?? "") === "temp" || (!tq.schema && tempTables.has(lower))) continue;
        const col = sqlLower(unquote(m[2]!));
        const t = tables.get(lower);
        if (t) {
          t.columns.delete(col);
          t.defaults.delete(col);
          t.notNull.delete(col);
          t.notNullSoftConflict.delete(col);
          t.insertableColumns = t.insertableColumns.filter((c) => c !== col);
        }
      } else if ((m = TRIGGER.exec(s))) {
        const q = splitQualified(m[3] ?? "");
        const tq = splitQualified(m[5] ?? "");
        const target = sqlLower(tq.name);
        const qSchema = q.schema ? sqlLower(q.schema) : undefined;
        const tSchema = tq.schema ? sqlLower(tq.schema) : undefined;
        const trigSchema = m[1] ? "temp" : qSchema;
        const onTemp = tSchema === "temp" || (!tSchema && trigSchema !== "main" && tempTables.has(target));
        const schema = trigSchema ?? (onTemp ? "temp" : "main");
        const key = `${schema}\0${sqlLower(q.name)}`;
        if (m[2] && triggers.has(key)) continue;
        triggers.set(key, {
          table: target,
          tableSchema: tSchema ?? (onTemp ? "temp" : "main"),
          isInsert: /^INSERT$/i.test(m[4] ?? ""),
          isUpdate: /^UPDATE\b/i.test(m[4] ?? ""),
          isDelete: /^DELETE$/i.test(m[4] ?? ""),
        });
      } else if ((m = RENAME.exec(s))) {
        const fq = splitQualified(m[1] ?? "");
        const from = sqlLower(fq.name);
        const to = unquote(m[3] ?? "");
        const toLower = sqlLower(to);
        const isTemp = sqlLower(fq.schema ?? "") === "temp" || (!fq.schema && tempTables.has(from));
        if (isTemp) {
          if (!m[2]) {
            tempTables.delete(from);
            tempTables.add(toLower);
            for (const [index, table] of tempIndexes) if (table === from) tempIndexes.set(index, toLower);
            for (const tr of triggers.values()) if (tr.tableSchema === "temp" && tr.table === from) tr.table = toLower;
          }
          continue;
        }
        const t = tables.get(from);
        if (m[2]) {
          const [a, b] = [sqlLower(unquote(m[2])), toLower];
          if (t?.columns.delete(a)) t.columns.add(b);
          if (t) t.insertableColumns = t.insertableColumns.map((c) => (c === a ? b : c));
          for (const c of t?.constraints ?? []) c.columns = c.columns.map((col) => (col === a ? b : col));
          const value = t?.defaults.get(a);
          if (t && value) {
            t.defaults.delete(a);
            t.defaults.set(b, value);
          }
          if (t?.notNull.delete(a)) t.notNull.add(b);
          if (t?.notNullSoftConflict.delete(a)) t.notNullSoftConflict.add(b);
          continue;
        }
        tables.delete(from);
        // A table renamed from outside these migrations may already carry an INSERT trigger.
        tables.set(toLower, {
          ...emptyTable(),
          created: t?.created ?? false,
          whole: t?.whole ?? false,
          withoutRowid: t?.withoutRowid ?? false,
          strict: t?.strict ?? false,
          columns: t?.columns ?? new Set(),
          insertableColumns: [...(t?.insertableColumns ?? [])],
          constraints: (t?.constraints ?? []).map((c) => ({ ...c, table: to })),
          defaults: t?.defaults ?? new Map(),
          notNull: t?.notNull ?? new Set(),
          notNullSoftConflict: t?.notNullSoftConflict ?? new Set(),
          hasInsertTrigger: t?.hasInsertTrigger ?? false,
          hasUpdateTrigger: t?.hasUpdateTrigger ?? false,
          hasDeleteTrigger: t?.hasDeleteTrigger ?? false,
          mayHaveExternalTrigger: !t?.created || Boolean(t?.mayHaveExternalTrigger),
          fkDeleteCascadeParents: new Set(t?.fkDeleteCascadeParents ?? []),
          fkDeleteUpdateParents: new Set(t?.fkDeleteUpdateParents ?? []),
          fkUpdateParents: new Set(t?.fkUpdateParents ?? []),
          hasReplaceConflict: t?.hasReplaceConflict ?? false,
          unknownSchema: t?.unknownSchema ?? false,
        });
        for (const other of tables.values()) {
          if (other.fkDeleteCascadeParents.delete(from)) other.fkDeleteCascadeParents.add(toLower);
          if (other.fkDeleteUpdateParents.delete(from)) other.fkDeleteUpdateParents.add(toLower);
          if (other.fkUpdateParents.delete(from)) other.fkUpdateParents.add(toLower);
        }
        for (const [index, table] of indexes) if (table === from) indexes.set(index, toLower);
        for (const tr of triggers.values()) if (tr.tableSchema !== "temp" && tr.table === from) tr.table = toLower;
      } else if (CREATE_TRIGGER_START.test(s) || /^DROP\s+TRIGGER(?=\s|["\x60\[]|$)/i.test(s)) {
        unknownTriggers = true;
      } else if (/^DROP\s+TABLE(?=\s|["\x60\[]|$)/i.test(s) || (ALTER_TABLE_START.test(s) && /\bRENAME\b/i.test(maskNames(s)))) {
        const target = TABLE_TARGET.exec(s)?.[1];
        const tableRename = ALTER_TABLE_START.test(s) && /\bRENAME\s+TO\b/i.test(maskNames(s));
        if (target) {
          const tq = splitQualified(target);
          const lower = sqlLower(tq.name);
          if (sqlLower(tq.schema ?? "") !== "temp" && (tq.schema || !tempTables.has(lower))) {
            const t = tables.get(lower) ?? emptyTable();
            t.constraints = [];
            t.insertableColumns = [];
            t.whole = false;
            t.hasInsertTrigger = true;
            t.hasUpdateTrigger = true;
            t.hasDeleteTrigger = true;
            t.unknownSchema = true;
            tables.set(lower, t);
            // An unparsed RENAME TO may rename this table onto any name queried later.
            if (tableRename) {
              unknownTriggers = true;
              unknownSchema = true;
            }
          }
        } else {
          unknownTriggers = true;
          unknownSchema = true;
          for (const t of tables.values()) {
            t.constraints = [];
            t.insertableColumns = [];
            t.whole = false;
            t.unknownSchema = true;
          }
        }
      } else if (/^DROP\s+INDEX(?=\s|["\x60\[]|$)/i.test(s)) {
        // DROP INDEX can never remove table-defined UNIQUE/PRIMARY KEY constraints, only explicit indexes.
        for (const t of tables.values()) {
          const before = t.constraints.length;
          t.constraints = t.constraints.filter((c) => !c.index);
          if (t.constraints.length < before) t.unknownSchema = true;
        }
      }
    }
    if (split.unclosedTrigger) {
      unknownTriggers = true;
      unknownSchema = true;
      for (const t of tables.values()) {
        t.constraints = [];
        t.unknownSchema = true;
      }
    }
  }
  for (const tr of triggers.values()) {
    if (tr.tableSchema === "temp" || (!tr.isInsert && !tr.isUpdate && !tr.isDelete)) continue;
    const t = tables.get(tr.table) ?? emptyTable();
    if (tr.isInsert) t.hasInsertTrigger = true;
    if (tr.isUpdate) t.hasUpdateTrigger = true;
    if (tr.isDelete) t.hasDeleteTrigger = true;
    tables.set(tr.table, t);
  }
  for (const t of tables.values()) {
    if (unknownTriggers) {
      t.hasInsertTrigger = true;
      t.hasUpdateTrigger = true;
      t.hasDeleteTrigger = true;
    }
    for (const c of t.constraints) {
      const pkNotNull = c.primaryKey && (t.withoutRowid || t.strict);
      const strictNotNull = c.rowidAlias
        ? []
        : c.columns.filter((col) => !t.notNullSoftConflict.has(col) && (t.notNull.has(col) || pkNotNull));
      c.notNullColumns = strictNotNull;
      c.allNotNull = strictNotNull.length === c.columns.length && c.columns.length > 0;
    }
  }
  return { tables, unknownTriggers, unknownSchema };
}

export const migratedTables = (sqlTexts: string[]) => migratedSchema(sqlTexts).tables;
