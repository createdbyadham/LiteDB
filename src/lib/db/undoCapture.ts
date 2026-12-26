// Undo for everything you do yourself: statements in the editor (typed, or
// written by Text to SQL), edits, inserts and deletes in the grid, imports and
// new tables. Agents' writes are saved by the MCP host (src/lib/mcp/host.ts)
// with the same capture, mcp/src/undoCapture.ts, and the same files.
//
// A capture reads through the connection the write is about to run on, so it
// sees what the write will see: inside a transaction the editor has open, the
// rows as that transaction has them.

import { MySqlCatalog, PostgresCatalog, SqliteCatalog, type QueryResult } from '../../../mcp/src/catalog';
import { prepareUndoFor, withReturning, type CaptureOptions, type UndoSource } from '../../../mcp/src/undoCapture';
import { CannotUndo, stillHolds, type Kept } from '../../../mcp/src/undoModel';
import { classifyStatement, type StatementClassification } from '@/lib/sqlClassifier';
import { tokenize } from '@/lib/sqlTokenizer';
import { serializeUndo, UNDO_FOLDER, UNDO_TOGETHER, type UndoNote, type UndoRecord } from '@/lib/undoWrite';
import { UNDO_DONE } from '@/lib/undoEvents';
import type { OpenConnection } from './connections';
import { dbRun, inTauri, type RunOptions, type StatementResult } from './native';
import { readTogether } from './together';

/** Made once a session, not before every file. */
let undoFolder: Promise<void> | undefined;

/** Undo files beside the audit log, where the Audit panel's Undo looks. */
export async function saveUndoRecord(record: UndoRecord): Promise<string> {
    const fs = await import('@tauri-apps/plugin-fs');
    const base = { baseDir: fs.BaseDirectory.AppLocalData };
    const folder = `audit/${UNDO_FOLDER}`;
    const write = () => fs.writeTextFile(`${folder}/${record.id}.json`, serializeUndo(record), base);
    try {
        await (undoFolder ??= fs.mkdir(folder, { ...base, recursive: true }));
        await write();
    } catch {
        // Deleted since: make it again, and let a second failure through.
        await (undoFolder = fs.mkdir(folder, { ...base, recursive: true }));
        await write();
    }
    return `${UNDO_FOLDER}/${record.id}.json`;
}

export interface CaptureRoute {
    /** Postgres: read on the editor's session, where its open transaction is. */
    session?: boolean;
    /**
     * A transaction is open on that session. A Postgres error inside one
     * aborts it, so each read runs inside a savepoint it can roll back to.
     */
    inTransaction?: boolean;
    /** Before anyone has approved it: the engine refuses anything but a read. */
    readOnly?: boolean;
}

/**
 * Rows a read may bring back. The rows of a table are asked for with a limit
 * of their own, so this is for the lists of columns and keys, which have a row
 * for each one in the database.
 */
const MOST_ROWS = 500_000;

/** A list that was cut off looks like one of a database without the rest. */
function whole(result: StatementResult | null | undefined): QueryResult {
    if (result?.truncated) throw new CannotUndo(`This database has more than ${MOST_ROWS.toLocaleString('en-US')} columns, keys or other parts, more than LiteDB reads to work out what a write changes.`);
    return { columns: result?.columns ?? [], rows: result?.rows ?? [], rowsAffected: 0 };
}

/** What each of a call's reads answered, from its statement `first` on. */
function answers(response: Awaited<ReturnType<typeof dbRun>>, reads: number, first = 0): QueryResult[] {
    const error = response.errors[0];
    if (error) throw new Error(error.message);
    return Array.from({ length: reads }, (_, i) => whole(response.results.filter((r) => r.statement === first + i).pop()));
}

