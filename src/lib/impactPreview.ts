// Estimates what a statement will do, before it does it.
//
// The approval dialog asks the user to authorise a write. "Are you sure?" is
// not a question anyone can answer well; "this deletes 4,812 of 4,900 rows in
// orders" is. Two sources feed that number:
//
//   1. An exact count, for a bounded UPDATE or DELETE. The predicate limiting
//      the write is the same predicate that counts what it will hit, so
//      `DELETE FROM t WHERE p` becomes `SELECT COUNT(*) FROM t WHERE p`. This
//      is exact, not an estimate, and it is the common case.
//      An INSERT adds the rows it lists, or the rows its SELECT returns.
//   2. The planner's estimate, for everything else, via EXPLAIN.
//
// The safety rule that governs this whole file: **nothing here may change the
// database.** Every query it builds is passed through the read-only guard
// before it runs, and the EXPLAIN it issues is never EXPLAIN ANALYZE: which
// in Postgres executes the statement it claims to be explaining.

import type { StatementClassification } from './sqlClassifier';
import { canPreviewExactly } from './sqlPolicy';
import { canValidate } from './sqlValidator';
import { guardReadOnly } from './sqlGuard';
import type { SqlDialect } from './schemaTypes';
import { tokenize, type SqlToken } from './sqlTokenizer';
import { ROW_PROBE_LIMIT } from './schemaSamples';
import { countUpTo } from './sqlDialect';

/** Rows come back as arrays from SQLite and as objects from Postgres. */
export type PreviewRunner = (
    sql: string,
) => Promise<unknown[][] | Record<string, unknown>[] | null>;

export interface ImpactEstimate {
    statement: StatementClassification;
    /** Exact affected-row count, when the predicate allows one. */
    exactRows: number | null;
    /** Planner estimate, when EXPLAIN provided one. */
    estimatedRows: number | null;
    /** Total rows in the target table, so a count reads as a proportion. */
    tableRows: number | null;
    /**
     * True when `tableRows` is a probe, not a census: the table has at least
     * that many rows. The dialog must say "200+" rather than treat the
     * number as exact, leave it out once the count reaches it (`tableTotal`),
     * and must not conclude "every row" from it.
     */
    tableRowsCapped: boolean;
    /** Plan text for the dialog's detail view. */
    plan: string | null;
    /** Why no preview is available. Null when one is. */
    error: string | null;
}

/**
 * `SELECT COUNT(*) FROM <table> WHERE <predicate>`, or null when the statement
 * is not the shape that allows an exact count.
 *
 * The table name and predicate are spliced back in as the caller wrote them.
 * That is safe from statement injection for a structural reason, not a
 * hopeful one: both were extracted from a single statement produced by
 * `splitStatements`, which splits on every top-level semicolon outside the
 * body of a trigger, routine or event. An UPDATE or DELETE has no body, so
 * neither fragment can contain one. `guardReadOnly` then re-checks the result
 * before it is allowed to run.
 */
export function buildCountQuery(statement: StatementClassification): string | null {
    if (!canPreviewExactly(statement)) return null;
    const from = rowSource(statement);
    return from && `SELECT COUNT(*) FROM ${from} WHERE ${statement.predicate}`;
}

const isTop = (t: SqlToken | undefined, ...words: string[]) => !!t && t.kind === 'word' && t.depth === 0 && words.includes(t.value);

/**
 * What an UPDATE or DELETE changes, as a FROM would have it: `orders o` for
 * SQL Server's `DELETE o FROM orders o`, whose WHERE goes by the alias. Null
 * when the WHERE alone does not say which rows: TOP takes fewer, and a join
 * picks them by another table.
 */
