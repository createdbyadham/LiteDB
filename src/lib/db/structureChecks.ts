// The structure editor against real engines. Each check loads a table the
// way the app does (DbClient.structureOf), changes the draft, runs the plan
// through DbClient.applyStructure, and looks at the result. Then it undoes the
// change with the capture the app saves it with, and checks that the tables,
// their indexes, keys and rows are back as they were.
//
// SQLite always runs (node:sqlite). MySQL and MariaDB need EVAL_MYSQL_URL,
// Postgres EVAL_POSTGRES_URL.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifyStatement } from '../sqlClassifier';
import { planChangeFrom, undoSteps, type UndoRecord } from '../undoWrite';
import { prepareUndoFor, runPictured } from '../../../mcp/src/undoCapture';
import { loadConfig } from '../../../mcp/src/config';
import { openDatabase, type Database } from '../../../mcp/src/db';
import type { RunOptions, RunResponse, StatementResult } from './native';
import type { DbClient } from './client';
import { asTheAppReads } from './mysqlAppRows';
import {
    draftOf,
    newColumn,
    newForeignKey,
    newIndex,
    newTableDraft,
    planStructure,
    StructureError,
    type TableDraft,
} from './structure';

type Check = (name: string, condition: boolean, detail?: string) => void;
export type Exec = (sql: string) => Promise<{ columns: string[]; rows: unknown[][]; affected: number }>;

/** A client's `run`, one statement at a time through `exec`, as the Rust side answers. */
export async function runEach(statements: string[], options: RunOptions, exec: Exec): Promise<RunResponse> {
    const results: StatementResult[] = [];
    if (options.transaction) await exec('BEGIN');
    try {
        for (let i = 0; i < statements.length; i++) {
            const r = await exec(statements[i]);
            results.push({ statement: i, columns: r.columns, columnTypes: [], rows: r.rows, returnsRows: r.columns.length > 0, rowsAffected: r.affected, truncated: false, elapsedMs: 0 });
        }
        if (options.transaction) await exec('COMMIT');
        return { results, errors: [], rolledBack: false, inTransaction: false, elapsedMs: 0 };
    } catch (error) {
        if (options.transaction) await exec('ROLLBACK').catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        return { results, errors: [{ statement: results.length, message, code: null, cancelled: false, position: null }], rolledBack: !!options.transaction, inTransaction: false, elapsedMs: 0 };
    }
}

interface Engine {
    label: string;
    dialect: 'sqlite' | 'postgres' | 'mysql';
    client: DbClient;
    /** The MCP server's connection, which the capture reads through and Undo writes with. */
    db: Database;
    exec: Exec;
    close(): Promise<void>;
}

const FIXTURE = (dialect: Engine['dialect']) => [
    'DROP TABLE IF EXISTS sx_lines',
    'DROP TABLE IF EXISTS sx_orders_old',
    'DROP TABLE IF EXISTS sx_orders',
    'DROP TABLE IF EXISTS sx_customers',
    `CREATE TABLE sx_customers (id INTEGER PRIMARY KEY, name VARCHAR(50) NOT NULL, country VARCHAR(2) DEFAULT 'FR')`,
    `CREATE TABLE sx_orders (id INTEGER PRIMARY KEY, customer_id INTEGER, status VARCHAR(20) DEFAULT 'pending', total DECIMAL(8,2), note TEXT${dialect === 'mysql' ? " COMMENT 'kept'" : ''})`,
    'CREATE INDEX sx_orders_status ON sx_orders (status)',
    "INSERT INTO sx_customers VALUES (1, 'Ada', 'GB'), (2, 'Grace', 'US')",
    "INSERT INTO sx_orders VALUES (1, 1, 'shipped', 10.50, 'a'), (2, 1, 'pending', 5.00, NULL), (3, 2, 'shipped', 7.25, 'c')",
    ...(dialect === 'sqlite' ? ['CREATE TRIGGER sx_orders_seen AFTER INSERT ON sx_orders BEGIN SELECT 1; END', 'CREATE VIEW sx_totals AS SELECT id, total FROM sx_orders'] : []),
];

