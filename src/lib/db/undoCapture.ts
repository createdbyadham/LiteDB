// Undo for everything you do yourself: statements in the editor (typed, or
// written by Text to SQL), edits, inserts and deletes in the grid, imports and
// new tables. Agents' writes are saved by the MCP host (src/lib/mcp/host.ts)
// with the same capture, mcp/src/undoCapture.ts, and the same files.
//
// A capture reads through the connection the write is about to run on, so it
// sees what the write will see: inside a transaction the editor has open, the
// rows as that transaction has them.

import { PostgresCatalog, SqliteCatalog, type QueryResult } from '../../../mcp/src/catalog';
import { prepareUndoFor, withReturning, type CaptureOptions } from '../../../mcp/src/undoCapture';
import { classifyStatement, type StatementClassification } from '@/lib/sqlClassifier';
import { serializeUndo, UNDO_FOLDER, UNDO_MAX_ROWS, type UndoRecord } from '@/lib/undoWrite';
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
}

function failed(response: Awaited<ReturnType<typeof dbRun>>): QueryResult {
    const error = response.errors[0];
    if (error) throw new Error(error.message);
    const result = response.results[response.results.length - 1];
    return result ? { columns: result.columns, rows: result.rows, rowsAffected: 0 } : { columns: [], rows: [], rowsAffected: 0 };
}

function reader(id: string, route: CaptureRoute, dialect: OpenConnection['dialect']) {
    const options: RunOptions = { fullBlobs: true, session: route.session, maxRows: UNDO_MAX_ROWS + 1 };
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

function sourceFor(conn: OpenConnection, route: CaptureRoute) {
    const run = reader(conn.client.id, route, conn.dialect);
    return conn.dialect === 'postgres' ? new CapturePostgres(run) : new CaptureSqlite(run);
}

/** What the audit entry for one statement says about undo. */
export interface UndoNote {
    /** `undo/<id>.json`, when it can be undone. */
    link: string | null;
    /** Why it cannot, when it cannot. */
    reason: string | null;
}

export interface PreparedWrite {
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

    constructor(
        private readonly conn: OpenConnection,
        private readonly route: CaptureRoute = {},
    ) {}

    /** A script opened or closed a transaction on the session since this was made. */
    setInTransaction(inTransaction: boolean): void {
        this.route.inTransaction = inTransaction;
    }

    /**
     * Capture what `sql` is about to change. Run `sql` from the result, then
     * call `saved` with its result, or `dropped` if it did not stick.
     * `auditSql` is the text the audit entry will hold, when that differs.
     */
    async prepare(sql: string, options: CaptureOptions & { auditSql?: string; statement?: StatementClassification } = {}): Promise<PreparedWrite> {
        const key = options.auditSql ?? sql;
        const statement = options.statement ?? classifyStatement(sql);
        const fallback: PreparedWrite = {
            sql,
            rewritten: false,
            saved: async () => undefined,
            dropped: () => undefined,
        };
        if (!inTauri()) return fallback;
        const { undo, reason } = await prepareUndoFor(sourceFor(this.conn, this.route), statement, this.conn.id, saveUndoRecord, options).catch(() => ({
            undo: null,
            reason: 'LiteDB could not read what it changes beforehand.',
        }));
        if (!undo) {
            if (reason) this.notes.set(key, { link: null, reason });
            return fallback;
        }
        const run = undo.sql ?? sql;
        return {
            sql: run,
            rewritten: run !== sql,
            saved: async (result) => {
                const link = await undo.save(result ? { columns: result.columns, rows: result.rows } : undefined).catch(() => null);
                if (link) this.notes.set(key, { link, reason: null });
            },
            dropped: () => {
                this.notes.delete(key);
            },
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
            const note = this.notes.get(statement.sql);
            if (note) out.set(statement, note);
        }
        return out;
    }
}

export { withReturning };