export function rowSource(statement: StatementClassification): string | null {
    const { sql, table, dialect, verb } = statement;
    if ((dialect !== 'mssql' && dialect !== 'oracle') || (verb !== 'UPDATE' && verb !== 'DELETE')) return table;
    const tokens = tokenize(sql, dialect);
    if (dialect === 'mssql' && isTop(tokens[1], 'TOP')) return null;
    const start = isTop(tokens[1], 'FROM') ? 2 : 1;
    const until = (from: number, ...words: string[]) => {
        const at = tokens.findIndex((t, i) => i > from && isTop(t, ...words));
        return at < 0 ? tokens.length : at;
    };
    const set = verb === 'UPDATE' ? until(start, 'SET') : start;
    const sources = until(set, 'FROM');
    const inFrom = sources < until(set, 'WHERE');
    const [from, to] = inFrom ? [sources + 1, until(sources + 1, 'WHERE', 'OPTION', 'RETURNING', 'LOG')] : [start, verb === 'UPDATE' ? set : until(start, 'OUTPUT', 'WHERE', 'OPTION', 'RETURNING', 'LOG')];
    const named = tokens.slice(from, to);
    if (!named.length || named.some((t) => isTop(t, 'JOIN', 'APPLY', 'PIVOT', 'UNPIVOT') || (t.depth === 0 && t.kind === 'punct' && t.value === ','))) return null;
    const source = sql.slice(named[0].start, named[named.length - 1].end);
    return !inFrom || (table && source.startsWith(table)) ? source : null;
}

/**
 * Rows an `INSERT ... VALUES` adds: one per top-level tuple, and one for
 * `DEFAULT VALUES`. Null for an INSERT fed by a SELECT, whose size is not
 * written in the statement.
 */
export function insertedRows(sql: string, dialect?: SqlDialect): number | null {
    const tokens = tokenize(sql, dialect);
    const top = tokens.filter((t) => t.depth === 0);
    if (top.some((t) => t.kind === 'word' && t.value === 'SELECT')) return null;
    const at = top.findIndex((t) => t.kind === 'word' && t.value === 'VALUES');
    if (at === -1) return null;
    if (top[at - 1]?.kind === 'word' && top[at - 1].value === 'DEFAULT') return 1;
    let rows = 0;
    for (const token of top.slice(at + 1)) {
        if (token.kind === 'punct' && token.value === '(') rows += 1;
        else if (token.kind === 'punct' && (token.value === ')' || token.value === ',')) continue;
        else break;
    }
    return rows > 0 ? rows : null;
}

/** Words that make an INSERT add fewer rows than it lists, or change some that are there. */
const NOT_ALL_ADDED = new Set(['CONFLICT', 'DUPLICATE', 'IGNORE', 'REPLACE', 'OVERRIDING']);

/**
 * SQL Server wants a name for every column of a query in FROM, and `SELECT 1, 2`
 * has none. The INSERT's own column list says how many there are.
 */
function derivedColumns(sql: string, head: SqlToken[]): string {
    const open = head.findIndex((t) => t.kind === 'punct' && t.value === '(');
    const close = head.findIndex((t, i) => i > open && t.kind === 'punct' && t.value === ')');
    if (open < 0 || close < 0) return '';
    const names = tokenize(sql.slice(head[open].end, head[close].start), 'mssql').filter((t) => t.kind !== 'punct').length;
    return ` (${Array.from({ length: names }, (_, i) => `c${i + 1}`).join(', ')})`;
}

