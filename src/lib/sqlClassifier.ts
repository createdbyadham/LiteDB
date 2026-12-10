// Classifies a SQL statement by what it does to the database.
//
// This is the input to every decision the write-safety layer makes: whether a
// statement runs at all, whether it needs approval, what the approval dialog
// shows, and what the audit log records. It answers three questions the
// read-only guard in sqlGuard.ts cannot: what category the statement falls in,
// *why*, and what it targets.
//
// These traps drive most of the code here. All of them fail open, they make a
// dangerous statement look safe, so each is handled explicitly:
//
//   1. `EXPLAIN ANALYZE DELETE FROM t` actually deletes. In Postgres, ANALYZE
//      executes the statement it is explaining. Treating every EXPLAIN as a
//      read is a data-loss bug.
//   2. `WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x` deletes, and
//      leads with WITH. Classifying on the leading keyword alone misses it.
//   3. `UPDATE t SET x = (SELECT y FROM z WHERE q)` has no WHERE of its own,
//      the only WHERE belongs to the subquery. It rewrites every row. A
//      substring search for "where" calls this bounded; it is not.
//   4. `WITH x AS (SELECT 1) DELETE FROM t` also leads with WITH, and deletes
//      at the top level.
//   5. The engines disagree on where strings and comments end (see
//      sqlTokenizer.ts), so a classification is made for one dialect. Where
//      MySQL's sql_mode could change the reading, the worst reading counts.
//      Without a dialect it is made for each engine, and the worst counts;
//      where they end statements in different places, none is trusted.
//
// Kept free of browser, Tauri and network imports so the eval harness can
// exercise it directly.

import type { SqlDialect } from './schemaTypes';
import {
    EXECUTABLE_COMMENT,
    objectAt,
    OTHER_MYSQL_READINGS,
    splitStatements,
    tokenize,
    type Reading,
    type SqlToken,
} from './sqlTokenizer';

export type StatementKind =
    /** Returns rows, changes nothing. */
    | 'read'
    /** Changes rows, bounded by a predicate. */
    | 'write'
    /** Unbounded row change, or removal of a schema object. */
    | 'destructive'
    /** Creates or alters a schema object without destroying data. */
    | 'ddl'
    /** Changes engine or session state: transactions, SET, PRAGMA writes. */
    | 'session'
    /** Unrecognised. Gated as if destructive, see `effectiveKind`. */
    | 'unknown';

/**
 * Ordering used to reduce a multi-statement script to a single risk level, and
 * to compare a statement against a policy ceiling. Not a claim that DDL is
 * always safer than a write, it is the order in which the gate escalates.
 */
export const KIND_SEVERITY: Record<StatementKind, number> = {
    read: 0,
    session: 1,
    ddl: 2,
    write: 3,
    destructive: 4,
    unknown: 5,
};

/**
 * What a statement is gated *as*. An unrecognised statement is treated as
 * destructive rather than waved through: the classifier not recognising
 * something is precisely when it is least safe to assume it is harmless.
 */
export function effectiveKind(kind: StatementKind): Exclude<StatementKind, 'unknown'> {
    return kind === 'unknown' ? 'destructive' : kind;
}

export interface StatementClassification {
    /** The statement as written, trimmed, without its terminating semicolon. */
    sql: string;
    kind: StatementKind;
    /** Leading keyword, uppercased. Empty when the statement has no keyword. */
    verb: string;
    /** Write target, schema-qualified as written. Null when not identifiable. */
    table: string | null;
    /**
     * True for an UPDATE, DELETE or TRUNCATE with no predicate of its own,
     * the case the spec calls out for hard interception.
     */
    unbounded: boolean;
    /** The top-level WHERE predicate, verbatim. Feeds the row-count preview. */
    predicate: string | null;
    /** Plain-language justification, shown to the user in the approval dialog. */
    reason: string;
    /** The dialect it was read as, for whatever reads its tokens again. */
    dialect?: SqlDialect;
}

/** Verbs that can begin a statement, used to find the target of an EXPLAIN. */
const STATEMENT_VERBS = new Set([
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'WITH', 'MERGE', 'CREATE', 'DROP',
    'ALTER', 'TRUNCATE', 'VALUES', 'TABLE', 'REPLACE', 'COPY', 'GRANT', 'REVOKE',
]);