/** Every fixture table: its structure as the editor reads it, and its rows. */
async function picture(e: Engine): Promise<string> {
    const tables = (await e.client.refreshTables()).filter((t) => t.name.startsWith('sx_') && t.type !== 'view').map((t) => t.name).sort();
    const out: unknown[] = [];
    for (const table of tables) {
        const { shape } = await e.client.structureOf(table);
        shape.indexes.sort((a, b) => a.name.localeCompare(b.name));
        shape.foreignKeys.sort((a, b) => a.columns.join().localeCompare(b.columns.join()));
        // Postgres cannot put a column back where it was: Undo adds a dropped one at the end.
        if (e.dialect === 'postgres') shape.columns.sort((a, b) => a.name.localeCompare(b.name));
        const result = await e.client.query(`SELECT * FROM ${e.client.qualified(table)} ORDER BY 1`);
        const rows = result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]] as const).sort(([a], [b]) => a.localeCompare(b))));
        out.push([table, shape, rows]);
    }
    return JSON.stringify(out);
}

/**
 * What the app's Undo does, on the connection that made the change, as in the
 * app: SQLite resolves a RENAME COLUMN against the schema its connection last
 * read, so another connection could see a column that is no longer there.
 */
async function undoRecord(e: Engine, record: UndoRecord): Promise<void> {
    const plan = await planChangeFrom(record, async (sql) => e.exec(sql));
    const { steps, cleanup } = undoSteps(record, plan);
    for (const step of steps) {
        const response = await runEach(step.statements, { transaction: step.transaction }, e.exec);
        if (response.errors.length) throw new Error(response.errors[0].message);
    }
    if (cleanup) await e.exec(cleanup);
}

/**
 * Change `table` with `edit`, check it with `expect`, undo it, and check it
 * is back. Returns the plan's statements, for checks on the SQL itself.
 */
async function roundTrip(
    check: Check,
    e: Engine,
    label: string,
    table: string | null,
    edit: (draft: TableDraft) => TableDraft | void,
    expect: (after: string) => boolean | Promise<boolean> = () => true,
): Promise<string[]> {
    await e.client.refreshTables();
    const loaded = table === null ? null : await e.client.structureOf(table);
    const context = loaded?.context ?? (await e.client.structureContext(null));
    let draft = loaded ? draftOf(loaded.shape) : newTableDraft(e.dialect);
    draft = edit(draft) ?? draft;
    let statements: string[] = [];
    try {
        const plan = planStructure(context, loaded?.shape ?? null, draft);
        statements = plan.statements;
        const before = await picture(e);
        let record: UndoRecord | null = null;
        const keep = async (r: UndoRecord) => {
            record = r;
            return 'undo/test.json';
        };
        const { undo, reason } = await prepareUndoFor(e.db, statements.map((s) => classifyStatement(s, e.dialect)), 'structure-test', keep, { around: true });
        if (undo?.around) await runPictured(e.db, undo.around, statements);
        else {
            await e.client.applyStructure(statements);
            await undo?.save();
        }
        const after = await picture(e);
        check(`${e.label} ${label}: changes the table`, after !== before && (await expect(after)), statements.join(';\n'));
        if (!record) {
            check(`${e.label} ${label}: can be undone`, false, reason ?? undo?.reason?.() ?? 'no record');
            return statements;
        }
        await undoRecord(e, record);
        const back = await picture(e);
        check(`${e.label} ${label}: Undo puts it back`, back === before, back === before ? '' : `${before}\n${back}`);
    } catch (error) {
        check(`${e.label} ${label}: ran`, false, `${error instanceof Error ? (process.env.STRUCTURE_STACK ? error.stack : error.message) : String(error)}\n${statements.join(';\n')}`);
    }
    return statements;
}