function reader(id: string, route: CaptureRoute, dialect: OpenConnection['dialect']) {
    const options: RunOptions = { fullBlobs: true, session: route.session, readOnly: route.readOnly, maxRows: MOST_ROWS };
    const guarded = dialect === 'postgres' && route.session && route.inTransaction;
    return async (sqls: string[]): Promise<QueryResult[]> => {
        if (!guarded) return answers(await dbRun(id, sqls, options), sqls.length);
        const response = await dbRun(id, ['SAVEPOINT litedb_undo', ...sqls, 'RELEASE SAVEPOINT litedb_undo'], options);
        if (response.errors.length > 0) await dbRun(id, ['ROLLBACK TO SAVEPOINT litedb_undo', 'RELEASE SAVEPOINT litedb_undo'], options);
        return answers(response, sqls.length, 1);
    };
}

const READ_ONLY = 'Undo capture only reads.';

class CaptureSqlite extends SqliteCatalog {
    constructor(private readonly run: (sql: string) => Promise<QueryResult>) {
        super();
    }
    read(sql: string): Promise<QueryResult> {
        return this.run(sql);
    }
    async write(): Promise<QueryResult> {
        throw new Error(READ_ONLY);
    }
    async flushWrites(): Promise<void> {}
    async release(): Promise<void> {}
    async close(): Promise<void> {}
}

class CapturePostgres extends PostgresCatalog {
    constructor(private readonly run: (sql: string) => Promise<QueryResult>) {
        super();
    }
    read(sql: string): Promise<QueryResult> {
        return this.run(sql);
    }
    async write(): Promise<QueryResult> {
        throw new Error(READ_ONLY);
    }
    async flushWrites(): Promise<void> {}
    async release(): Promise<void> {}
    async close(): Promise<void> {}
}

class CaptureMySql extends MySqlCatalog {
    constructor(private readonly run: (sql: string) => Promise<QueryResult>) {
        super();
    }
    read(sql: string): Promise<QueryResult> {
        return this.run(sql);
    }
    async write(): Promise<QueryResult> {
        throw new Error(READ_ONLY);
    }
    async flushWrites(): Promise<void> {}
    async release(): Promise<void> {}
    async close(): Promise<void> {}
}

/** Changes rows and nothing about the schema, so what is known of the catalog still holds after it. */
const rowsOnly = (s: StatementClassification) => s.kind !== 'ddl' && ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(s.verb);

/** What may stand before a bracket in a read without any code of the database's own running. */
const PLAIN = new Set(
    'SELECT FROM WHERE AND OR NOT IN EXISTS ANY ALL SOME AS ON BY USING VALUES WITH UNION INTERSECT EXCEPT JOIN LATERAL OVER FILTER THEN ELSE WHEN CASE HAVING LIMIT OFFSET DISTINCT LIKE ILIKE BETWEEN MATERIALIZED COUNT SUM MIN MAX AVG COALESCE NULLIF LOWER UPPER LENGTH ROUND CAST EXTRACT NOW VARCHAR CHAR NUMERIC DECIMAL'.split(' '),
);
/** Whether it may run code: a procedure, or in Postgres a function in a SELECT, which can change the schema too. */
const runsCode = (s: StatementClassification) =>
    s.kind === 'unknown' ||
    (s.kind === 'read' &&
        s.dialect === 'postgres' &&
        tokenize(s.sql, s.dialect).some((t, i, all) => all[i + 1]?.value === '(' && (t.kind === 'ident' || (t.kind === 'word' && !PLAIN.has(t.value)))));

/** The catalog as each connection last read it, where asking whether it still holds is far quicker than reading it. */
const lately = new WeakMap<object, NonNullable<Kept['last']>>();
function nothingKept(conn: OpenConnection): Kept {
    if (conn.dialect !== 'mssql' && conn.dialect !== 'oracle') return { large: new Set() };
    const last = lately.get(conn.client) ?? {};
    lately.set(conn.client, last);
    return { large: new Set(), last };
}