/** Verbs that modify rows, wherever they appear, including inside a CTE. */
const MODIFYING_VERBS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE']);

/**
 * Words that end a WHERE predicate at the same nesting level. Everything
 * between WHERE and one of these is the predicate.
 */
const PREDICATE_TERMINATORS = new Set([
    'RETURNING', 'ORDER', 'LIMIT', 'GROUP', 'HAVING', 'WINDOW', 'FETCH', 'OFFSET',
]);

/** Noise between a verb and its target: DELETE FROM ONLY "public"."t". */
const TARGET_SKIP = new Set(['FROM', 'INTO', 'TABLE', 'ONLY', 'IF', 'EXISTS', 'NOT']);

/** More of it in MySQL: UPDATE LOW_PRIORITY IGNORE t. */
const MYSQL_TARGET_SKIP = new Set([
    'IGNORE', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK', 'TEMPORARY',
]);

/** Object keywords after DROP, used only to describe what is being removed. */
const DROP_OBJECTS = new Set([
    'TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'DATABASE', 'TRIGGER', 'SEQUENCE',
    'FUNCTION', 'PROCEDURE', 'TYPE', 'EXTENSION', 'MATERIALIZED',
]);

/**
 * What a CREATE makes that runs statements of its own later, and when. Making
 * it changes no rows; what its body does happens each time it runs.
 */
const RUNS_LATER = new Map([
    ['TRIGGER', 'each time it fires'],
    ['FUNCTION', 'each time it is called'],
    ['PROCEDURE', 'each time it is called'],
    ['EVENT', 'on its schedule'],
]);

/**
 * What can follow DROP inside an ALTER without taking any data with it, and
 * how to say it: a constraint, a column's default or NOT NULL, a generated
 * column's expression (its values stay, as plain data) or an identity
 * (likewise). Postgres spellings; SQLite's ALTER has none of these, and its
 * only DROP is DROP COLUMN.
 */
const ALTER_DROP_KEEPS_DATA = new Map([
    ['CONSTRAINT', 'a constraint'],
    ['DEFAULT', 'a default'],
    ['NOT', 'NOT NULL'],
    ['EXPRESSION', 'a generated expression'],
    ['IDENTITY', 'an identity'],
]);

/** What a DROP can name that takes rows with it. */
const DROP_LOSES_ROWS = new Set(['TABLE', 'SCHEMA', 'DATABASE']);

/**
 * SQLite pragmas whose argument in parentheses names what to report on: a
 * table, an index, or how many problems a check lists. For any other pragma,
 * `query_only(0)` sets the value just as `query_only = 0` does.
 */
const PRAGMA_ARGUMENT_READS = new Set([
    'FOREIGN_KEY_CHECK', 'FOREIGN_KEY_LIST', 'INDEX_INFO', 'INDEX_LIST', 'INDEX_XINFO',
    'INTEGRITY_CHECK', 'QUICK_CHECK', 'TABLE_INFO', 'TABLE_LIST', 'TABLE_XINFO',
]);

/**
 * Whether running a statement would lose data the database cannot give back:
 * an UPDATE or DELETE with no WHERE, a TRUNCATE, dropping a table, schema,
 * database or column, or any DROP with CASCADE (which can take columns and
 * tables with it). Narrower than `unbounded`, which also covers dropping an
 * index, view, trigger or function: those lose a definition, not rows. For
 * reactions meant for real risk, like Star breaking into a sweat; the safety
 * gate goes by `kind` and `unbounded`.
 */
export function losesData(statement: StatementClassification): boolean {
    if (!statement.unbounded) return false;
    if (statement.verb !== 'DROP') return true;
    const words = tokenize(statement.sql, statement.dialect)
        .filter((t) => t.kind === 'word' && t.depth === 0)
        .map((t) => t.value);
    // DROP TABLE, or DROP TEMPORARY TABLE where that is spelled out.
    return words.includes('CASCADE') || words.slice(1, 3).some((w) => DROP_LOSES_ROWS.has(w));
}

/** MySQL commits what is open before and after these, whatever transaction they are in. */
const MYSQL_COMMITS = new Set([
    'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'LOCK', 'UNLOCK', 'GRANT', 'REVOKE',
    'ANALYZE', 'OPTIMIZE', 'REPAIR',
]);