const column = (draft: TableDraft, name: string) => {
    const found = draft.columns.find((c) => c.name === name);
    if (!found) throw new Error(`no column ${name}`);
    return found;
};

async function exercise(check: Check, e: Engine): Promise<void> {
    process.stdout.write(`\nstructure editor, ${e.label}\n`);
    for (const sql of FIXTURE(e.dialect)) await e.exec(sql);
    const has = (after: string, text: string) => after.includes(text);

    await roundTrip(check, e, 'add a column with a default', 'sx_orders', (d) => {
        d.columns.push({ ...newColumn(e.dialect, 'channel'), type: 'VARCHAR(10)', defaultValue: "'web'" });
    }, (after) => has(after, '"channel"') && has(after, '"web"'));

    await roundTrip(check, e, 'rename a column', 'sx_orders', (d) => {
        column(d, 'note').name = 'remark';
    }, (after) => has(after, '"remark"') && !has(after, '"note"'));

    const dropped = await roundTrip(check, e, 'drop an indexed column', 'sx_orders', (d) => {
        column(d, 'status').dropped = true;
    }, (after) => !has(after, '"status"') && !has(after, 'sx_orders_status'));
    check(`${e.label} the index on a dropped column is named in the plan`, e.dialect !== 'sqlite' || dropped.some((s) => /DROP INDEX "sx_orders_status"/.test(s)), dropped.join(';\n'));

    await roundTrip(check, e, 'change a type, NOT NULL and a default', 'sx_orders', (d) => {
        const status = column(d, 'status');
        status.type = e.dialect === 'sqlite' ? 'TEXT' : 'VARCHAR(40)';
        status.nullable = false;
        status.defaultValue = "'new'";
    }, (after) => has(after, "'new'") && has(after, '"shipped"'));

    await roundTrip(check, e, 'add and drop indexes', 'sx_orders', (d) => {
        d.indexes.find((i) => i.name === 'sx_orders_status')!.dropped = true;
        d.indexes.push(newIndex('sx_orders', ['customer_id', 'total']));
    }, (after) => has(after, 'sx_orders_customer_id_total_idx') && !has(after, 'sx_orders_status'));

    await roundTrip(check, e, 'add a foreign key', 'sx_orders', (d) => {
        d.foreignKeys.push({ ...newForeignKey(), name: e.dialect === 'sqlite' ? '' : 'sx_orders_customer', columns: ['customer_id'], refTable: 'sx_customers', refColumns: ['id'], onDelete: 'CASCADE' });
    }, (after) => has(after, '"refTable":"sx_customers"') && has(after, '"CASCADE"'));

    // A key to drop: made outside the editor, then dropped through it.
    await e.exec(
        e.dialect === 'sqlite'
            ? 'CREATE TABLE sx_lines (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES sx_orders (id) ON DELETE CASCADE, qty INT NOT NULL DEFAULT 1)'
            : 'CREATE TABLE sx_lines (id INTEGER PRIMARY KEY, order_id INTEGER, qty INT NOT NULL DEFAULT 1, CONSTRAINT sx_lines_order FOREIGN KEY (order_id) REFERENCES sx_orders (id) ON DELETE CASCADE)',
    );
    await e.exec('INSERT INTO sx_lines VALUES (1, 1, 2), (2, 3, 1)');
    await roundTrip(check, e, 'drop a foreign key', 'sx_lines', (d) => {
        d.foreignKeys[0].dropped = true;
    }, (after) => !has(after, '"refTable":"sx_orders"'));

    await roundTrip(check, e, 'rename the table', 'sx_orders', (d) => {
        d.name = 'sx_orders_old';
    }, (after) => has(after, 'sx_orders_old'));

    const created = await roundTrip(check, e, 'create a table with a key, an index and a foreign key', null, (d) => {
        d.name = 'sx_notes';
        d.columns.push({ ...newColumn(e.dialect, 'order_id'), type: 'INTEGER' }, { ...newColumn(e.dialect, 'body'), type: e.dialect === 'mysql' ? 'VARCHAR(200)' : 'TEXT', nullable: false, defaultValue: "''" });
        d.indexes.push(newIndex('sx_notes', ['order_id']));
        d.foreignKeys.push({ ...newForeignKey(), columns: ['order_id'], refTable: 'sx_orders', refColumns: ['id'] });
    }, (after) => has(after, '"sx_notes"'));
    if (e.dialect !== 'sqlite') {
        await e.exec('INSERT INTO sx_notes (order_id, body) VALUES (1, \'x\')').then(
            () => check(`${e.label} a created key counts up by itself`, false, 'sx_notes should be gone after Undo'),
            () => check(`${e.label} a created table is gone after Undo`, true),
        );
    }
    check(`${e.label} a new table is one statement where DDL commits by itself`, e.dialect !== 'mysql' || created.length === 1, created.join(';\n'));

    if (e.dialect === 'sqlite') {
        // SQLite refuses to drop a column a view uses, and the index dropped before it comes back.
        await e.exec('CREATE VIEW sx_by_status AS SELECT status FROM sx_orders');
        await e.client.refreshTables();
        const loaded = await e.client.structureOf('sx_orders');
        const d = draftOf(loaded.shape);
        column(d, 'status').dropped = true;
        const before = await picture(e);
        const refused = await e.client.applyStructure(planStructure(loaded.context, loaded.shape, d).statements).then(() => '', (error: Error) => error.message);
        check('SQLite a column a view uses is not dropped, and nothing else changes', /view sx_by_status/.test(refused) && (await picture(e)) === before, refused);
        await e.exec('DROP VIEW sx_by_status');
    }

    // What cannot be saved says why, before anything runs.
    await e.client.refreshTables();
    const { shape, context } = await e.client.structureOf('sx_orders');
    const refuse = (label: string, edit: (d: TableDraft) => void, pattern: RegExp) => {
        const d = draftOf(shape);
        edit(d);
        let message = '';
        try {
            planStructure(context, shape, d);
        } catch (error) {
            message = error instanceof StructureError ? error.message : `not a StructureError: ${String(error)}`;
        }
        check(`${e.label} refused: ${label}`, pattern.test(message), message);
    };
    refuse('two columns with one name', (d) => (column(d, 'note').name = 'Status'), e.dialect === 'postgres' ? /^$/ : /Two columns are named/);
    refuse('a primary key change', (d) => (column(d, 'total').primaryKey = true), /primary key/);
    refuse('a new index on no column', (d) => d.indexes.push(newIndex('sx_orders')), /Choose the columns/);
    if (e.dialect === 'sqlite') refuse('a rename with a rebuild', (d) => Object.assign(column(d, 'note'), { name: 'remark', type: 'VARCHAR(9)' }), /Save the rename on its own first/);
}