function sourceFor(conn: OpenConnection, route: CaptureRoute): UndoSource {
    const readAll = reader(conn.client.id, route, conn.dialect);
    const run = async (sql: string) => (await readAll([sql]))[0];
    // Their catalogs are read in mcp/src/undoCatalogs.ts, and columns only where rows are named one by one, which they never are.
    if (conn.dialect === 'mssql' || conn.dialect === 'oracle') return { dialect: conn.dialect, read: run, columns: async () => [] };
    if (conn.dialect === 'mysql') return Object.assign(new CaptureMySql(run), { readAll });
    return conn.dialect === 'postgres' ? Object.assign(new CapturePostgres(run), { readAll }) : new CaptureSqlite(run);
}

export type { UndoNote };

/** Why `statements` could not be undone, before they run. Null when they can be. */
export async function undoRefusal(conn: OpenConnection, statements: StatementClassification[]): Promise<string | null> {
    if (!inTauri()) return null;
    const source = sourceFor(conn, { readOnly: true });
    const write = async () => '';
    const ask = (statement: StatementClassification) =>
        prepareUndoFor(source, statement, conn.id, write, { around: true, returning: true }).catch(() => ({ undo: null, reason: null }));
    // Nothing runs while this asks: the catalog is the same for every statement, and they can all be asked about at once.
    source.kept = nothingKept(conn);
    // One statement alone has nothing to wait for, and is quicker asked directly. SQL Server gained nothing from it.
    const atOnce = conn.dialect !== 'mssql' && statements.length > 1;
    if (atOnce) {
        const read = readTogether(conn.client.id, conn.dialect, { fullBlobs: true, maxRows: MOST_ROWS });
        source.read = async (sql) => whole(await read(sql));
        if (source.readAll) source.readAll = (sqls) => Promise.all(sqls.map((sql) => source.read(sql)));
    }
    const asked = atOnce ? await Promise.all(statements.map(ask)) : null;
    for (const [i, statement] of statements.entries()) {
        const { undo, reason } = asked ? asked[i] : await ask(statement);
        // Later statements may be about what an earlier one is still to make.
        if (!undo && reason && statement === statements[0]) return reason;
        if (undo?.partial) return undo.partial;
    }
    return null;
}

/**
 * Why statements that run as one (the structure editor's) could not be
 * undone together, before they run. Null when they can be.
 */
export async function unitUndoRefusal(conn: OpenConnection, statements: StatementClassification[]): Promise<string | null> {
    if (!inTauri() || statements.length === 0) return null;
    const write = async () => '';
    const { undo, reason } = await prepareUndoFor(sourceFor(conn, { readOnly: true }), statements, conn.id, write, { around: true }).catch(() => ({
        undo: null,
        reason: null,
    }));
    return undo ? (undo.partial ?? null) : reason;
}

/** Records of changes inside a transaction the user has open, per connection. */
const uncommitted = new Map<string, string[]>();

/** That transaction ended. Rolled back, what was saved in it is not there to undo. */
async function transactionEnded(connectionId: string, rolledBack: boolean): Promise<void> {
    const links = uncommitted.get(connectionId) ?? [];
    uncommitted.delete(connectionId);
    if (!rolledBack || !links.length || !inTauri()) return;
    const fs = await import('@tauri-apps/plugin-fs');
    const base = { baseDir: fs.BaseDirectory.AppLocalData };
    for (const link of links) {
        const path = `audit/${link}`;
        const record = JSON.parse(await fs.readTextFile(path, base)) as UndoRecord;
        await fs.writeTextFile(path, serializeUndo({ ...record, rolledBackAt: new Date().toISOString() }), base);
        window.dispatchEvent(new CustomEvent(UNDO_DONE, { detail: link }));
    }
}

