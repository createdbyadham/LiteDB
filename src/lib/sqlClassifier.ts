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
//   6. SQL Server needs no `;` between statements, and Oracle runs whole
//      programs in one. Both have a reader of their own (classifyTsql.ts,
//      classifyOracle.ts), called from here.
//
// Kept free of browser, Tauri and network imports so the eval harness can
// exercise it directly.

import { classifyOracle } from './classifyOracle';
import { classifyTsql } from './classifyTsql';
import type { SqlDialect } from './schemaTypes';
import { effectiveKind, KIND_SEVERITY, listOf, type StatementClassification, type StatementKind } from './statementKinds';
import {
    EXECUTABLE_COMMENT,
    objectAt,
    OTHER_MYSQL_READINGS,
    OTHER_POSTGRES_READINGS,
    splitStatements,
    tokenize,
    type Reading,
    type SqlToken,
} from './sqlTokenizer';

export { effectiveKind, KIND_SEVERITY, type StatementClassification, type StatementKind } from './statementKinds';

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
 * SQLite pragmas that only report a value when given none. Others change the
 * file with no value at all: optimize can write sqlite_stat1,
 * incremental_vacuum frees pages, wal_checkpoint moves the log into the
 * database. A pragma not listed, one SQLite added later included, is not
 * trusted to read.
 */
const PRAGMA_BARE_READS = new Set([
    'ANALYSIS_LIMIT', 'APPLICATION_ID', 'AUTO_VACUUM', 'AUTOMATIC_INDEX', 'BUSY_TIMEOUT', 'CACHE_SIZE',
    'CACHE_SPILL', 'CELL_SIZE_CHECK', 'CHECKPOINT_FULLFSYNC', 'COLLATION_LIST', 'COMPILE_OPTIONS',
    'COUNT_CHANGES', 'DATA_STORE_DIRECTORY', 'DATA_VERSION', 'DATABASE_LIST', 'DEFAULT_CACHE_SIZE',
    'DEFER_FOREIGN_KEYS', 'EMPTY_RESULT_CALLBACKS', 'ENCODING', 'FOREIGN_KEY_CHECK', 'FOREIGN_KEYS',
    'FREELIST_COUNT', 'FULL_COLUMN_NAMES', 'FULLFSYNC', 'FUNCTION_LIST', 'HARD_HEAP_LIMIT',
    'IGNORE_CHECK_CONSTRAINTS', 'INTEGRITY_CHECK', 'JOURNAL_MODE', 'JOURNAL_SIZE_LIMIT',
    'LEGACY_ALTER_TABLE', 'LEGACY_FILE_FORMAT', 'LOCKING_MODE', 'MAX_PAGE_COUNT', 'MMAP_SIZE',
    'MODULE_LIST', 'PAGE_COUNT', 'PAGE_SIZE', 'PRAGMA_LIST', 'QUERY_ONLY', 'QUICK_CHECK',
    'READ_UNCOMMITTED', 'RECURSIVE_TRIGGERS', 'REVERSE_UNORDERED_SELECTS', 'SCHEMA_VERSION',
    'SECURE_DELETE', 'SHORT_COLUMN_NAMES', 'SOFT_HEAP_LIMIT', 'SYNCHRONOUS', 'TABLE_LIST', 'TEMP_STORE',
    'TEMP_STORE_DIRECTORY', 'THREADS', 'TRUSTED_SCHEMA', 'USER_VERSION', 'WAL_AUTOCHECKPOINT',
    'WRITABLE_SCHEMA',
]);

/**
 * Whether a statement calls Postgres's set_config(), which changes a setting
 * for the rest of the session from inside a query. standard_conforming_strings
 * is one: turned off, a backslash escapes a quote, and text LiteDB reads as
 * one statement can hold several.
 */
function callsSetConfig(tokens: SqlToken[]): boolean {
    return tokens.some(
        (t, i) =>
            (t.kind === 'word' || t.kind === 'ident') &&
            t.value.toUpperCase() === 'SET_CONFIG' &&
            tokens[i + 1]?.kind === 'punct' &&
            tokens[i + 1].value === '(',
    );
}

const SET_CONFIG_REASON = 'set_config() changes a server setting for the rest of the session';

/**
 * Words that start a statement in a MySQL event's body that the gate must
 * see. Control flow (BEGIN, IF, WHILE, DECLARE) and plain reads around them
 * are passed over; each of these is read up to its own semicolon.
 */