/** Counts the rows of an `INSERT ... SELECT` by its SELECT; null for any other INSERT. */
function buildInsertCountQuery({ sql, dialect }: StatementClassification): string | null {
    const top = tokenize(sql, dialect).filter((t) => t.depth === 0);
    const word = (...values: string[]) => top.findIndex((t) => t.kind === 'word' && values.includes(t.value));
    const [from, into, end] = [word('SELECT', 'WITH'), word('INTO'), word('RETURNING')];
    // T-SQL may leave INTO out, and TOP adds fewer than its SELECT gives.
    const target = into >= 0 ? into : dialect === 'mssql' ? word('INSERT') : -1;
    if (from < 0 || target < 0 || from < target || word('VALUES') >= 0) return null;
    if (dialect === 'mssql' && top[word('INSERT') + 1]?.value === 'TOP') return null;
    // SQL Server allows a query in FROM no order of its own, which counts nothing here anyway.
    const ordered = dialect === 'mssql' && !['TOP', 'DISTINCT'].includes(top[from + 1]?.value) && word('OFFSET') < 0 ? word('ORDER') : -1;
    const stop = Math.max(end, ordered);
    const source = sql.slice(top[from].start, stop > from ? top[stop].start : undefined).replace(/[\s;]+$/, '');
    // On its own line: a comment at its end must not swallow the bracket.
    if (dialect === 'oracle') return `SELECT COUNT(*) FROM (\n${source}\n) litedb_rows`;
    return `SELECT COUNT(*) FROM (\n${source}\n) AS litedb_rows${dialect === 'mssql' ? derivedColumns(sql, top.slice(target, from)) : ''}`;
}

/** The INSERT adds exactly the rows it gives: no upsert, no skipped duplicates. */
const addsAll = ({ sql, dialect }: StatementClassification): boolean =>
    !tokenize(sql, dialect).some((t) => t.depth === 0 && t.kind === 'word' && NOT_ALL_ADDED.has(t.value));

/**
 * Bounded table-size probe for the denominator.
 *
 * A bare `COUNT(*)` seq-scans the table. On a 50M-row relation that hangs the
 * approval dialog for as long as the scan takes, for a number that only
 * needs to tell the user "of 4,812" vs "of 200+". Same trick as
 * `buildRowProbeQuery`: count a `LIMIT` subquery, and treat hitting the
 * limit as "at least this many".
 */
export function buildTableCountQuery(statement: StatementClassification): string | null {
    if (!statement.table) return null;
    // T-SQL deletes from a query named in WITH, which is no table to count.
    if (statement.dialect === 'mssql' && statement.verb === 'WITH') return null;
    if (statement.dialect === 'mssql' || statement.dialect === 'oracle') return countUpTo(statement.table, ROW_PROBE_LIMIT, statement.dialect);
    return `SELECT COUNT(*) FROM (SELECT 1 FROM ${statement.table} LIMIT ${ROW_PROBE_LIMIT}) sub`;
}

/**
 * The EXPLAIN form for a dialect.
 *
 * Never ANALYZE. In Postgres `EXPLAIN ANALYZE DELETE ...` really deletes, so
 * the one thing this must not do is add it for better numbers.
 */
export function buildExplainQuery(sql: string, dialect: SqlDialect): string {
    // T-SQL has no EXPLAIN and Oracle's writes to a table: the drivers take this for the plan alone (src-tauri/src/db).
    if (dialect !== 'postgres' && dialect !== 'sqlite') return `EXPLAIN ${sql}`;
    return dialect === 'postgres'
        ? `EXPLAIN (FORMAT JSON) ${sql}`
        : `EXPLAIN QUERY PLAN ${sql}`;
}

/** First cell of the first row, whichever row shape the driver returned. */
function firstCell(rows: unknown[][] | Record<string, unknown>[] | null): unknown {
    if (!rows || rows.length === 0) return undefined;
    const row = rows[0];
    if (Array.isArray(row)) return row[0];
    if (row && typeof row === 'object') return Object.values(row)[0];
    return undefined;
}

/** Coerce a driver's count to a number. Postgres returns bigints as strings. */
function toCount(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'string') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/**
 * MySQL's and MariaDB's EXPLAIN table: a row per table read. The estimate is
 * the first table's, the one the write changes or the join starts from.
 */
export function readMySqlPlan(rows: unknown[][] | Record<string, unknown>[] | null): { rows: number | null; text: string | null } {
    if (!rows || rows.length === 0) return { rows: null, text: null };
    const lines = rows.map((row) => {
        if (!Array.isArray(row)) return { table: row.table, type: row.type, key: row.key, rows: row.rows };
        // MySQL has twelve columns; MariaDB leaves out partitions and filtered.
        const at = row.length >= 12 ? 1 : 0;
        return { table: row[2], type: row[3 + at], key: row[5 + at], rows: row[8 + at] };
    });
    const text = lines
        .map((l) => `${l.table ?? '(no table)'}: ${l.type ?? 'no access'}${l.key ? `, index ${l.key}` : ''}${l.rows == null ? '' : `, about ${l.rows} rows`}`)
        .join('\n');
    return { rows: toCount(lines[0].rows ?? undefined), text };
}

