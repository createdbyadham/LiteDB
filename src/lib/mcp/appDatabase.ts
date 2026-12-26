// The database an agent's tools run against, inside the app.
//
// The same catalog the npm server uses (mcp/src/catalog.ts), over the app's
// own Rust connections instead of node:sqlite and pg, and with the same
// guarantees: a read runs where the engine refuses to write, and an agent
// never shares a transaction with the editor.
//
// SQLite gets connections of its own, opened read-only for reads and opened
// per tool call, as the npm server does. The editor's connection may be inside
// a BEGIN the user typed, and an agent's statements must not land in it.
// Postgres runs on the app's pool, never on the editor's session, with every
// read in a READ ONLY transaction that is rolled back (src-tauri/src/db). So
// do MySQL, SQL Server and Oracle.

import type { SqlDialect } from '@/lib/schemaTypes';
import { mysqlNotAtomic, notAtomic } from '@/lib/sqlClassifier';
import { MsSqlClient } from '@/lib/db/mssqlClient';
import { OracleClient } from '@/lib/db/oracleClient';
import type { SchemaClient } from '@/lib/db/schemaClient';
import { quoteName } from '@/lib/sqlDialect';
import {
    MySqlCatalog,
    PostgresCatalog,
    ReadOnlyServerError,
    resolveAgainst,
    SqliteCatalog,
    TABLE_CACHE_MS,
    TooManyChangesError,
    type ColumnInfo,
    type Database,
    type ForeignKeyInfo,
    type IndexInfo,
    type QueryResult,
    type WriteAllOptions,
} from '../../../mcp/src/catalog';
import { dbClose, dbOpenSqlite, dbRun, type RunOptions, type RunResponse, type StatementResult } from '@/lib/db/native';

/** Rows one statement may bring back. Past it, the result says it was cut. */
const ROW_CAP = 10_000;

const READ: RunOptions = { readOnly: true, fullBlobs: true, maxRows: ROW_CAP };
const WRITE: RunOptions = { fullBlobs: true, maxRows: ROW_CAP };

function failed(response: RunResponse, limit?: number): void {
    const error = response.errors[0];
    if (!error) return;
    // Rust rolled the run back for changing more rows than it was allowed.
    if (error.code === 'TooManyChanges' && limit !== undefined) {
        throw new TooManyChangesError(limit, error.message);
    }
    throw new Error(error.message);
}

function shape(result: StatementResult | undefined): QueryResult {
    if (!result) return { columns: [], rows: [], rowsAffected: 0 };
    return {
        columns: result.columns,
        rows: result.rows,
        // As the npm server reports it: a statement that returns rows changed
        // none, whatever the engine counted.
        rowsAffected: result.returnsRows ? 0 : result.rowsAffected,
        ...(result.truncated ? { truncated: true } : {}),
    };
}

/** One result per statement sent: the last a string produced, when it held several. */
function perStatement(response: RunResponse, count: number, limit?: number): QueryResult[] {
    failed(response, limit);
    return Array.from({ length: count }, (_, i) => {
        const produced = response.results.filter((r) => r.statement === i);
        return shape(produced[produced.length - 1]);
    });
}

let opened = 0;

export class AppSqliteDatabase extends SqliteCatalog {
    private reader: Promise<string> | null = null;
    private writer: Promise<string> | null = null;

    constructor(
        private readonly path: string,
        private readonly writable: boolean,
    ) {
        super();
    }

    private open(readOnly: boolean): Promise<string> {
        opened += 1;
        const id = `mcp-${readOnly ? 'read' : 'write'}-${opened}:${this.path}`;
        return dbOpenSqlite(id, this.path, false, readOnly).then(() => id);
    }

    private writing(): Promise<string> {
        if (!this.writable) throw new ReadOnlyServerError('handoff');
        // A write may have been a CREATE or DROP.
        this.tables = null;
        this.writer ??= this.open(false);
        return this.writer;
    }

    async read(sql: string): Promise<QueryResult> {
        this.reader ??= this.open(true);
        return perStatement(await dbRun(await this.reader, [sql], READ), 1)[0];
    }

    async write(sql: string): Promise<QueryResult> {
        return perStatement(await dbRun(await this.writing(), [sql], WRITE), 1)[0];
    }