/**
 * Why MySQL cannot run these as all or nothing, or null when it can. A single
 * statement always can.
 */
export function mysqlNotAtomic(sqls: string[]): { statement: number; message: string } | null {
    if (sqls.length < 2) return null;
    for (const [statement, sql] of sqls.entries()) {
        const first = tokenize(sql, 'mysql')[0];
        if (first?.kind === 'word' && MYSQL_COMMITS.has(first.value)) {
            return {
                statement,
                message: `MySQL commits at ${first.value}, so these statements cannot run as all or nothing. Nothing ran. Run them one at a time, or with Transaction off.`,
            };
        }
        if (first?.kind === 'punct' && first.value === EXECUTABLE_COMMENT) {
            return { statement, message: 'A /*! comment may commit, so these statements cannot run as all or nothing. Nothing ran.' };
        }
    }
    return null;
}

/** "a", "a and b", "a, b and c". */
function listOf(items: string[]): string {
    return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Index of the first top-level `WHERE`, or -1. */
function topLevelWhereIndex(tokens: SqlToken[]): number {
    return tokens.findIndex((t) => t.kind === 'word' && t.value === 'WHERE' && t.depth === 0);
}

/** Text of the top-level WHERE predicate, or null when there is none. */
function extractPredicate(sql: string, tokens: SqlToken[]): string | null {
    const whereAt = topLevelWhereIndex(tokens);
    if (whereAt === -1) return null;

    const from = tokens[whereAt].end;
    for (let i = whereAt + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === 'word' && token.depth === 0 && PREDICATE_TERMINATORS.has(token.value)) {
            return sql.slice(from, token.start).trim() || null;
        }
    }
    return sql.slice(from).trim() || null;
}

/**
 * The identifier a verb acts on, the table for a write, the created object
 * for a CREATE. Joins `schema.table` back together.
 *
 * Sliced from the original text rather than read off `token.value`, because
 * the tokenizer uppercases bare words: reading `value` would turn a table
 * named `Orders` into `ORDERS`, which the row-count preview would then quote
 * into a name that does not exist.
 */
function extractTarget(sql: string, tokens: SqlToken[], verbIndex: number, dialect?: SqlDialect): string | null {
    let i = verbIndex + 1;
    while (i < tokens.length) {
        const token = tokens[i];
        if (
            token.kind === 'word' &&
            (TARGET_SKIP.has(token.value) ||
                DROP_OBJECTS.has(token.value) ||
                (dialect === 'mysql' && MYSQL_TARGET_SKIP.has(token.value)))
        ) {
            i++;
            continue;
        }
        if (token.kind !== 'word' && token.kind !== 'ident') return null;
        break;
    }
    if (i >= tokens.length) return null;

    const first = i;
    // schema.table, a dot immediately followed by another name part.
    while (
        tokens[i + 1]?.kind === 'punct' &&
        tokens[i + 1].value === '.' &&
        (tokens[i + 2]?.kind === 'word' || tokens[i + 2]?.kind === 'ident')
    ) {
        i += 2;
    }
    return sql.slice(tokens[first].start, tokens[i].end) || null;
}

/** Slice out the parenthesised group a token at `index` sits inside. */
function sliceEnclosingGroup(sql: string, tokens: SqlToken[], index: number): string {
    const depth = tokens[index].depth;
    for (let i = index + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === 'punct' && token.value === ')' && token.depth === depth - 1) {
            return sql.slice(tokens[index].start, token.start);
        }
    }
    return sql.slice(tokens[index].start);
}

/**
 * Classify a single statement.
 *
 * Re-tokenizes rather than reusing script-level token offsets, so offsets stay
 * local to `sql`. Scripts are short and this runs once per execution, not per
 * row.
 */
