// The databases open in this window, and which one is on screen.
//
// Several can be open at once, each with its own client. Switching between
// them does not reconnect. The active one is the one the safety layer, the
// status bar, Text to SQL and the MCP handoff all follow.

import { useSyncExternalStore } from 'react';
import { mssqlConnectionId, mysqlConnectionId, oracleConnectionId, postgresConnectionId, sqliteConnectionId } from '@/lib/connectionId';
import { clearActiveConnection, setActiveConnection, setDefaultPolicy, setReadOnlyLock } from '@/lib/queryGate';
import { serverHandoff, type HandoffServer } from '@/lib/mcpHandoff';
import { aiService } from '@/lib/aiService';
import { setLookupReader } from '@/lib/privacy';
import type { SqlDialect } from '@/lib/schemaTypes';
import type { TableInfo } from '@/lib/types';
import { aiSchemaOf } from './aiSchema';
import type { DbClient } from './client';
import { SqliteClient } from './sqliteClient';
import { PgClient, type VectorColumnInfo } from './pgClient';
import { MySqlClient } from './mysqlClient';
import { MsSqlClient } from './mssqlClient';
import { OracleClient } from './oracleClient';
import type { ServerEngine } from './serverUrls';
import {
    dbCancel, dbClose, dbDataVersion, dbOpenFile, dbOpenMsSql, dbOpenMySql, dbOpenOracle, dbOpenPostgres, dbOpenSqlite, inTauri,
    type MsSqlConnectConfig, type OpenInfo, type OracleConnectConfig,
} from './native';
import { isDataFile, saveCopyAs, type NewFileSystem } from './dataFiles';
import { fileName, findSqliteConnection, saveConnection, touchConnection, type SavedConnection } from './savedConnections';

export interface OpenConnection {
    /** Runtime id in Rust. Also the key the safety policy is stored under. */
    id: string;
    profileId: string | null;
    name: string;
    color: string | null;
    production: boolean;
    dialect: SqlDialect;
    client: DbClient;
    info: OpenInfo;
    /** For the audit log and the status bar: `sqlite:file.db`, `postgres:host/db`. */
    label: string;
    /** The path, or user@host:port/db. */
    detail: string;
    tables: TableInfo[];
    /** Servers: the schema shown in the sidebar (MySQL: the database), or 'all'. */
    schemaFilter: string;
    hasPgVector: boolean;
    vectorColumns: VectorColumnInfo[];
    /** Postgres and MySQL: where an agent connects, through the tunnel if there is one. */
    handoff: HandoffServer | null;
    /** The editor left a transaction open on this connection. */
    inTransaction: boolean;
    /**
     * A CSV, Excel or JSON file read into an in-memory copy: always
     * read-only, and nothing outside the app can change it.
     */
    dataFile: boolean;
    /**
     * The table to open on: a data file's first in the file's own order
     * (sheet, CSV, JSON key), or the one the caller asked for.
     */
    firstTable: string | null;
}

export interface ConnectMeta {
    profileId: string | null;
    name: string;
    color: string | null;
    production: boolean;
}

interface State {
    connections: OpenConnection[];
    activeId: string | null;
}

let state: State = { connections: [], activeId: null };
const listeners = new Set<() => void>();