type Rows = unknown[][] | Record<string, unknown>[] | null;

/**
 * SQL Server's plan, which is XML: one line per operator, indented by depth.
 * Read by its tags, since the MCP server and the self-tests have no DOM.
 */
export function readMsSqlPlan(rows: Rows): { rows: number | null; text: string | null } {
    const xml = firstCell(rows);
    if (typeof xml !== 'string') return { rows: null, text: null };
    const decode = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    const attribute = (tag: string, name: string) => {
        const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
        return value === undefined ? undefined : decode(value);
    };
    const lines: { depth: number; what: string; on: string; rows: number | null }[] = [];
    const open: number[] = [];
    let first: number | null = null;
    for (const [tag, closing, name] of xml.matchAll(/<(\/?)(RelOp|Object)\b[^>]*>/g)) {
        if (name === 'RelOp' && closing) open.pop();
        else if (name === 'RelOp') {
            const estimate = toCount(attribute(tag, 'EstimateRows'));
            const count = estimate === null ? null : Math.round(estimate);
            if (first === null) first = count;
            lines.push({ depth: open.length, what: attribute(tag, 'PhysicalOp') ?? 'Operator', on: '', rows: count });
            if (!tag.endsWith('/>')) open.push(lines.length - 1);
        } else if (!closing && open.length) {
            const line = lines[open[open.length - 1]];
            const table = attribute(tag, 'Table');
            const index = attribute(tag, 'Index');
            if (table && !line.on) line.on = ` on ${table}${index ? `, index ${index}` : ''}`;
        }
    }
    const text = lines.map((l) => `${'  '.repeat(l.depth)}${l.what}${l.on}${l.rows === null ? '' : ` (rows=${l.rows})`}`).join('\n');
    return { rows: first, text: text || null };
}

/**
 * What an EXPLAIN run in the editor shows on SQL Server and Oracle, as lines of
 * fixed-width text, or null for a result that is no plan. The drivers answer it
 * with a single column: XML on SQL Server, a table drawn in text on Oracle.
 */
export function planText(statement: string, rows: unknown[][], dialect: SqlDialect): string | null {
    if ((dialect !== 'mssql' && dialect !== 'oracle') || !/^\s*EXPLAIN\b/i.test(statement)) return null;
    if (rows.length === 0 || rows.some((row) => row.length !== 1)) return null;
    return dialect === 'mssql' ? readMsSqlPlan(rows).text : rows.map((row) => String(row[0] ?? '')).join('\n');
}

/** Oracle's plan, which comes as a table drawn in text. Its first line is the whole statement, with the rows it expects. */
export function readOraclePlan(rows: Rows): { rows: number | null; text: string | null } {
    if (!rows || rows.length === 0) return { rows: null, text: null };
    const lines = rows.map((row) => String((Array.isArray(row) ? row[0] : Object.values(row)[0]) ?? ''));
    const cells = (line: string) => line.split('|').map((c) => c.trim());
    const header = lines.find((l) => /\|\s*Id\s*\|/.test(l));
    const at = header ? cells(header).indexOf('Rows') : -1;
    const whole = lines.find((l) => /^\|\*?\s*0\s*\|/.test(l));
    const count = at >= 0 && whole ? /^(\d+)([KMGT]?)$/.exec(cells(whole)[at] ?? '') : null;
    const units: Record<string, number> = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
    // A line a step, set in as the others' plans are, by the spaces before its operation.
    const steps = lines.filter((l) => /^\|\*?\s*\d+\s*\|/.test(l)).map((l) => {
        const [, , operation = '', name = ''] = l.split('|');
        const expected = at >= 0 ? cells(l)[at] : '';
        const depth = Math.max(0, operation.length - operation.trimStart().length - 1);
        return `${'  '.repeat(depth)}${operation.trim()}${name.trim() ? ` ${name.trim()}` : ''}${expected ? ` (rows=${expected})` : ''}`;
    });
    return { rows: count ? Number(count[1]) * units[count[2]] : null, text: (steps.length ? steps : lines).join('\n').trim() || null };
}