    async writeAll(sqls: string[], options: WriteAllOptions = {}): Promise<QueryResult[]> {
        const id = await this.writing();
        const run = { ...WRITE, transaction: true, maxChanges: options.maxChanges };
        return perStatement(await dbRun(id, sqls, run), sqls.length, options.maxChanges);
    }

    async flushWrites(): Promise<void> {
        // The app's own connection sees them through SQLite's locking, and the
        // grid reloads when the file's data_version moves.
    }

    /** No tool call is using the file: hand the connections back. */
    async release(): Promise<void> {
        const handles = [this.reader, this.writer];
        this.reader = null;
        this.writer = null;
        for (const handle of handles) {
            if (!handle) continue;
            await handle.then(dbClose).catch(() => undefined);
        }
    }

    async close(): Promise<void> {
        await this.release();
    }
}

/**
 * A CSV, Excel or JSON file the app read into memory. There is no file for a
 * connection of the agent's own, so reads run on the app's connection, each
 * one refused a write by Rust (`readOnly`) on a connection that is already
 * `query_only`. Writes never get that far.
 */
const FILE_READ_ONLY_MESSAGE =
    'LiteDB has a CSV, Excel or JSON file open as a read-only copy, so nothing can change it. ' +
    'To change the data, ask the user to choose Save as SQLite database… in LiteDB. It writes the copy to a new SQLite file and opens that, editable.';

export class AppFileDatabase extends SqliteCatalog {
    constructor(
        /** The app's own connection; closing it is the app's to do. */
        private readonly id: string,
    ) {
        super();
    }

    async read(sql: string): Promise<QueryResult> {
        return perStatement(await dbRun(this.id, [sql], READ), 1)[0];
    }

    async write(): Promise<QueryResult> {
        throw new Error(FILE_READ_ONLY_MESSAGE);
    }

    async writeAll(): Promise<QueryResult[]> {
        throw new Error(FILE_READ_ONLY_MESSAGE);
    }

    async flushWrites(): Promise<void> {}

    async release(): Promise<void> {}

    async close(): Promise<void> {}
}

export class AppPostgresDatabase extends PostgresCatalog {
    constructor(
        /** The app's own connection; the agent uses its pool. */
        private readonly id: string,
        private readonly writable: boolean,
    ) {
        super();
    }

    private check(): void {
        if (!this.writable) throw new ReadOnlyServerError('handoff');
        this.tables = null;
    }

    async read(sql: string): Promise<QueryResult> {
        return perStatement(await dbRun(this.id, [sql], READ), 1)[0];
    }

    async write(sql: string): Promise<QueryResult> {
        this.check();
        return perStatement(await dbRun(this.id, [sql], WRITE), 1)[0];
    }

    async writeAll(sqls: string[], options: WriteAllOptions = {}): Promise<QueryResult[]> {
        this.check();
        const run = { ...WRITE, transaction: true, maxChanges: options.maxChanges };
        return perStatement(await dbRun(this.id, sqls, run), sqls.length, options.maxChanges);
    }

    async flushWrites(): Promise<void> {}

    async release(): Promise<void> {}

    /** The connection is the app's; closing it is the app's to do. */
    async close(): Promise<void> {}
}

/**
 * MySQL or MariaDB, on the app's pool like Postgres. Reads run with `readOnly`,
 * which Rust turns into transaction_read_only plus a READ ONLY transaction
 * that is rolled back, so neither a row change nor DDL gets through.
 */
export class AppMySqlDatabase extends MySqlCatalog {
    constructor(
        private readonly id: string,
        private readonly writable: boolean,
    ) {
        super();
    }

    private check(): void {
        if (!this.writable) throw new ReadOnlyServerError('handoff');
        this.tables = null;
    }

    async read(sql: string): Promise<QueryResult> {
        return perStatement(await dbRun(this.id, [sql], READ), 1)[0];
    }

    async write(sql: string): Promise<QueryResult> {
        this.check();
        return perStatement(await dbRun(this.id, [sql], WRITE), 1)[0];
    }

    async writeAll(sqls: string[], options: WriteAllOptions = {}): Promise<QueryResult[]> {
        this.check();
        const refused = mysqlNotAtomic(sqls);
        if (refused) throw new Error(refused.message);
        const run = { ...WRITE, transaction: true, maxChanges: options.maxChanges };
        return perStatement(await dbRun(this.id, sqls, run), sqls.length, options.maxChanges);
    }