export function classifyStatement(sql: string, dialect?: SqlDialect): StatementClassification {
    const first = { ...classifyReading(sql, { dialect }, 0), dialect };
    if (!dialect) return worstOfEngines(sql, first);
    if (dialect !== 'mysql' || !sql.includes('\\')) return first;
    // A backslash next to a quote means one thing or another by the server's
    // sql_mode, which can change under the session. The worst reading counts.
    for (const reading of OTHER_MYSQL_READINGS) {
        const split = splitStatements(sql, reading);
        const others = split.map((s) => classifyReading(s.sql, reading, 0));
        const worse = others.some((o) => KIND_SEVERITY[o.kind] > KIND_SEVERITY[first.kind]);
        const unbounded = !first.unbounded && others.some((o) => o.unbounded);
        // A second statement in a string we would send as one is never expected.
        const hidden = split.length > 1 && first.kind !== 'read';
        if (worse || unbounded || hidden) {
            return {
                ...first,
                kind: 'unknown',
                unbounded: true,
                predicate: null,
                reason: 'a backslash in a quoted string can end it early on this server, changing what runs',
            };
        }
    }
    return first;
}

/** Why nothing in a script is trusted when the engines would split it differently. */
const ENGINES_DISAGREE = 'without knowing the database, LiteDB cannot tell where these statements end';

/** Readings besides SQLite's, the tokenizer's own, for text whose engine is not known. */
function otherEngines(text: string): Reading[] {
    return [{ dialect: 'postgres' }, { dialect: 'mysql' }, ...(text.includes('\\') ? OTHER_MYSQL_READINGS : [])];
}

/** Where each statement of a reading starts and ends, to compare readings by. */
function boundaries(script: string, reading: Reading): string {
    return splitStatements(script, reading)
        .map((s) => `${s.start}+${s.sql.length}`)
        .join(' ');
}

/**
 * A statement whose engine is not known, as the worst of SQLite's reading,
 * `first`, and each other engine's. Unknown when one engine would find more
 * statements in it than another: the gate would see one, and the engine run
 * another.
 */
function worstOfEngines(sql: string, first: StatementClassification): StatementClassification {
    const own = boundaries(sql, {});
    let worst = first;
    for (const reading of otherEngines(sql)) {
        if (boundaries(sql, reading) !== own) {
            return { ...first, kind: 'unknown', unbounded: true, predicate: null, reason: ENGINES_DISAGREE };
        }
        const other = classifyReading(sql, reading, 0);
        if (KIND_SEVERITY[other.kind] > KIND_SEVERITY[worst.kind]) {
            worst = { ...other, dialect: undefined };
        } else if (other.unbounded && !worst.unbounded) {
            worst = { ...worst, unbounded: true, predicate: null };
        }
    }
    return worst;
}

/** Verbs whose statement starts at `at`, not `FOR UPDATE` or `REPLACE(...)`. */
function modifiesAt(tokens: SqlToken[], at: number): boolean {
    const t = tokens[at];
    if (t.kind !== 'word' || !MODIFYING_VERBS.has(t.value)) return false;
    const previous = tokens[at - 1];
    const next = tokens[at + 1];
    if (t.value === 'REPLACE' && next?.kind === 'punct' && next.value === '(') return false;
    // FOR UPDATE, FOR NO KEY UPDATE.
    return !(t.value === 'UPDATE' && previous?.kind === 'word' && ['FOR', 'KEY'].includes(previous.value));
}