interface PlanNode {
    'Node Type'?: unknown;
    'Plan Rows'?: unknown;
    Plans?: unknown;
    'Relation Name'?: unknown;
    Plan?: unknown;
}

function isPlanNode(value: unknown): value is PlanNode {
    return typeof value === 'object' && value !== null;
}

/**
 * Pull the row estimate and a readable summary out of a Postgres JSON plan.
 *
 * The top node of a write plan is a ModifyTable (`Delete on orders`), whose
 * own `Plan Rows` is 0, the rows it *returns*, not the rows it changes. The
 * estimate that matters is on the child that feeds it.
 */
function readPostgresPlan(raw: unknown): { rows: number | null; text: string | null } {
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            return { rows: null, text: raw };
        }
    }

    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!isPlanNode(root)) return { rows: null, text: null };

    const plan = isPlanNode(root.Plan) ? root.Plan : root;
    const lines: string[] = [];
    let best: number | null = null;

    const walk = (node: unknown, depth: number): void => {
        if (!isPlanNode(node)) return;
        const type = typeof node['Node Type'] === 'string' ? node['Node Type'] : 'Node';
        const relation =
            typeof node['Relation Name'] === 'string' ? ` on ${node['Relation Name']}` : '';
        const rows = toCount(node['Plan Rows']);
        lines.push(
            `${'  '.repeat(depth)}${type}${relation}${rows === null ? '' : ` (rows=${rows})`}`,
        );
        // A ModifyTable's own estimate is the rows it returns, which is zero
        // without RETURNING. Its child carries the count that matters.
        if (rows !== null && depth > 0 && best === null) best = rows;
        const children = node.Plans;
        if (Array.isArray(children)) for (const child of children) walk(child, depth + 1);
    };
    walk(plan, 0);

    if (best === null) best = toCount(plan['Plan Rows']);
    return { rows: best, text: lines.join('\n') || null };
}

/** Join SQLite's `EXPLAIN QUERY PLAN` rows into readable plan text. */
function readSqlitePlan(rows: unknown[][] | Record<string, unknown>[] | null): string | null {
    if (!rows || rows.length === 0) return null;
    const lines = rows.map((row) => {
        if (Array.isArray(row)) return String(row[row.length - 1] ?? '');
        if (row && typeof row === 'object') {
            const detail = (row as Record<string, unknown>).detail;
            return String(detail ?? Object.values(row).pop() ?? '');
        }
        return '';
    });
    return lines.filter(Boolean).join('\n') || null;
}

/**
 * Preview one statement.
 *
 * Every failure is caught and reported as `error` rather than thrown. A
 * preview that cannot be produced must not block the approval dialog from
 * opening, the user still needs to decide, with less information, and it
 * must never be mistaken for "this affects nothing".
 */