    async flushWrites(): Promise<void> {}

    async release(): Promise<void> {}

    async close(): Promise<void> {}
}

/**
 * SQL Server or Oracle, on the app's pool. The catalog is the app's own client
 * for the engine, so an agent sees a table under the name the sidebar has.
 */
export class AppSchemaDatabase implements Database {
    readonly dialect: SqlDialect;
    defaultSchema: string | null = null;
    private tables: { names: string[]; at: number } | null = null;

    constructor(
        private readonly client: SchemaClient,
        private readonly writable: boolean,
    ) {
        this.dialect = client.dialect;
    }

    private check(): void {
        if (!this.writable) throw new ReadOnlyServerError('handoff');
        this.tables = null;
    }

    async read(sql: string): Promise<QueryResult> {
        return perStatement(await this.client.run([sql], READ), 1)[0];
    }

    async write(sql: string): Promise<QueryResult> {
        this.check();
        return perStatement(await this.client.run([sql], WRITE), 1)[0];
    }

    async writeAll(sqls: string[], options: WriteAllOptions = {}): Promise<QueryResult[]> {
        this.check();
        const refused = notAtomic(sqls, this.dialect);
        if (refused) throw new Error(refused.message);
        const run = { ...WRITE, transaction: true, maxChanges: options.maxChanges };
        return perStatement(await this.client.run(sqls, run), sqls.length, options.maxChanges);
    }

    async tableNames(): Promise<string[]> {
        const now = Date.now();
        if (this.tables && now - this.tables.at < TABLE_CACHE_MS) return this.tables.names;
        if (this.defaultSchema === null) {
            await this.client.init();
            this.defaultSchema = this.client.defaultSchema;
        }
        const names = (await this.client.refreshTables()).filter((t) => t.type !== 'view').map((t) => t.name);
        this.tables = { names, at: now };
        return names;
    }

    async resolveTable(name: string): Promise<string> {
        return resolveAgainst(name, await this.tableNames());
    }

    async columns(table: string): Promise<ColumnInfo[]> {
        const columns = await this.client.getColumns(await this.resolveTable(table));
        return columns.map((c) => ({
            name: c.name,
            type: c.type,
            isPrimaryKey: c.pk > 0,
            isNotNull: c.notnull === 1,
            defaultValue: c.defaultValue ?? null,
        }));
    }

    async foreignKeys(table: string): Promise<ForeignKeyInfo[]> {
        const keys = await this.client.getForeignKeys(await this.resolveTable(table));
        return keys.map((k) => ({ column: k.from, referencesTable: k.table, referencesColumn: k.to }));
    }

    async indexes(table: string): Promise<IndexInfo[]> {
        const indexes = await this.client.getIndexes(await this.resolveTable(table));
        return indexes.map(({ name, unique, columns }) => ({ name, unique, columns }));
    }

    async hasPgVector(): Promise<boolean> {
        return false;
    }

    quote(identifier: string): string {
        return quoteName(identifier, this.dialect);
    }

    tableSql(table: string): string {
        return this.client.qualified(table);
    }

    async flushWrites(): Promise<void> {}

    async release(): Promise<void> {}

    async close(): Promise<void> {}
}

/** The database behind an open connection, for statements a model wrote. `path`: the SQLite file. */
export function databaseForModel(conn: { id: string; dialect: SqlDialect; path?: string | null; dataFile?: boolean }, writable: boolean): Database {
    if (conn.dataFile) return new AppFileDatabase(conn.id);
    if (conn.dialect === 'mysql') return new AppMySqlDatabase(conn.id, writable);
    if (conn.dialect === 'postgres') return new AppPostgresDatabase(conn.id, writable);
    if (conn.dialect === 'mssql') return new AppSchemaDatabase(new MsSqlClient(conn.id, conn.id), writable);
    if (conn.dialect === 'oracle') return new AppSchemaDatabase(new OracleClient(conn.id, conn.id), writable);
    if (!conn.path) throw new Error('This SQLite database has no file to open.');
    return new AppSqliteDatabase(conn.path, writable);
}
