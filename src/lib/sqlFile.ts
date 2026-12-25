// Run SQL file (components/RunSqlFileDialog.tsx): what a .sql file will do,
// worked out before any of it runs. Pure, so the self-test can hold it to the
// dumps people actually have: pg_dump, mysqldump, sqlite3 .dump and seed
// scripts written by hand.

import type { SqlDialect } from './schemaTypes';
import { notAtomic, type StatementClassification, type StatementKind } from './sqlClassifier';

/** Larger files are for the database's own command-line tool, which streams them. */
export const SQL_FILE_MAX_BYTES = 50 * 1024 * 1024;
/**
 * The most a file may hold to open in an editor tab. Tabs are kept in
 * localStorage, which the whole app shares, so a dump stays out of it.
 */
export const SQL_FILE_EDITOR_MAX_CHARS = 200_000;

/** Statements about a transaction, and which of them open and close one. */
const COMMON = {
    any: /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE|ABORT)\b/i,
    opens: /^\s*(BEGIN|START\s+TRANSACTION)\b/i,
    closes: /^\s*(COMMIT|END)\b/i,
};
const CONTROL: Record<SqlDialect, typeof COMMON> = {
    sqlite: COMMON,
    postgres: COMMON,
    mysql: COMMON,
    // BEGIN alone starts a block in these two.
    mssql: {
        any: /^\s*(BEGIN\s+(DISTRIBUTED\s+)?TRAN(SACTION)?|COMMIT|ROLLBACK|SAVE\s+TRAN(SACTION)?)\b/i,
        opens: /^\s*BEGIN\s+TRAN(SACTION)?\b/i,
        closes: /^\s*COMMIT\b/i,
    },
    oracle: { any: /^\s*(SET\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT)\b/i, opens: /^\s*SET\s+TRANSACTION\b/i, closes: /^\s*COMMIT\b/i },
};
// What MySQL commits at on its own, as IMPLICIT_COMMIT in src-tauri/src/db/mysql.rs
// has it, executable comments included: the engine refuses such a script as
// one transaction, since its ROLLBACK could not undo what came before.
const MYSQL_COMMITS = /^\s*(?:\/\*M?!|(?:CREATE|ALTER|DROP|TRUNCATE|RENAME|LOCK|UNLOCK|GRANT|REVOKE|ANALYZE|OPTIMIZE|REPAIR)\b)/i;

export interface SqlFilePlan {
    /** What will run, in order: the file's statements, less a BEGIN and COMMIT around them all. */
    statements: StatementClassification[];
    /** Where each statement starts in the file, or -1 if it was not found. */
    offsets: number[];
    /** LiteDB runs it all in one transaction, rolled back on the first error. */
    transaction: boolean;
    /**
     * Why it runs as written instead: the file opens and closes transactions
     * of its own partway through, or it holds statements the engine commits
     * at, or refuses inside a transaction.
     */
    asWritten: 'transactions' | 'commits' | null;
    /** The file's own BEGIN and COMMIT around everything, or COMMIT after it, which LiteDB's transaction replaces. */
    unwrapped: boolean;
}

/**
 * How to run a file the gate has classified, `statements` in its order.
 *
 * A file that is one transaction (BEGIN first, COMMIT last, with only
 * settings around them, as psql, sqlite3 .dump and hand-written seeds have
 * it) loses those two and runs in LiteDB's own, which rolls back on the first
 * error and can be stopped. A file with transaction statements anywhere else
 * is run as written: wrapping it would turn its COMMIT into an early end of
 * LiteDB's transaction, or an error, depending on the engine. So is a MySQL
 * file with a CREATE, ALTER or DROP in it, which MySQL commits at, as are
 * mysqldump's files with their executable comments, and an Oracle file with
 * any of them. Oracle opens a transaction by itself, so a file for it that is
 * one transaction has only the COMMIT at its end.
 */