export async function previewStatement(
    statement: StatementClassification,
    dialect: SqlDialect,
    ask: PreviewRunner,
    /** `ask` sends what is asked in the same moment together, so ask what there is to ask before any of it is needed. */
    ahead = false,
): Promise<ImpactEstimate> {
    const asked = new Map<string, ReturnType<PreviewRunner>>();
    const run: PreviewRunner = (sql) => asked.get(sql) ?? ask(sql);
    const estimate: ImpactEstimate = {
        statement,
        exactRows: null,
        estimatedRows: null,
        tableRows: null,
        tableRowsCapped: false,
        plan: null,
        error: null,
    };

    const safeRun = async (
        sql: string,
    ): Promise<unknown[][] | Record<string, unknown>[] | null> => {
        const verdict = guardReadOnly(sql, dialect);
        // Refusing our own generated query means the statement was shaped in a
        // way this file did not anticipate. Reporting that is correct; running
        // it anyway is not.
        if (!verdict.ok) throw new Error(`preview query rejected by guard: ${verdict.reason}`);
        return run(verdict.sql);
    };

    if (ahead) {
        const count = buildCountQuery(statement);
        for (const sql of [count, count || statement.unbounded ? buildTableCountQuery(statement) : null]) {
            const verdict = sql ? guardReadOnly(sql, dialect) : null;
            if (verdict?.ok) asked.set(verdict.sql, ask(verdict.sql));
        }
        const plan = buildExplainQuery(statement.sql, dialect);
        if (canValidate(statement, dialect)) asked.set(plan, ask(plan));
        // Each is read below, where a failure is told; one that is not needed after all may fail in silence.
        for (const answer of asked.values()) answer.catch(() => undefined);
    }

    try {
        const countSql = buildCountQuery(statement);
        if (countSql) estimate.exactRows = toCount(firstCell(await safeRun(countSql)));
        else if (statement.verb === 'INSERT' && addsAll(statement)) {
            const sourceSql = buildInsertCountQuery(statement);
            estimate.exactRows = sourceSql ? toCount(firstCell(await safeRun(sourceSql))) : insertedRows(statement.sql, dialect);
        }

        const tableSql = buildTableCountQuery(statement);
        if (tableSql && (countSql || statement.unbounded)) {
            const probed = toCount(firstCell(await safeRun(tableSql)));
            if (probed !== null && probed >= ROW_PROBE_LIMIT) {
                estimate.tableRows = ROW_PROBE_LIMIT - 1;
                estimate.tableRowsCapped = true;
            } else {
                estimate.tableRows = probed;
            }
        }
    } catch (error) {
        estimate.error = error instanceof Error ? error.message : String(error);
    }

    // An unbounded statement hits everything, so the table count *is* the
    // impact, but only when the probe actually finished the table. Copying
    // a capped 200 would invent an exact number we never measured.
    if (
        statement.unbounded &&
        rowSource(statement) !== null &&
        estimate.exactRows === null &&
        estimate.tableRows !== null &&
        !estimate.tableRowsCapped
    ) {
        estimate.exactRows = estimate.tableRows;
    }

    // MySQL and Postgres explain no DDL and no BEGIN: asking returns a syntax
    // error, shown beside a statement that has nothing wrong with it.
    if (!canValidate(statement, dialect)) return estimate;

    try {
        const explainSql = buildExplainQuery(statement.sql, dialect);
        // EXPLAIN of a write reads as a write verb to the guard, so this call
        // deliberately bypasses `safeRun`. It is safe for a narrower reason:
        // buildExplainQuery never emits ANALYZE, and without ANALYZE neither
        // engine executes the statement being explained.
        const rows = await run(explainSql);
        if (dialect === 'postgres') {
            const { rows: planRows, text } = readPostgresPlan(firstCell(rows));
            estimate.estimatedRows = planRows;
            estimate.plan = text;
        } else if (dialect === 'mysql') {
            const { rows: planRows, text } = readMySqlPlan(rows);
            estimate.estimatedRows = planRows;
            estimate.plan = text;
        } else if (dialect === 'mssql' || dialect === 'oracle') {
            const { rows: planRows, text } = dialect === 'mssql' ? readMsSqlPlan(rows) : readOraclePlan(rows);
            estimate.estimatedRows = planRows;
            estimate.plan = text;
        } else {
            estimate.plan = readSqlitePlan(rows);
        }
    } catch (error) {
        // A failed EXPLAIN is not fatal, an exact count may already be in
        // hand, so it only becomes `error` when nothing else was learned.
        if (estimate.exactRows === null && estimate.error === null) {
            estimate.error = error instanceof Error ? error.message : String(error);
        }
    }

    return estimate;
}