function classifyReading(sql: string, reading: Reading, recursionDepth: number): StatementClassification {
    const { dialect } = reading;
    const trimmed = sql.trim().replace(/;\s*$/, '').trim();
    const tokens = tokenize(trimmed, reading);
    const base = { sql: trimmed, table: null, unbounded: false, predicate: null, dialect };

    if (!trimmed || tokens.length === 0) {
        return { ...base, kind: 'unknown', verb: '', reason: 'empty statement' };
    }

    // MySQL runs what is inside /*! ... */, some of it only on some versions.
    if (tokens.some((t) => t.kind === 'punct' && t.value === EXECUTABLE_COMMENT)) {
        return {
            ...base,
            kind: 'unknown',
            verb: tokens[0].kind === 'word' ? tokens[0].value : '',
            unbounded: true,
            reason: 'MySQL runs what is inside a /*! comment, which LiteDB does not read',
        };
    }

    // A statement whose first token is a quoted identifier, a literal or
    // punctuation has no verb to reason about, so it is unrecognised rather
    // than harmless.
    const verb = tokens[0].kind === 'word' ? tokens[0].value : '';
    if (!verb) {
        return {
            ...base,
            kind: 'unknown',
            verb: '',
            reason: 'statement does not begin with a SQL keyword',
        };
    }

    // Without a dialect `#` may be MySQL's comment or Postgres's operator. A WHERE that a `#` may hide
    // is not trusted: `DELETE FROM t # WHERE id = 1` deletes every row on MySQL.
    const whereAt = topLevelWhereIndex(tokens);
    const hashHidesWhere =
        whereAt !== -1 &&
        tokens.some((t) => {
            // A `#` after WHERE only shortens the predicate, and the row count
            // runs on the server, which reads the same comment.
            if (dialect || t.kind !== 'punct' || t.value !== '#' || t.start > tokens[whereAt].start) return false;
            const lineEnd = trimmed.indexOf('\n', t.start);
            return lineEnd === -1 || lineEnd > tokens[whereAt].start;
        });
    const predicate = hashHidesWhere ? null : extractPredicate(trimmed, tokens);
    const hasTopLevelWhere = whereAt !== -1 && !hashHidesWhere;

    switch (verb) {
        // `TABLE t` is the Postgres shorthand for `SELECT * FROM t`.
        case 'SELECT':
        case 'VALUES':
        case 'TABLE': {
            // SELECT ... INTO makes a table in Postgres and can write a file on
            // the server in MySQL, which a read-only transaction allows.
            // SELECT INTO can also sit in a parenthesised part, so depth is ignored.
            const into = dialect === 'sqlite' ? undefined : tokens.find((t, i) => t.kind === 'word' && t.value === 'INTO' && i > 0);
            if (into) {
                return { ...base, kind: 'unknown', verb, reason: `${verb} ... INTO writes what it reads somewhere else` };
            }
            return { ...base, kind: 'read', verb, predicate, reason: 'reads rows, changes nothing' };
        }

        case 'DESCRIBE':
        case 'DESC':
            // MySQL's other spellings of EXPLAIN.
            return classifyExplain(trimmed, tokens, reading, recursionDepth);

        case 'SHOW':
            return { ...base, kind: 'read', verb, predicate, reason: 'reads rows, changes nothing' };

        case 'EXPLAIN':
            return classifyExplain(trimmed, tokens, reading, recursionDepth);

        case 'ANALYZE':
            // MariaDB's ANALYZE <statement> runs the statement.
            if (dialect === 'mysql' && !tokens.some((t, i) => i <= 2 && t.kind === 'word' && t.value === 'TABLE')) {
                return classifyExplain(trimmed, tokens, reading, recursionDepth);
            }
            // Bare ANALYZE collects planner statistics. It writes catalog data
            // but no user rows.
            return { ...base, kind: 'ddl', verb, reason: 'refreshes planner statistics' };

        case 'WITH':
            return classifyCte(trimmed, tokens, predicate, reading, recursionDepth);

        case 'PRAGMA': {
            // PRAGMA [schema.]name reads it. A value after `=` or in
            // parentheses sets it, unless the pragma reports on what it names.
            const open = tokens.findIndex((t) => t.kind === 'punct' && t.value === '(' && t.depth === 0);
            const name = open > 0 ? tokens[open - 1].value.toUpperCase() : null;
            const assigns =
                tokens.some((t) => t.kind === 'punct' && t.value === '=') ||
                (name !== null && !PRAGMA_ARGUMENT_READS.has(name));
            return assigns
                ? { ...base, kind: 'session', verb, reason: 'changes a SQLite engine setting' }
                : { ...base, kind: 'read', verb, reason: 'reads a SQLite engine setting' };
        }

        case 'INSERT':
        case 'REPLACE':
        case 'COPY':
        case 'MERGE': {
            const table = extractTarget(trimmed, tokens, 0, dialect);
            return {
                ...base,
                kind: 'write',
                verb,
                table,
                predicate,
                reason: `adds or replaces rows in ${table ?? 'a table'}`,
            };
        }

        case 'UPDATE':
        case 'DELETE': {
            const table = extractTarget(trimmed, tokens, 0, dialect);
            const target = table ?? 'the table';
            const action = verb === 'UPDATE' ? 'rewrites' : 'removes';
            if (!hasTopLevelWhere) {
                return {
                    ...base,
                    kind: 'destructive',
                    verb,
                    table,
                    unbounded: true,
                    reason: `${verb} with no WHERE clause, ${action} every row in ${target}`,
                };
            }
            return {
                ...base,
                kind: 'write',
                verb,
                table,
                predicate,
                reason: `${action} rows in ${target} matching the WHERE clause`,
            };
        }

        case 'TRUNCATE': {
            const table = extractTarget(trimmed, tokens, 0, dialect);
            return {
                ...base,
                kind: 'destructive',
                verb,
                table,
                unbounded: true,
                reason: `empties ${table ?? 'the table'} completely`,
            };
        }

        case 'DROP': {
            const object = tokens
                .find((t) => t.kind === 'word' && DROP_OBJECTS.has(t.value))
                ?.value.toLowerCase();
            const table = extractTarget(trimmed, tokens, 0, dialect);
            return {
                ...base,
                kind: 'destructive',
                verb,
                table,
                unbounded: true,
                reason: `permanently removes the ${object ?? 'object'} ${table ?? ''}`.trim(),
            };
        }

        case 'ALTER': {
            // MySQL's ALTER EVENT may give the event a new body. Its statements
            // run on the event's schedule, so a DROP among them is not this
            // ALTER dropping part of a table. Postgres's ALTER EVENT TRIGGER
            // is read like any other ALTER.
            const objectIndex = objectAt(tokens);
            const object = tokens[objectIndex];
            const next = tokens[objectIndex + 1];
            if (object?.kind === 'word' && object.value === 'EVENT' && !(next?.kind === 'word' && next.value === 'TRIGGER')) {
                const event = extractTarget(trimmed, tokens, objectIndex, dialect);
                return {
                    ...base,
                    kind: 'ddl',
                    verb,
                    table: event,
                    reason: `changes ${event ? `the event ${event}` : 'an event'}, which runs ${RUNS_LATER.get('EVENT')}`,
                };
            }
            const table = extractTarget(trimmed, tokens, 0, dialect);
            // ALTER TABLE t DROP [COLUMN] c destroys that column's data. A
            // DROP that removes a constraint, a default, NOT NULL, a generated
            // column's expression or an identity loses nothing: every row and
            // value is still there afterwards. Each top-level DROP must be one
            // of those for the ALTER to count as a schema change; any other,
            // including a form not recognised here, stays destructive.
            const top = tokens.filter((t) => t.depth === 0);
            const dropped = top.flatMap((t, i) =>
                t.kind === 'word' && t.value === 'DROP' ? [top[i + 1]] : [],
            );
            const keepsData = (next: SqlToken | undefined) =>
                next?.kind === 'word' && ALTER_DROP_KEEPS_DATA.has(next.value);
            if (dropped.some((next) => !keepsData(next))) {
                return {
                    ...base,
                    kind: 'destructive',
                    verb,
                    table,
                    unbounded: true,
                    reason: `drops part of ${table ?? 'a table'}, destroying the data it holds`,
                };
            }
            if (dropped.length) {
                const what = [...new Set(dropped.map((next) => ALTER_DROP_KEEPS_DATA.get(next!.value)!))];
                return {
                    ...base,
                    kind: 'ddl',
                    verb,
                    table,
                    reason: `drops ${listOf(what)} from ${table ?? 'a table'}; every row and value stays`,
                };
            }
            return {
                ...base,
                kind: 'ddl',
                verb,
                table,
                reason: `changes the structure of ${table ?? 'a table'}`,
            };
        }

        case 'CREATE': {
            // The name follows the object: TEMP, OR REPLACE or a MySQL DEFINER
            // before it is not one.
            const objectIndex = objectAt(tokens);
            const table = extractTarget(trimmed, tokens, objectIndex, dialect);
            const object = tokens[objectIndex]?.kind === 'word' ? tokens[objectIndex].value : '';
            const next = tokens[objectIndex + 1];
            // Postgres's CREATE EVENT TRIGGER makes a trigger, not a scheduled event.
            const made = object === 'EVENT' && next?.kind === 'word' && next.value === 'TRIGGER' ? 'TRIGGER' : object;
            const when = RUNS_LATER.get(made);
            if (when) {
                const replaces = tokens[1]?.kind === 'word' && tokens[1].value === 'OR';
                const what = table ? `the ${made.toLowerCase()} ${table}` : `a ${made.toLowerCase()}`;
                return {
                    ...base,
                    kind: 'ddl',
                    verb,
                    table,
                    reason: `${replaces ? 'creates or replaces' : 'creates'} ${what}, which runs ${when}`,
                };
            }
            return { ...base, kind: 'ddl', verb, table, reason: 'changes schema or permissions without removing rows' };
        }

        case 'REINDEX':
        case 'COMMENT':
        case 'VACUUM':
        case 'GRANT':
        case 'REVOKE':
            return {
                ...base,
                kind: 'ddl',
                verb,
                table: extractTarget(trimmed, tokens, 0, dialect),
                reason: 'changes schema or permissions without removing rows',
            };

        case 'BEGIN':
        case 'START':
        case 'COMMIT':
        case 'END':
        case 'ROLLBACK':
        case 'SAVEPOINT':
        case 'RELEASE':
        case 'SET':
        case 'RESET':
        case 'DISCARD':
        case 'ATTACH':
        case 'DETACH':
            return {
                ...base,
                kind: 'session',
                verb,
                reason: 'changes transaction or session state',
            };

        default:
            return {
                ...base,
                kind: 'unknown',
                verb,
                reason: `unrecognised statement "${verb}", gated as destructive`,
            };
    }
}