export async function structureChecks(check: Check): Promise<void> {
    // --- SQLite -------------------------------------------------------------
    const dir = mkdtempSync(join(tmpdir(), 'litedb-structure-'));
    const path = join(dir, 'shop.db');
    const handle = new DatabaseSync(path);
    const sqliteExec: Exec = async (sql) => {
        const statement = handle.prepare(sql);
        const columns = statement.columns().map((c) => c.name);
        if (columns.length > 0) {
            const rows = statement.all().map((row) => Object.values(row as Record<string, unknown>));
            return { columns, rows, affected: 0 };
        }
        const result = statement.run();
        return { columns: [], rows: [], affected: Number(result.changes) };
    };
    const { SqliteClient } = await import('./sqliteClient');
    class LiveSqlite extends SqliteClient {
        run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
            return runEach(statements, options, sqliteExec);
        }
    }
    const sqliteDb = await openDatabase(loadConfig({ LITEDB_SQLITE_PATH: path, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: join(dir, 'audit.jsonl') }));
    try {
        await exercise(check, { label: 'SQLite', dialect: 'sqlite', client: new LiveSqlite('sqlite-live', 'sqlite-live', path), db: sqliteDb, exec: sqliteExec, close: async () => undefined });
    } finally {
        await sqliteDb.close();
        handle.close();
        rmSync(dir, { recursive: true, force: true });
    }

    // --- MySQL or MariaDB ---------------------------------------------------
    const mysqlUrl = process.env.EVAL_MYSQL_URL;
    if (!mysqlUrl) process.stdout.write('\nstructure editor, MySQL\n  skip set EVAL_MYSQL_URL to run these against a server\n');
    else {
        const mysql = await import('mysql2/promise');
        const conn = await mysql.createConnection({ uri: mysqlUrl, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, jsonStrings: true });
        const exec: Exec = async (sql) => {
            const [rows, fields] = await conn.query({ sql, rowsAsArray: true });
            const isRows = Array.isArray(rows);
            return { columns: isRows ? (fields ?? []).map((f) => f.name) : [], rows: isRows ? asTheAppReads(rows as unknown[][], fields ?? []) : [], affected: isRows ? 0 : Number((rows as { affectedRows?: number }).affectedRows ?? 0) };
        };
        const { MySqlClient } = await import('./mysqlClient');
        class LiveMySql extends MySqlClient {
            run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
                return runEach(statements, options, exec);
            }
        }
        const client = new LiveMySql('mysql-live', 'mysql-live');
        await client.init();
        const db = await openDatabase(loadConfig({ LITEDB_DATABASE_URL: mysqlUrl, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: join(tmpdir(), 'litedb-structure-mysql.jsonl') }));
        try {
            await exercise(check, { label: client.mariadb ? 'MariaDB' : 'MySQL', dialect: 'mysql', client, db, exec, close: async () => undefined });
            const kept = String((await exec("SELECT COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sx_orders' AND COLUMN_NAME = 'note'")).rows[0]?.[0] ?? '');
            check(`${client.mariadb ? 'MariaDB' : 'MySQL'} a column's comment outlives the editor's changes`, kept === 'kept', kept);
        } finally {
            for (const t of ['sx_notes', 'sx_lines', 'sx_orders_old', 'sx_orders', 'sx_customers']) await exec(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
            await db.close();
            await conn.end();
        }
    }

    // --- Postgres -----------------------------------------------------------
    const pgUrl = process.env.EVAL_POSTGRES_URL;
    if (!pgUrl) process.stdout.write('\nstructure editor, Postgres\n  skip set EVAL_POSTGRES_URL to run these against a server\n');
    else {
        const pg = await import('pg');
        const conn = new pg.default.Client({ connectionString: pgUrl });
        await conn.connect();
        // One query at a time, as the app's own connection runs them.
        let queue: Promise<unknown> = Promise.resolve();
        const exec: Exec = async (sql) => {
            const turn = queue.then(() => conn.query({ text: sql, rowMode: 'array' }));
            queue = turn.catch(() => undefined);
            const result = await turn;
            const fields = result.fields ?? [];
            return { columns: fields.map((f) => f.name), rows: (result.rows ?? []) as unknown[][], affected: Number(result.rowCount ?? 0) };
        };
        const { PgClient } = await import('./pgClient');
        class LivePg extends PgClient {
            run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
                return runEach(statements, options, exec);
            }
        }
        const client = new LivePg('pg-live', 'pg-live');
        await client.init();
        const db = await openDatabase(loadConfig({ LITEDB_DATABASE_URL: pgUrl, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: join(tmpdir(), 'litedb-structure-pg.jsonl') }));
        try {
            await exercise(check, { label: 'Postgres', dialect: 'postgres', client, db, exec, close: async () => undefined });
        } finally {
            for (const t of ['sx_notes', 'sx_lines', 'sx_orders_old', 'sx_orders', 'sx_customers']) await exec(`DROP TABLE IF EXISTS ${t} CASCADE`).catch(() => undefined);
            await db.close();
            await conn.end();
        }
    }
}