/** `4812` as `4,812` on any machine, as the agent is told it, so the card and its reply read the same. */
const formatRows = (n: number): string => n.toLocaleString('en-US');

/**
 * The table size a count of `rows` is read against, as in "12 of 4,210", or
 * null for a count that stands alone.
 *
 * A probed size is only a floor. "12 of 200+" says something about the
 * table; "1,204 of 200+" only says the probe stopped before the count did,
 * so a count that reaches it stands alone, as does one in a table that is
 * empty or was not measured.
 */
export function tableTotal(rows: number, tableRows: number | null, capped: boolean): number | null {
    if (tableRows === null || tableRows <= 0) return null;
    return capped && rows >= tableRows ? null : tableRows;
}

/** What an impact line is made of, from an editor preview or an agent's request. */
export interface ImpactCounts {
    /** Rows it changes, counted exactly. Null when they were not counted. */
    rows: number | null;
    tableRows: number | null;
    tableRowsCapped: boolean;
    unbounded: boolean;
    /** The statement's verb: an INSERT adds rows, the others change some of those there. */
    verb?: string;
    /** The table, for "in orders". Left out where the card names it already. */
    table?: string | null;
}

export interface AffectedLine {
    text: string;
    /** It changes every row in the table, which the card says in red. */
    everyRow: boolean;
}

/**
 * The approval cards' line under a write: "Affects 12 of 4,210 rows in
 * orders", or "Affects every row of 200+ rows" for one with no WHERE. Null
 * when there is neither, for the card to fall back on the planner's estimate
 * or say why it has no number. A count past a probed size stands alone,
 * "Affects 1,204 rows in orders" (`tableTotal`).
 *
 * `format` writes each number. The agent's card keeps the default, the way
 * the agent is told it; the SQL editor's writes them the machine's way, as
 * the rest of the editor does.
 */
export function affectedLine(
    { rows, tableRows, tableRowsCapped: capped, unbounded, verb, table }: ImpactCounts,
    format: (n: number) => string = formatRows,
): AffectedLine | null {
    const where = table ? ` in ${table}` : '';
    const size = (n: number) => `${format(n)}${capped ? '+' : ''} ${n === 1 && !capped ? 'row' : 'rows'}`;
    if (rows === null) {
        // No WHERE, so every row. Said without a number: a probe that stopped
        // short is not a count.
        if (!unbounded || tableRows === null) return null;
        return { text: `Affects every row${tableRows > 0 ? ` of ${size(tableRows)}` : ''}${where}`, everyRow: true };
    }
    if (verb === 'INSERT') return { text: `Adds ${format(rows)} ${rows === 1 ? 'row' : 'rows'}${table ? ` to ${table}` : ''}`, everyRow: false };
    const total = tableTotal(rows, tableRows, capped);
    const counted = total === null ? `${format(rows)} ${rows === 1 ? 'row' : 'rows'}` : `${format(rows)} of ${size(total)}`;
    const everyRow = unbounded || (total !== null && !capped && rows >= total);
    return { text: `Affects ${counted}${where}${everyRow ? ', every row in the table' : ''}`, everyRow };
}

/**
 * Preview every statement that changes something. Reads are skipped: they have
 * no impact to approve, and previewing them would double the work of running
 * them.
 */
export async function previewImpact(
    statements: StatementClassification[],
    dialect: SqlDialect,
    run: PreviewRunner,
    /** `run` sends what is asked in the same moment together, so ask about every statement at once. */
    atOnce = false,
): Promise<ImpactEstimate[]> {
    if (atOnce) return Promise.all(statements.filter((s) => s.kind !== 'read').map((s) => previewStatement(s, dialect, run, dialect === 'postgres')));
    const previews: ImpactEstimate[] = [];
    for (const statement of statements) {
        if (statement.kind === 'read') continue;
        previews.push(await previewStatement(statement, dialect, run));
    }
    return previews;
}