/**
 * `EXPLAIN` is a read, unless it is `EXPLAIN ANALYZE`, which runs the
 * statement for real and reports what happened. The ANALYZE check ignores
 * nesting depth on purpose, so the Postgres option-list form
 * `EXPLAIN (ANALYZE, BUFFERS) DELETE ...` is caught too.
 */
function classifyExplain(
    sql: string,
    tokens: SqlToken[],
    reading: Reading,
    recursionDepth: number,
): StatementClassification {
    const base = { sql, table: null, unbounded: false, predicate: null, dialect: reading.dialect };
    const planOnly: StatementClassification = {
        ...base,
        kind: 'read',
        verb: tokens[0].value,
        reason: 'shows the query plan without running it',
    };

    // SQLite applies many settings while it compiles the PRAGMA, so EXPLAIN
    // PRAGMA query_only = 0 changes the setting without running anything.
    const pragmaAt = tokens[1]?.value === 'QUERY' && tokens[2]?.value === 'PLAN' ? 3 : 1;
    const pragma = tokens[pragmaAt];
    if (tokens[0].value === 'EXPLAIN' && pragma?.kind === 'word' && pragma.value === 'PRAGMA' && recursionDepth <= 4) {
        const inner = classifyReading(sql.slice(pragma.start), reading, recursionDepth + 1);
        if (inner.kind !== 'read') {
            return { ...inner, sql, reason: `${inner.reason}, even under EXPLAIN` };
        }
    }

    const executes = tokens.some((t) => t.kind === 'word' && t.value === 'ANALYZE');
    if (!executes || recursionDepth > 4) return planOnly;

    const innerAt = tokens.findIndex(
        (t) => t.kind === 'word' && t.depth === 0 && STATEMENT_VERBS.has(t.value),
    );
    if (innerAt === -1) return planOnly;

    const inner = classifyReading(sql.slice(tokens[innerAt].start), reading, recursionDepth + 1);
    return {
        ...inner,
        sql,
        verb: 'EXPLAIN',
        reason: `EXPLAIN ANALYZE runs the statement for real, ${inner.reason}`,
    };
}