export function planSqlFile(text: string, statements: StatementClassification[], dialect: SqlDialect): SqlFilePlan {
    const about = CONTROL[dialect];
    const control = statements.flatMap((s, i) => (about.any.test(s.sql) ? [i] : []));
    const onlyCloses = dialect === 'oracle' && control.length === 1;
    const [open, close] = onlyCloses ? [-1, control[0]] : control;
    const unwrapped =
        (onlyCloses || (control.length === 2 && about.opens.test(statements[open].sql))) &&
        about.closes.test(statements[close].sql) &&
        statements.slice(0, Math.max(0, open)).every((s) => s.kind === 'session') &&
        statements.slice(close + 1).every((s) => s.kind === 'session');

    const offsets: number[] = [];
    let from = 0;
    for (const statement of statements) {
        const at = text.indexOf(statement.sql, from);
        offsets.push(at);
        if (at >= 0) from = at + statement.sql.length;
    }

    const keep = (_: unknown, i: number) => !unwrapped || (i !== open && i !== close);
    const run = statements.filter(keep);
    const asWritten =
        control.length > 0 && !unwrapped
            ? 'transactions'
            : dialect === 'mysql'
              ? run.some((s) => MYSQL_COMMITS.test(s.sql)) ? 'commits' : null
              : notAtomic(run.map((s) => s.sql), dialect) ? 'commits' : null;
    // Run as written, a file keeps its BEGIN and COMMIT.
    if (asWritten) return { statements, offsets, transaction: false, asWritten, unwrapped: false };
    return { statements: run, offsets: offsets.filter(keep), transaction: true, asWritten, unwrapped };
}

/** The 1-based line of a character offset. */
export function lineAt(text: string, offset: number): number {
    let line = 1;
    for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
    return line;
}

const SEVERITY: Record<StatementKind, number> = { read: 0, session: 1, ddl: 2, write: 3, unknown: 4, destructive: 5 };

export interface SqlFileGroup {
    /** "Creates 40 tables", "Adds rows to 12 tables in 98 statements". */
    label: string;
    /** The most dangerous kind among its statements, for the badge. */
    kind: StatementKind;
    count: number;
    /** The tables it touches, in the order the file first names them. */
    tables: string[];
}

// The object after CREATE, ALTER or DROP: TABLE, INDEX, VIEW, SEQUENCE...
const OBJECT =
    /^\s*(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL|TEMP|TEMPORARY|UNLOGGED|UNIQUE|MATERIALIZED|VIRTUAL|FULLTEXT|SPATIAL|DEFINER\s*=\s*\S+|ALGORITHM\s*=\s*\w+|SQL\s+SECURITY\s+\w+)\s+)*(\w+)/i;

function plural(word: string, n: number): string {
    if (n === 1) return word;
    if (/(x|s|ch|sh)$/.test(word)) return `${word}es`;
    return `${word}s`;
}

function bare(table: string): string {
    return table.replace(/[`"[\]]/g, '');
}

function phrase(verb: string, object: string, count: number, tables: number): string {
    const where = (n: number, preposition: string) => `${preposition} ${n} ${plural('table', n)}${count > n ? ` in ${count} statements` : ''}`;
    switch (verb) {
        case 'CREATE':
            return `Creates ${count} ${plural(object, count)}`;
        case 'ALTER':
            return `Changes ${tables || count} ${plural(object, tables || count)}${tables && count > tables ? ` in ${count} statements` : ''}`;
        case 'DROP':
            return `Drops ${count} ${plural(object, count)}`;
        case 'INSERT':
        case 'REPLACE':
            return tables ? `Adds rows ${where(tables, 'to')}` : `${count} ${plural('INSERT', count)}`;
        case 'UPDATE':
            return tables ? `Updates rows ${where(tables, 'in')}` : `${count} ${plural('UPDATE', count)}`;
        case 'DELETE':
            return tables ? `Deletes rows ${where(tables, 'from')}` : `${count} ${plural('DELETE', count)}`;
        case 'TRUNCATE':
            return `Empties ${tables || count} ${plural('table', tables || count)}`;
        default:
            return `${count} ${verb || 'other'} ${plural('statement', count)}`;
    }
}

/** What a file does, a line per kind of statement, in the order the file gets to them. */
export function describeSqlFile(statements: StatementClassification[]): SqlFileGroup[] {
    const groups = new Map<string, { verb: string; object: string; kind: StatementKind; count: number; tables: string[] }>();
    for (const statement of statements) {
        const verb = statement.verb.toUpperCase();
        const object = ['CREATE', 'ALTER', 'DROP'].includes(verb) ? (OBJECT.exec(statement.sql)?.[1] ?? '').toLowerCase() : '';
        const key = `${verb} ${object}`;
        const group = groups.get(key) ?? { verb, object: object || 'object', kind: statement.kind, count: 0, tables: [] };
        group.count++;
        if (SEVERITY[statement.kind] > SEVERITY[group.kind]) group.kind = statement.kind;
        const table = statement.table ? bare(statement.table) : '';
        if (table && !group.tables.includes(table)) group.tables.push(table);
        groups.set(key, group);
    }
    return [...groups.values()].map((g) => ({
        label: phrase(g.verb, g.object, g.count, g.tables.length),
        kind: g.kind,
        count: g.count,
        tables: g.tables,
    }));
}

/** "2.2 MB", "840 KB". */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} bytes`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
