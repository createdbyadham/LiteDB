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
import { classifyStatement, type StatementClassification } from '@/lib/sqlClassifier';
import { serializeUndo, UNDO_FOLDER, UNDO_MAX_ROWS, UNDO_TOGETHER, type UndoNote, type UndoRecord } from '@/lib/undoWrite';
import { UNDO_DONE } from '@/lib/undoEvents';
import type { OpenConnection } from './connections';
import { dbRun, inTauri, type RunOptions, type StatementResult } from './native';

/** Undo files beside the audit log, where the Audit panel's Undo looks. */
export async function saveUndoRecord(record: UndoRecord): Promise<string> {
    const fs = await import('@tauri-apps/plugin-fs');
    const base = { baseDir: fs.BaseDirectory.AppLocalData };
    const folder = `audit/${UNDO_FOLDER}`;
    await fs.mkdir(folder, { ...base, recursive: true });
    await fs.writeTextFile(`${folder}/${record.id}.json`, serializeUndo(record), base);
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

function failed(response: Awaited<ReturnType<typeof dbRun>>): QueryResult {
    const error = response.errors[0];
    if (error) throw new Error(error.message);
    const result = response.results[response.results.length - 1];
    return result ? { columns: result.columns, rows: result.rows, rowsAffected: 0 } : { columns: [], rows: [], rowsAffected: 0 };
}

function reader(id: string, route: CaptureRoute, dialect: OpenConnection['dialect']) {
    const options: RunOptions = { fullBlobs: true, session: route.session, readOnly: route.readOnly, maxRows: UNDO_MAX_ROWS * 2 };
    const guarded = dialect === 'postgres' && route.session && route.inTransaction;
    return async (sql: string): Promise<QueryResult> => {
        if (!guarded) return failed(await dbRun(id, [sql], options));
        await dbRun(id, ['SAVEPOINT litedb_undo'], options);
        const response = await dbRun(id, [sql], options);
        if (response.errors.length > 0) {
            await dbRun(id, ['ROLLBACK TO SAVEPOINT litedb_undo', 'RELEASE SAVEPOINT litedb_undo'], options);
            return failed(response);
        }
        await dbRun(id, ['RELEASE SAVEPOINT litedb_undo'], options);
        return failed(response);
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

function sourceFor(conn: OpenConnection, route: CaptureRoute): UndoSource {
    const run = reader(conn.client.id, route, conn.dialect);
    // Their catalogs are read in mcp/src/undoCatalogs.ts, and columns only where rows are named one by one, which they never are.
    if (conn.dialect === 'mssql' || conn.dialect === 'oracle') return { dialect: conn.dialect, read: run, columns: async () => [] };
    if (conn.dialect === 'mysql') return new CaptureMySql(run);
    return conn.dialect === 'postgres' ? new CapturePostgres(run) : new CaptureSqlite(run);
}

export type { UndoNote };

/** Why `statements` could not be undone, before they run. Null when they can be. */
export async function undoRefusal(conn: OpenConnection, statements: StatementClassification[]): Promise<string | null> {
    if (!inTauri()) return null;
    const source = sourceFor(conn, { readOnly: true });
    const write = async () => '';
    for (const statement of statements) {
        const { undo, reason } = await prepareUndoFor(source, statement, conn.id, write, { around: true, returning: true }).catch(() => ({ undo: null, reason: null }));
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
    around?: { queries: string[]; dialect: OpenConnection['dialect']; pictures(before: unknown[][][], after: unknown[][][]): Promise<void> };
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
    ) {}

    /** The open transaction is the user's own, so it may still be rolled back. */
    private open = false;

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
        const { undo, reason } = await prepareUndoFor(
            sourceFor(this.conn, this.route),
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