export interface PreparedWrite {
    /**
     * Reads to run right before and right after the write, in its own
     * transaction, with the isolation `dialect` needs when that is only for this.
     * Their rows go to `saved` through `pictures`.
     */
    around?: { queries: string[]; kept?: string[]; dialect: OpenConnection['dialect']; pictures(before: unknown[][][], after: unknown[][][]): Promise<void> };
    /** The SQL to run: the statement, or the statement with RETURNING added. */
    sql: string;
    /** Whether `sql` is not the statement as written (the result rows are LiteDB's, not the user's). */
    rewritten: boolean;
    /** Once it has run: save the record, given its result. */
    saved(result?: StatementResult | { columns: string[]; rows: unknown[][] }): Promise<void>;
    /** It failed or was rolled back: nothing to save. */
    dropped(): void;
}

/**
 * Captures for the statements of one action, and what to tell the audit log
 * about each. One per run in the editor, per edit in the grid, per import.
 */
export class UndoCollector {
    private readonly notes = new Map<string, UndoNote>();
    /** By statement as well: two with the same text in one script have a note each. */
    private readonly byStatement = new Map<StatementClassification, UndoNote | null>();

    constructor(
        private readonly conn: OpenConnection,
        private readonly route: CaptureRoute = {},
    ) {
        this.kept = nothingKept(conn);
    }

    /** The catalog as the last statement left it. */
    private kept: Kept;

    /** On a server: the statements whose pictures were built from the catalog kept for the script. Null while it is asked for again each time. */
    private built: StatementClassification[] | null = null;

    /** Whether the script itself may have changed the schema since `keepCatalog`. */
    altered = false;

    /** The open transaction is the user's own, so it may still be rolled back. */
    private open = false;

    /**
     * On a server: read the catalog once for the statements that follow. Someone
     * else can add a trigger or a cascade to a table the script has yet to
     * write, so this is only for a transaction that can be taken back when
     * `catalogHeld` says so.
     */
    keepCatalog(on: boolean): void {
        this.kept = nothingKept(this.conn);
        this.built = on ? [] : null;
        this.altered = false;
    }

    /** Whether the catalog still says what it did when the pictures were built from it. */
    async catalogHeld(): Promise<boolean> {
        const { kept, built } = this;
        if (!built?.length || !kept.model) return true;
        try {
            // MySQL shows a transaction the catalog as it was when that began. Any other connection sees it as it is.
            return await stillHolds(sourceFor(this.conn, this.conn.dialect === 'mysql' ? { readOnly: true } : this.route), await kept.model, built);
        } catch {
            return false;
        }
    }

    /**
     * Before a statement of such a script: whether what is kept can be, or, as
     * this one may change the schema, whether it held until now.
     */
    async mayGoOn(statement: StatementClassification, writes: boolean): Promise<boolean> {
        const code = runsCode(statement);
        if (!this.built || (!code && (!writes || rowsOnly(statement)) && statement.kind !== 'session')) return true;
        if (!(await this.catalogHeld())) return false;
        this.kept = nothingKept(this.conn);
        this.altered = true;
        // What code did beside the database is not taken back by a ROLLBACK, so from here on the script is not to be run again.
        this.built = code ? null : [];
        return true;
    }

    /** A script opened or closed a transaction on the session since this was made. */
    setInTransaction(inTransaction: boolean, byUser = inTransaction): void {
        this.route.inTransaction = inTransaction;
        this.open = byUser;
    }

    /** The transaction the user had open has ended. */
    transactionEnded(rolledBack: boolean): Promise<void> {
        return transactionEnded(this.conn.id, rolledBack);
    }

    /**
     * Capture what `sql` is about to change. Run `sql` from the result, then
     * call `saved` with its result, or `dropped` if it did not stick.
     * `auditSql` is the text the audit entry will hold, when that differs.
     */
    async prepare(sql: string | string[], options: CaptureOptions & { auditSql?: string; statement?: StatementClassification } = {}): Promise<PreparedWrite> {
        // Statements that run as one: one record, linked from the last of them.
        const all = Array.isArray(sql) ? sql : [sql];
        for (const other of all.slice(0, -1)) this.notes.delete(other);
        const last = all[all.length - 1];
        return this.prepareOne(last, all, options);
    }