/**
 * A CTE is a read unless one of its branches modifies rows. Postgres allows
 * `WITH x AS (DELETE ... RETURNING *) SELECT * FROM x`, which deletes while
 * leading with a harmless-looking keyword.
 *
 * The modifying branch is re-classified on its own so a bounded DELETE inside
 * a CTE is recognised as bounded, rather than being flagged unbounded because
 * its WHERE sits below the statement's top level.
 */
function classifyCte(
    sql: string,
    tokens: SqlToken[],
    predicate: string | null,
    reading: Reading,
    recursionDepth: number,
): StatementClassification {
    const base = { sql, table: null, unbounded: false, predicate, dialect: reading.dialect };

    if (recursionDepth > 4) {
        return { ...base, kind: 'unknown', verb: 'WITH', reason: 'CTE nested too deeply to classify' };
    }

    // The statement after the CTEs, when it is the one that writes.
    const main = tokens.findIndex((t, i) => i > 0 && t.depth === 0 && modifiesAt(tokens, i));
    const modifyingAt = tokens.findIndex((t, i) => t.depth > 0 && modifiesAt(tokens, i));
    if (main !== -1) {
        const body = classifyReading(sql.slice(tokens[main].start), reading, recursionDepth + 1);
        // A CTE that writes as well may be the worse of the two.
        const inCte =
            modifyingAt === -1
                ? null
                : classifyReading(sliceEnclosingGroup(sql, tokens, modifyingAt), reading, recursionDepth + 1);
        const worst = inCte && KIND_SEVERITY[inCte.kind] > KIND_SEVERITY[body.kind] ? inCte : body;
        // The predicate reads the CTEs, so it cannot be counted on its own.
        return { ...worst, sql, verb: 'WITH', predicate: null, reason: `WITH, then: ${worst.reason}` };
    }
    if (modifyingAt === -1) {
        const into =
            reading.dialect !== 'sqlite' && tokens.some((t) => t.kind === 'word' && t.value === 'INTO');
        if (into) {
            return { ...base, kind: 'unknown', verb: 'WITH', reason: 'SELECT ... INTO writes what it reads somewhere else' };
        }
        return { ...base, kind: 'read', verb: 'WITH', reason: 'reads rows, changes nothing' };
    }

    // Several CTEs may write; the worst of them speaks for the statement.
    const branch = tokens
        .flatMap((t, i) => (t.depth > 0 && modifiesAt(tokens, i) ? [i] : []))
        .map((i) => classifyReading(sliceEnclosingGroup(sql, tokens, i), reading, recursionDepth + 1))
        .reduce((a, b) => (KIND_SEVERITY[b.kind] > KIND_SEVERITY[a.kind] ? b : a));
    return {
        ...branch,
        sql,
        verb: 'WITH',
        reason: `data-modifying CTE: ${branch.reason}`,
    };
}