function emit(next: State): void {
    state = next;
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Called after any connection opens, closes or changes. */
export const onConnectionsChange = subscribe;

export function getConnectionsState(): State {
    return state;
}

export function useConnections(): State {
    return useSyncExternalStore(subscribe, getConnectionsState);
}

export function activeOpenConnection(): OpenConnection | null {
    return state.connections.find((c) => c.id === state.activeId) ?? null;
}

export function useActiveConnection(): OpenConnection | null {
    const current = useConnections();
    return current.connections.find((c) => c.id === current.activeId) ?? null;
}

export function getOpenConnection(id: string): OpenConnection | undefined {
    return state.connections.find((c) => c.id === id);
}

function patch(id: string, changes: Partial<OpenConnection>): void {
    emit({
        ...state,
        connections: state.connections.map((c) => (c.id === id ? { ...c, ...changes } : c)),
    });
}

/** The tables the sidebar, the schema view and Text to SQL show. */
export function visibleTables(conn: OpenConnection): TableInfo[] {
    if (conn.dialect === 'sqlite' || conn.schemaFilter === 'all') return conn.tables;
    return conn.tables.filter((t) => t.schema === conn.schemaFilter);
}

/** Schemas that have at least one table, default schema first. */
export function schemasWithTables(conn: OpenConnection): string[] {
    const seen: string[] = [];
    for (const t of conn.tables) if (t.schema && !seen.includes(t.schema)) seen.push(t.schema);
    return seen;
}

async function pushSchemaToAi(conn: OpenConnection): Promise<void> {
    try {
        const schema = await aiSchemaOf(conn.client, visibleTables(conn));
        if (state.activeId !== conn.id) return;
        await aiService.setSchemaWithSamples(schema, async (sql) => {
            try {
                return (await conn.client.query(sql)).rows;
            } catch {
                return null;
            }
        });
    } catch {
        // Best effort: Text to SQL still works from table names alone.
    }
}

/** The question's words, compared with the private columns of the open database before an AI request leaves (privacy/lookup.ts). */
setLookupReader(async (sql, maxRows, signal) => {
    const conn = state.connections.find((c) => c.id === state.activeId);
    if (!conn) throw new Error('No database is open.');
    signal.throwIfAborted();
    const queryId = `mask-${crypto.randomUUID()}`;
    const stop = () => void dbCancel(queryId).catch(() => undefined);
    signal.addEventListener('abort', stop, { once: true });
    try {
        const response = await conn.client.run([sql], { readOnly: true, maxRows, stopAtLimit: true, queryId });
        if (response.errors.length) throw new Error(response.errors[0].message);
        return response.results[response.results.length - 1]?.rows ?? [];
    } finally {
        signal.removeEventListener('abort', stop);
    }
});

// --- external changes --------------------------------------------------------

let watchTimer: ReturnType<typeof setInterval> | null = null;

/**
 * SQLite's data_version moves when another connection writes the file, an
 * agent through MCP, or the user's own program. The grid listens for this to
 * reload without being asked. Our own writes do not move it.
 */
function restartWatch(): void {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = null;
    const conn = activeOpenConnection();
    // A file's in-memory copy has no other writer to watch for.
    if (!conn || conn.dialect !== 'sqlite' || conn.dataFile || !inTauri()) return;
    let last: number | null = null;
    watchTimer = setInterval(() => {
        void dbDataVersion(conn.id)
            .then((version) => {
                if (version === null) return;
                if (last !== null && version !== last) {
                    window.dispatchEvent(new CustomEvent('dbExternalChange', { detail: { id: conn.id } }));
                }
                last = version;
            })
            .catch(() => undefined);
    }, 1500);
}

function applyActive(): void {
    const conn = activeOpenConnection();
    restartWatch();
    if (!conn) {
        clearActiveConnection();
        aiService.clearSchema();
        return;
    }
    setActiveConnection({
        id: conn.id,
        label: conn.label,
        dialect: conn.dialect,
        // A file's copy is in memory: there is no database file to hand an
        // agent, which reads it through this connection instead.
        sqlitePath: conn.dialect === 'sqlite' ? (conn.dataFile ? null : conn.detail) : undefined,
        dataFile: conn.dataFile,
        postgres: conn.dialect === 'postgres' ? (conn.handoff ?? undefined) : undefined,
        mysql: conn.dialect === 'mysql' ? (conn.handoff ?? undefined) : undefined,
        production: conn.production,
    });
    void pushSchemaToAi(conn);
}

export function activateConnection(id: string): void {
    if (!state.connections.some((c) => c.id === id) || state.activeId === id) return;
    emit({ ...state, activeId: id });
    applyActive();
}

function add(conn: OpenConnection): void {
    // Read-only by default when tagged production, or when the file or role
    // refuses writes anyway, so the status bar says what will happen.
    setDefaultPolicy(conn.id, conn.production || conn.info.readOnly ? 'read-only' : null);
    setReadOnlyLock(conn.id, conn.dataFile);
    emit({ connections: [...state.connections, conn], activeId: conn.id });
    applyActive();
}

/**
 * Open a file: a SQLite database in place, or a CSV, Excel or JSON file as a
 * read-only copy (src/lib/db/dataFiles.ts), chosen by its extension.
 * `firstTable` is a table to open on, if the database has it.
 */
export async function openSqliteFile(
    path: string,
    options: { create?: boolean; profile?: SavedConnection; firstTable?: string } = {},
): Promise<OpenConnection> {
    const id = sqliteConnectionId(path);
    const existing = getOpenConnection(id);
    if (existing) {
        activateConnection(id);
        return existing;
    }
    // Reopened later, a database named data.csv would be read as a CSV.
    if (options.create && isDataFile(path)) {
        throw new Error(`${fileName(path)} is the name of a CSV, Excel or JSON file. Give the new database a name ending in .db.`);
    }
    const dataFile = isDataFile(path);
    const info = dataFile ? await dbOpenFile(id, path) : await dbOpenSqlite(id, path, options.create ?? false);
    const client = new SqliteClient(id, id, path);
    let firstTable: string | null = null;
    try {
        await client.refreshTables();
        if (dataFile) {
            // The sidebar sorts by name; the file's first sheet is the one to show.
            const first = await client.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid LIMIT 1");
            firstTable = first.rows[0]?.[0] == null ? null : String(first.rows[0][0]);
        } else if (options.firstTable && client.tables.some((t) => t.name === options.firstTable)) {
            firstTable = options.firstTable;
        }
    } catch (error) {
        await dbClose(id).catch(() => undefined);
        throw error;
    }
    const profile =
        options.profile ??
        findSqliteConnection(path) ??
        (await saveConnection({ name: fileName(path), color: null, production: false, kind: 'sqlite', path }));
    touchConnection(profile.id);

    const conn: OpenConnection = {
        id,
        profileId: profile.id,
        name: profile.name,
        color: profile.color,
        production: profile.production,
        dialect: 'sqlite',
        client,
        info,
        label: `${dataFile ? 'file' : 'sqlite'}:${fileName(path)}`,
        detail: path,
        tables: client.tables,
        schemaFilter: 'all',
        hasPgVector: false,
        vectorColumns: [],
        handoff: null,
        inTransaction: false,
        dataFile,
        firstTable,
    };
    add(conn);
    return conn;
}

/**
 * Save as SQLite database: a file's read-only copy written to a new SQLite
 * database at `target`, for openSqliteFile to open next, editable and in the
 * saved connections. The copy stays open, and the file it was read from is
 * never written (dataFiles.ts, saveCopyAs).
 */
export async function saveFileCopy(id: string, target: string, files: NewFileSystem): Promise<void> {
    const conn = getOpenConnection(id);
    if (!conn?.dataFile || !(conn.client instanceof SqliteClient)) {
        throw new Error('Only a CSV, Excel or JSON file open as a read-only copy can be saved as a SQLite database.');
    }
    // openSqliteFile would show that connection rather than the new file.
    if (getOpenConnection(sqliteConnectionId(target))) {
        throw new Error(`${fileName(target)} is open in LiteDB. Choose another name.`);
    }
    await saveCopyAs(conn.client, target, files);
}

/** What opening any server takes. Each engine reads the fields it has. */
export type ServerConfig = MsSqlConnectConfig & OracleConnectConfig;

interface Server {
    open(id: string, config: ServerConfig): Promise<OpenInfo>;
    client(id: string): DbClient & { init(): Promise<void> };
    /**
     * Which database, never the password: policies and audit history follow
     * the database whichever role connects.
     */
    id(config: Pick<ServerConfig, 'host' | 'port' | 'database' | 'username' | 'instance'>): string;
    /** What the driver does when no SSL mode is chosen (src-tauri/src/db). Null: agents reach it through the app only. */
    handoffSsl: 'disable' | 'prefer' | null;
}

const SERVER: Record<ServerEngine, Server> = {
    postgres: {
        open: dbOpenPostgres,
        client: (id) => new PgClient(id, id),
        // On Supabase the project ref is the only part of the username that matters; the role itself does not.
        id: (c) => postgresConnectionId(c.host, c.port, c.database, c.username),
        handoffSsl: 'disable',
    },
    mysql: {
        open: dbOpenMySql,
        client: (id) => new MySqlClient(id, id),
        id: (c) => mysqlConnectionId(c.host, c.port, c.database),
        handoffSsl: 'prefer',
    },
    mssql: {
        open: dbOpenMsSql,
        client: (id) => new MsSqlClient(id, id),
        id: (c) => mssqlConnectionId(c.host, c.port, c.database, c.instance),
        handoffSsl: null,
    },
    oracle: {
        open: dbOpenOracle,
        client: (id) => new OracleClient(id, id),
        id: (c) => oracleConnectionId(c.host, c.port, c.database, c.username),
        handoffSsl: null,
    },
};

/** The id a server's connection is known by, whether or not it is open. */
export const serverConnectionId = (engine: ServerEngine, config: Parameters<Server['id']>[0]): string => SERVER[engine].id(config);

/** Open a connection under a throwaway id and close it again. */
export async function testServer(engine: ServerEngine, config: ServerConfig): Promise<OpenInfo> {
    const id = `test:${Date.now().toString(36)}`;
    const info = await SERVER[engine].open(id, config);
    await dbClose(id).catch(() => undefined);
    return info;
}

export async function openServer(engine: ServerEngine, config: ServerConfig, meta: ConnectMeta): Promise<OpenConnection> {
    const server = SERVER[engine];
    const id = server.id(config);
    const existing = getOpenConnection(id);
    if (existing) {
        activateConnection(id);
        return existing;
    }
    const info = await server.open(id, config);
    const client = server.client(id);
    try {
        await client.init();
        await client.refreshTables();
        if (client instanceof PgClient) await client.refreshVectorSupport();
    } catch (error) {
        await dbClose(id).catch(() => undefined);
        throw error;
    }
    if (meta.profileId) touchConnection(meta.profileId);

    const { defaultSchema } = client as { defaultSchema?: string | null };
    // Without a database in the fields, the one the login lands in.
    const database = config.database || (client instanceof MsSqlClient ? client.database : engine === 'mysql' ? defaultSchema : '') || '';
    const hasDefault = engine === 'mysql' || client.tables.some((t) => t.schema === defaultSchema);
    const address = config.instance ? `${config.host}\\${config.instance}` : `${config.host}:${config.port}`;
    const postgres = client instanceof PgClient ? client : null;
    const conn: OpenConnection = {
        id,
        profileId: meta.profileId,
        name: meta.name || (database ? `${database} on ${config.host}` : config.host),
        color: meta.color,
        production: meta.production,
        dialect: engine,
        client,
        info,
        label: `${client instanceof MySqlClient && client.mariadb ? 'mariadb' : engine}:${config.host}${config.instance ? `\\${config.instance}` : ''}/${database}`,
        detail: `${config.username}@${address}/${database}${config.ssh?.host ? ` via ${config.ssh.host}` : ''}`,
        tables: client.tables,
        schemaFilter: (hasDefault && defaultSchema) || 'all',
        hasPgVector: postgres?.hasPgVector ?? false,
        vectorColumns: postgres?.vectorColumns ?? [],
        handoff: server.handoffSsl ? serverHandoff(config, info, server.handoffSsl) : null,
        inTransaction: false,
        dataFile: false,
        firstTable: null,
    };
    add(conn);
    return conn;
}

export async function closeConnection(id: string): Promise<void> {
    const conn = getOpenConnection(id);
    if (!conn) return;
    const remaining = state.connections.filter((c) => c.id !== id);
    const activeId = state.activeId === id ? (remaining[remaining.length - 1]?.id ?? null) : state.activeId;
    emit({ connections: remaining, activeId });
    applyActive();
    await conn.client.close().catch(() => undefined);
}

export async function refreshConnectionTables(id: string): Promise<void> {
    const conn = getOpenConnection(id);
    if (!conn) return;
    await conn.client.refreshTables();
    if (conn.client instanceof PgClient) await conn.client.refreshVectorSupport();
    const client = conn.client;
    patch(id, {
        tables: client.tables,
        hasPgVector: client instanceof PgClient ? client.hasPgVector : false,
        vectorColumns: client instanceof PgClient ? client.vectorColumns : [],
    });
    const updated = getOpenConnection(id);
    if (updated && state.activeId === id) void pushSchemaToAi(updated);
}

export function setSchemaFilter(id: string, schemaFilter: string): void {
    patch(id, { schemaFilter });
    const updated = getOpenConnection(id);
    if (updated && state.activeId === id) void pushSchemaToAi(updated);
}

export function setInTransaction(id: string, inTransaction: boolean): void {
    const conn = getOpenConnection(id);
    if (conn && conn.inTransaction !== inTransaction) patch(id, { inTransaction });
}

/** Name, colour and the production tag changed in the editor while open. */
export function updateOpenConnectionMeta(profileId: string, meta: { name: string; color: string | null; production: boolean }): void {
    for (const conn of state.connections) {
        if (conn.profileId !== profileId) continue;
        setDefaultPolicy(conn.id, meta.production || conn.info.readOnly ? 'read-only' : null);
        patch(conn.id, meta);
        if (state.activeId === conn.id) applyActive();
    }
}