    private async prepareOne(sql: string, all: string[], options: CaptureOptions & { auditSql?: string; statement?: StatementClassification }): Promise<PreparedWrite> {
        const key = options.auditSql ?? sql;
        const statement = options.statement ?? classifyStatement(sql, this.conn.dialect);
        const fallback: PreparedWrite = {
            sql,
            rewritten: false,
            saved: async () => undefined,
            dropped: () => undefined,
        };
        if (!inTauri()) return fallback;
        const note = (value: UndoNote | null) => {
            if (value) this.notes.set(key, value);
            else this.notes.delete(key);
            for (const other of all) {
                if (other !== sql && value) this.notes.set(other, value.link ? { link: null, reason: UNDO_TOGETHER } : value);
            }
            if (value?.link && this.route.inTransaction && this.open) uncommitted.set(this.conn.id, [...(uncommitted.get(this.conn.id) ?? []), value.link]);
            this.byStatement.set(statement, value);
        };
        this.byStatement.set(statement, null);
        const source = sourceFor(this.conn, this.route);
        // In SQLite a transaction is enough: outside one, another program may change the schema between two statements.
        const same = this.built !== null || (this.conn.dialect === 'sqlite' && this.route.inTransaction);
        source.kept = same ? this.kept : nothingKept(this.conn);
        this.built?.push(statement);
        if (all.length > 1 || !rowsOnly(statement)) {
            this.kept = nothingKept(this.conn);
            if (this.built) this.built = [];
        }
        const { undo, reason } = await prepareUndoFor(
            source,
            all.length > 1 ? all.map((s) => classifyStatement(s, this.conn.dialect)) : statement,
            this.conn.id,
            saveUndoRecord,
            { ...options, open: this.route.inTransaction && this.open },
        ).catch(() => ({
            undo: null,
            reason: 'LiteDB could not read what it changes beforehand.',
        }));
        if (!undo) {
            if (reason) note({ link: null, reason });
            return fallback;
        }
        const run = undo.sql ?? sql;
        const settle = (link: string | null) => {
            const why = undo.reason?.();
            if (link) note({ link, reason: null });
            else if (why) note({ link: null, reason: why });
        };
        return {
            around: undo.around && {
                queries: undo.around.queries,
                kept: undo.around.kept,
                dialect: this.conn.dialect,
                pictures: async (before, after) => settle((await undo.around?.taken(before, after).catch(() => null)) ?? null),
            },
            sql: run,
            rewritten: run !== sql,
            saved: async (result) => {
                const link = await undo.save(result ? { columns: result.columns, rows: result.rows } : undefined).catch(() => null);
                settle(link);
            },
            dropped: () => note(null),
        };
    }

    /** Note that `auditSql` cannot be undone, and why. */
    refuse(auditSql: string, reason: string): void {
        this.notes.set(auditSql, { link: null, reason });
    }

    /** The audit entry will hold `to` rather than `from` (an import's summary, with the final count). */
    rekey(from: string, to: string): void {
        const note = this.notes.get(from);
        if (!note || from === to) return;
        this.notes.delete(from);
        this.notes.set(to, note);
    }

    /** What to record for a statement, by the SQL its audit entry holds. */
    noteFor(sql: string): UndoNote | null {
        return this.notes.get(sql) ?? null;
    }

    /** Every statement's note, for the audit log, keyed by its classification. */
    notesFor(statements: StatementClassification[]): Map<StatementClassification, UndoNote> {
        const out = new Map<StatementClassification, UndoNote>();
        for (const statement of statements) {
            const note = this.byStatement.has(statement) ? this.byStatement.get(statement) : this.notes.get(statement.sql);
            if (note) out.set(statement, note);
        }
        return out;
    }
}

export { withReturning };