export interface ScriptClassification {
    statements: StatementClassification[];
    /** The most severe kind in the script, gated (so never 'unknown'). */
    kind: Exclude<StatementKind, 'unknown'>;
    /** The statement that set `kind`, for the approval dialog's headline. */
    worst: StatementClassification | null;
}

/** Classify every statement in a script and report the worst of them. */
export function classifyScript(script: string, dialect?: SqlDialect): ScriptClassification {
    let statements = splitStatements(script, { dialect }).map((s) => classifyStatement(s.sql, dialect));

    // Without a dialect each statement is already the worst of every engine's
    // reading of it, which holds only while they agree on where it ends.
    if (!dialect) {
        const own = boundaries(script, {});
        if (otherEngines(script).some((reading) => boundaries(script, reading) !== own)) {
            statements = statements.map((s) => ({ ...s, kind: 'unknown', unbounded: true, predicate: null, reason: ENGINES_DISAGREE }));
        }
    }

    // A string that ends elsewhere under another sql_mode can join or split
    // statements, so the whole script is read again each way.
    if (dialect === 'mysql' && script.includes('\\')) {
        const worstOf = (list: StatementClassification[]) => Math.max(-1, ...list.map((s) => KIND_SEVERITY[s.kind]));
        const here = worstOf(statements);
        const ambiguous = OTHER_MYSQL_READINGS.some((reading) => {
            const other = splitStatements(script, reading).map((s) => classifyReading(s.sql, reading, 0));
            return worstOf(other) > here || (other.some((s) => s.unbounded) && !statements.some((s) => s.unbounded));
        });
        if (ambiguous) {
            statements = statements.map((s) => ({
                ...s,
                kind: 'unknown',
                unbounded: true,
                predicate: null,
                reason: 'a backslash in a quoted string can end it early on this server, changing what runs',
            }));
        }
    }

    return summarizeStatements(statements);
}

/** Statements already classified one by one, with the worst of them. */
export function summarizeStatements(statements: StatementClassification[]): ScriptClassification {
    let worst: StatementClassification | null = null;
    for (const statement of statements) {
        if (worst === null || KIND_SEVERITY[statement.kind] > KIND_SEVERITY[worst.kind]) {
            worst = statement;
        }
    }

    return {
        statements,
        kind: worst ? effectiveKind(worst.kind) : 'read',
        worst,
    };
}