const EVENT_BODY_VERBS = new Set([
    'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE', 'RENAME', 'GRANT',
    'REVOKE', 'CALL', 'LOAD', 'PREPARE', 'EXECUTE', 'INSTALL', 'UNINSTALL', 'KILL', 'FLUSH',
    'OPTIMIZE', 'REPAIR', 'ANALYZE', 'PURGE', 'RESET', 'SHUTDOWN',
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

/** Oracle commits what is open before and after any change to the schema or to permissions. */
const ORACLE_COMMITS = new Set([
    'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'COMMENT', 'ANALYZE', 'AUDIT', 'NOAUDIT',
    'PURGE', 'FLASHBACK', 'ASSOCIATE', 'DISASSOCIATE',
]);

/** Changes SQL Server refuses inside a transaction, by verb and the word after it. */
const MSSQL_ALONE = new Set([
    'CREATE DATABASE', 'ALTER DATABASE', 'DROP DATABASE', 'CREATE FULLTEXT', 'ALTER FULLTEXT', 'DROP FULLTEXT', 'BACKUP DATABASE',
    'BACKUP LOG', 'RESTORE DATABASE', 'RESTORE LOG',
]);

/**
 * Why statements cannot run as all or nothing on this engine, or null when
 * they can. A single statement always can.
 */
export function notAtomic(sqls: string[], dialect: SqlDialect): { statement: number; message: string } | null {
    if (dialect === 'mysql') return mysqlNotAtomic(sqls);
    if (sqls.length < 2 || (dialect !== 'oracle' && dialect !== 'mssql')) return null;
    for (const [statement, sql] of sqls.entries()) {
        const [first, second] = tokenize(sql, dialect);
        if (first?.kind !== 'word') continue;
        if (dialect === 'mssql') {
            const verb = `${first.value} ${second?.value ?? ''}`;
            if (MSSQL_ALONE.has(verb) && !(second && tokenize(sql, dialect)[2]?.value === 'SCOPED')) {
                return { statement, message: `SQL Server runs ${verb} only outside a transaction, so these statements cannot run as all or nothing. Nothing ran. Run them one at a time, or with Transaction off.` };
            }
            continue;
        }
        // ALTER SESSION changes a setting, and commits nothing.
        if (ORACLE_COMMITS.has(first.value) && !(first.value === 'ALTER' && second?.value === 'SESSION')) {
            return {
                statement,
                message: `Oracle commits at ${first.value}, so these statements cannot run as all or nothing. Nothing ran. Run them one at a time, or with Transaction off.`,
            };
        }
    }
    return null;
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
    if ((dialect !== 'mysql' && dialect !== 'postgres') || !sql.includes('\\')) return first;
    // A backslash next to a quote means one thing or another by the server's
    // sql_mode in MySQL, and by standard_conforming_strings in Postgres. Both
    // can change under the session. The worst reading counts.
    for (const reading of dialect === 'mysql' ? OTHER_MYSQL_READINGS : OTHER_POSTGRES_READINGS) {
        // Postgres reads the whole string before it runs any of it, and runs
        // none of it when a quote never closes. A Windows path that ends in a
        // backslash does that in this reading, and is no danger.
        if (dialect === 'postgres' && tokenize(sql, reading).some((t) => t.unterminated)) continue;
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
    const backslash = text.includes('\\') ? [...OTHER_POSTGRES_READINGS, ...OTHER_MYSQL_READINGS] : [];
    return [{ dialect: 'postgres' }, { dialect: 'mysql' }, ...backslash];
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

    // Neither ends its statements the way the others do, nor uses the same verbs.
    if (dialect === 'mssql') return classifyTsql(trimmed, tokens);
    if (dialect === 'oracle') return classifyOracle(trimmed, tokens);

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
            if (callsSetConfig(tokens)) return { ...base, kind: 'session', verb, reason: SET_CONFIG_REASON };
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
            // PRAGMA [schema.]name reads it, for a pragma known to only read.
            // A value after `=` or in parentheses sets it, unless the pragma
            // reports on what it names.
            const open = tokens.findIndex((t) => t.kind === 'punct' && t.value === '(' && t.depth === 0);
            const named = open > 0 ? tokens[open - 1] : tokens.length > 1 ? tokens[tokens.length - 1] : undefined;
            const name = named?.kind === 'word' || named?.kind === 'ident' ? named.value.toUpperCase() : '';
            const assigns =
                tokens.some((t) => t.kind === 'punct' && t.value === '=') ||
                (open > 0 && !PRAGMA_ARGUMENT_READS.has(name));
            if (assigns) return { ...base, kind: 'session', verb, reason: 'changes a SQLite engine setting' };
            if (open === -1 && !PRAGMA_BARE_READS.has(name)) {
                const pragma = name ? `PRAGMA ${name.toLowerCase()}` : 'this PRAGMA';
                return { ...base, kind: 'session', verb, reason: `${pragma} is not one LiteDB knows to only read, and can change the database with no value given` };
            }
            return { ...base, kind: 'read', verb, reason: 'reads a SQLite engine setting' };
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
            // ALTER dropping part of a table; they are read as the body's own
            // (withEventBody). Postgres's ALTER EVENT TRIGGER is read like
            // any other ALTER.
            const objectIndex = objectAt(tokens);
            const object = tokens[objectIndex];
            const next = tokens[objectIndex + 1];
            if (object?.kind === 'word' && object.value === 'EVENT' && !(next?.kind === 'word' && next.value === 'TRIGGER')) {
                const event = extractTarget(trimmed, tokens, objectIndex, dialect);
                return withEventBody(
                    {
                        ...base,
                        kind: 'ddl',
                        verb,
                        table: event,
                        reason: `changes ${event ? `the event ${event}` : 'an event'}, which runs ${RUNS_LATER.get('EVENT')}`,
                    },
                    tokens,
                    objectIndex,
                    reading,
                    recursionDepth,
                );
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
                const created: StatementClassification = {
                    ...base,
                    kind: 'ddl',
                    verb,
                    table,
                    reason: `${replaces ? 'creates or replaces' : 'creates'} ${what}, which runs ${when}`,
                };
                return made === 'EVENT' ? withEventBody(created, tokens, objectIndex, reading, recursionDepth) : created;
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

/** Whether `tokens[i]` starts a statement of an event's body that the gate must read. */
function startsEventStatement(tokens: SqlToken[], i: number): boolean {
    const t = tokens[i];
    if (t.kind !== 'word' || t.depth !== 0 || !EVENT_BODY_VERBS.has(t.value)) return false;
    const before = tokens[i - 1];
    const after = tokens[i + 1];
    // NEW.update is a column; REPLACE(...) and TRUNCATE(...) are functions.
    if (before?.kind === 'punct' && before.value === '.') return false;
    if ((t.value === 'REPLACE' || t.value === 'TRUNCATE') && after?.kind === 'punct' && after.value === '(') return false;
    // FOR UPDATE, ON DUPLICATE KEY UPDATE.
    return !(t.value === 'UPDATE' && before?.kind === 'word' && ['FOR', 'KEY'].includes(before.value));
}

/**
 * A MySQL event as the worse of the change to the event and what its body,
 * after DO, does. The body runs on the event's schedule with nobody asked
 * again, and ON SCHEDULE AT CURRENT_TIMESTAMP is seconds from now, so a DROP
 * TABLE in it is gated as the DROP TABLE it is. A trigger's or a routine's
 * body is not read this way: it runs when a later statement fires or calls
 * it, and that statement comes through the gate itself.
 */
function withEventBody(
    own: StatementClassification,
    tokens: SqlToken[],
    objectIndex: number,
    reading: Reading,
    recursionDepth: number,
): StatementClassification {
    const doAt = tokens.findIndex((t, i) => i > objectIndex && t.kind === 'word' && t.depth === 0 && t.value === 'DO');
    if (doAt === -1) return own;
    if (recursionDepth > 4) {
        return { ...own, kind: 'unknown', unbounded: true, reason: 'event body nested too deeply to classify' };
    }
    let worst: StatementClassification | null = null;
    for (let i = doAt + 1; i < tokens.length; i++) {
        if (!startsEventStatement(tokens, i)) continue;
        // Each statement in the body ends at its own semicolon.
        const end = tokens.findIndex((t, j) => j > i && t.depth === 0 && t.kind === 'punct' && t.value === ';');
        const body = own.sql.slice(tokens[i].start, end === -1 ? undefined : tokens[end].start);
        const inner = classifyReading(body, reading, recursionDepth + 1);
        if (
            !worst ||
            KIND_SEVERITY[inner.kind] > KIND_SEVERITY[worst.kind] ||
            (inner.kind === worst.kind && inner.unbounded && !worst.unbounded)
        ) {
            worst = inner;
        }
        if (end === -1) break;
        i = end;
    }
    if (!worst) return own;
    const worse = KIND_SEVERITY[worst.kind] > KIND_SEVERITY[own.kind];
    if (!worse && !worst.unbounded) return own;
    return {
        ...own,
        kind: worse ? worst.kind : own.kind,
        table: worst.table ?? own.table,
        unbounded: worst.unbounded,
        predicate: null,
        reason: `${own.reason}: ${worst.reason}`,
    };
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
        if (callsSetConfig(tokens)) return { ...base, kind: 'session', verb: 'WITH', reason: SET_CONFIG_REASON };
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
    // statements, so the whole script is read again each way. Postgres needs
    // only the statement-by-statement reading above: each statement reaches
    // it on its own, and it reads all of one before running any of it.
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
