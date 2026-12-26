// The file that tells `litedb-mcp` which database the desktop app has open.
//
// The npm package has to work for someone who has never launched LiteDB, that
// is why the server takes `LITEDB_SQLITE_PATH` / `LITEDB_DATABASE_URL`. This
// file is the other direction: you already connected in the app, so the agent
// should follow that connection rather than asking you to paste the same
// details into `claude_desktop_config.json`.
//
// Written next to the audit log, in the app-data directory. The password of a
// Postgres or MySQL connection goes in only when you turn on "Let litedb-mcp
// sign in to Postgres and MySQL" in Settings > Agents, and then in plain text:
// reading it back out of the OS keychain would need a native module and would
// cost the published package its "no native deps" property. Off, the file
// says the password was held back and the npm server says how to get it.
// `LiteDB --mcp` never needs it: it runs its tools inside the app, on the
// connection the app already has.
//
// Cleared on disconnect *and* when the window closes, so quitting the app
// does not leave the last database (and its password) advertised to an agent.

import { COLUMN_CHOICES, masksAnything, type ColumnChoice, type Masking } from './privacy/columns';
import type { SqlDialect } from './schemaTypes';
import { DIALECT_NAMES } from './sqlDialect';
import type { SafetyPolicy } from './sqlPolicy';

export const HANDOFF_VERSION = 1 as const;
export const HANDOFF_FILENAME = 'mcp-handoff.json';

/** Where the npm server signs in to a Postgres, MySQL or MariaDB server. */
export interface HandoffServer {
    /**
     * Where to connect. For a connection made through an SSH tunnel this is
     * the tunnel's local end, so the agent goes through the app's tunnel.
     */
    host: string;
    port: number;
    /** May be empty for MySQL, which signs in without a default database. */
    database: string;
    username: string;
    password: string;
    /** Kept for servers that predate sslMode: true when sslMode is not disable. */
    ssl: boolean;
    /** disable | prefer | require | verify-ca | verify-full */
    sslMode?: string;
    /** CA certificate path for the verify modes. */
    sslRootCert?: string;
}

export interface McpHandoff {
    version: typeof HANDOFF_VERSION;
    updatedAt: string;
    connectionId: string;
    label: string;
    dialect: SqlDialect;
    /** The policy the status bar is set to. YOLO is mapped down by the server. */
    policy: SafetyPolicy;
    /** Absolute path. Null when the editor is holding an in-memory database. */
    sqlitePath?: string | null;
    postgres?: HandoffServer;
    /** MySQL or MariaDB. Absent from apps that left MySQL to `LiteDB --mcp`. */
    mysql?: HandoffServer;
    /** Tagged production in the app. */
    production?: boolean;
    /**
     * The app shows agents' write requests and answers them: the server asks
     * the window instead of trusting the host to ask. Absent from older apps,
     * which have no window to ask.
     */
    approveInApp?: boolean;
    /**
     * Agents may make changes of up to this many rows without asking. Absent:
     * every write waits for approval. Never written for a production
     * connection.
     */
    directWrites?: { maxRows: number };
    /**
     * The app left the Postgres or MySQL password out (the default). The npm
     * server then refuses with a way forward instead of failing to sign in.
     */
    passwordWithheld?: true;
    /** Personal data the server masks before an agent sees it. Absent: values go as they are. */
    masking?: Masking;
}

/**
 * What the file has for a policy when there is something to mask. Servers
 * before 0.4.0 would pass every value on, and they all stop at a policy they
 * do not know, repeating it: so this is what they say. Later ones read the
 * policy from `maskedPolicy`.
 */
export const MASKED_POLICY = 'masks personal data from agents, which needs litedb-mcp 0.4.0 or later, or the LiteDB --mcp command';

/** The switch in Settings → Agents that puts the password in the handoff. */
export const SHARE_PASSWORD_SETTING = 'Let litedb-mcp sign in to Postgres and MySQL';

function withheldMessage(open: string, scheme: string): string {
    return (
        `LiteDB has ${open} open and keeps its password out of the file litedb-mcp reads. ` +
        'Set the MCP command to LiteDB --mcp (Settings → Agents copies it), which needs no password, ' +
        `or turn on "${SHARE_PASSWORD_SETTING}" in Settings → Agents, ` +
        `or give litedb-mcp LITEDB_DATABASE_URL=${scheme}://… of its own.`
    );
}

/** Why the npm server cannot follow a Postgres connection without its password. */
export const PASSWORD_WITHHELD_MESSAGE = withheldMessage('Postgres', 'postgres');

/** The same for MySQL and MariaDB. */
export const MYSQL_PASSWORD_WITHHELD_MESSAGE = withheldMessage('a MySQL or MariaDB connection', 'mysql');

/** A MySQL handoff from LiteDB 2.10 or older, which named the dialect and nothing more. */
export const MYSQL_NOT_HANDED_OFF_MESSAGE =
    'LiteDB has a MySQL or MariaDB connection open, which LiteDB 2.10 and older do not pass to litedb-mcp. ' +
    'Update LiteDB, or set the MCP command to LiteDB --mcp (Settings → Agents copies it), ' +
    'or give litedb-mcp LITEDB_DATABASE_URL=mysql://… of its own.';

/** litedb-mcp has no driver for SQL Server or Oracle: the app runs the tools itself. */
export function appOnlyMessage(dialect: 'mssql' | 'oracle'): string {
    return (
        `litedb-mcp cannot connect to ${DIALECT_NAMES[dialect]}, only the app can. ` +
        'Open the database in LiteDB and set the MCP command to LiteDB --mcp (Settings → Agents copies it).'
    );
}

export class HandoffError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HandoffError';
    }
}

/**
 * YOLO means a human is watching the LiteDB window. That is exactly what is
 * not true of an MCP session, so the server must not inherit it.
 */
export function mcpPolicyFromApp(policy: SafetyPolicy): Exclude<SafetyPolicy, 'yolo'> {
    return policy === 'yolo' ? 'guarded' : policy;
}

export function serializeHandoff(handoff: McpHandoff): string {
    const written = handoff.masking ? { ...handoff, policy: MASKED_POLICY, maskedPolicy: handoff.policy } : handoff;
    return `${JSON.stringify(written, null, 2)}\n`;
}

function asString(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new HandoffError(`Handoff field "${field}" is missing.`);
    }
    return value;
}

function asPolicy(value: unknown): SafetyPolicy {
    if (
        value === 'read-only' ||
        value === 'guarded' ||
        value === 'unrestricted' ||
        value === 'yolo'
    ) {
        return value;
    }
    throw new HandoffError(`Handoff policy is not recognised (got ${JSON.stringify(value)}).`);
}

/** What to mask. Refused when it cannot be read: passing values on because of a damaged file is the wrong way to fail. */
function asMasking(value: unknown): Masking {
    const raw = value as Partial<Record<keyof Masking, unknown>> | null | undefined;
    const columns = raw?.columns;
    const readable =
        typeof raw?.auto === 'boolean' &&
        !!columns &&
        typeof columns === 'object' &&
        Object.values(columns).every((choice) => COLUMN_CHOICES.includes(choice as ColumnChoice));
    if (!readable) throw new HandoffError('The LiteDB handoff file does not say what to mask. Reconnect in the app to rewrite it.');
    return { auto: raw.auto as boolean, names: raw.names !== false, columns: columns as Record<string, ColumnChoice> };
}

function asServer(value: unknown, dialect: 'postgres' | 'mysql'): HandoffServer {
    const engine = dialect === 'mysql' ? 'MySQL' : 'Postgres';
    if (!value || typeof value !== 'object') {
        // An app that predates MySQL handoffs writes the dialect and nothing
        // else, and reconnecting in it would write the same again.
        if (dialect === 'mysql') throw new HandoffError(MYSQL_NOT_HANDED_OFF_MESSAGE);
        throw new HandoffError('Handoff is missing Postgres connection details. Reconnect in LiteDB.');
    }
    const raw = value as Record<string, unknown>;
    const port = raw.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1) {
        throw new HandoffError(`Handoff ${engine} port is invalid. Reconnect in LiteDB.`);
    }
    const sslMode = typeof raw.sslMode === 'string' && raw.sslMode ? raw.sslMode : undefined;
    return {
        host: asString(raw.host, `${dialect}.host`),
        port,
        // MySQL may be open with no database chosen.
        database: dialect === 'mysql' && raw.database === '' ? '' : asString(raw.database, `${dialect}.database`),
        username: asString(raw.username, `${dialect}.username`),
        password: typeof raw.password === 'string' ? raw.password : '',
        ssl: raw.ssl === true || (sslMode !== undefined && sslMode !== 'disable'),
        ...(sslMode ? { sslMode } : {}),
        ...(typeof raw.sslRootCert === 'string' && raw.sslRootCert ? { sslRootCert: raw.sslRootCert } : {}),
    };
}

/** A row limit that is a positive whole number, and never for production. */
function directWritesFrom(value: unknown, production: boolean): Pick<McpHandoff, 'directWrites'> {
    if (production || !value || typeof value !== 'object') return {};
    const maxRows = (value as Record<string, unknown>).maxRows;
    if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1) return {};
    return { directWrites: { maxRows } };
}

export function parseHandoff(contents: string): McpHandoff {
    let parsed: unknown;
    try {
        parsed = JSON.parse(contents);
    } catch {
        throw new HandoffError(
            'The LiteDB handoff file is not valid JSON. Reconnect to the database in the app to rewrite it.',
        );
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new HandoffError('The LiteDB handoff file is empty. Reconnect in the app.');
    }
    const raw = parsed as Record<string, unknown>;
    const dialect = raw.dialect;
    if (dialect === 'mssql' || dialect === 'oracle') throw new HandoffError(appOnlyMessage(dialect));
    if (dialect !== 'sqlite' && dialect !== 'postgres' && dialect !== 'mysql') {
        throw new HandoffError('The LiteDB handoff file has no dialect. Reconnect in the app.');
    }

    const masked = raw.policy === MASKED_POLICY || raw.masking !== undefined;
    const handoff: McpHandoff = {
        version: HANDOFF_VERSION,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        connectionId: asString(raw.connectionId, 'connectionId'),
        label: asString(raw.label, 'label'),
        dialect,
        policy: asPolicy(masked ? raw.maskedPolicy : raw.policy),
        ...(masked ? { masking: asMasking(raw.masking) } : {}),
        ...(raw.production === true ? { production: true } : {}),
        ...(raw.approveInApp === true ? { approveInApp: true } : {}),
        ...directWritesFrom(raw.directWrites, raw.production === true),
    };

    if (dialect === 'sqlite') {
        if (raw.sqlitePath === null || raw.sqlitePath === undefined) {
            handoff.sqlitePath = null;
        } else if (typeof raw.sqlitePath === 'string' && raw.sqlitePath.length > 0) {
            handoff.sqlitePath = raw.sqlitePath;
        } else {
            throw new HandoffError('Handoff SQLite path is invalid. Reopen the file in LiteDB.');
        }
    } else if (dialect === 'mysql') {
        if (raw.passwordWithheld === true) throw new HandoffError(MYSQL_PASSWORD_WITHHELD_MESSAGE);
        handoff.mysql = asServer(raw.mysql, 'mysql');
    } else {
        if (raw.passwordWithheld === true) throw new HandoffError(PASSWORD_WITHHELD_MESSAGE);
        handoff.postgres = asServer(raw.postgres, 'postgres');
    }

    return handoff;
}

function serverUrl(scheme: 'postgres' | 'mysql', cfg: HandoffServer): string {
    const user = encodeURIComponent(cfg.username);
    const pass = encodeURIComponent(cfg.password);
    const host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host;
    const database = encodeURIComponent(cfg.database);
    return `${scheme}://${user}:${pass}@${host}:${cfg.port}/${database}`;
}

/** Build a postgres:// URL from a handoff. Password is included. */
export function postgresTarget(cfg: HandoffServer): string {
    return `${serverUrl('postgres', cfg)}${sslQuery(cfg)}`;
}

/**
 * The query string that makes node-pg encrypt and verify the way the app did.
 *
 * `sslmode=require` in node-pg verifies the server certificate (libpq 17
 * behaviour). The app's require and prefer encrypt without verifying, which
 * node-pg spells `no-verify`, without it a self-signed or private-CA host the
 * app accepted would fail in the agent with a certificate error.
 */
function sslQuery(cfg: HandoffServer): string {
    const mode = cfg.sslMode ?? (cfg.ssl ? 'require' : 'disable');
    if (mode === 'disable') return '';
    if (mode === 'verify-ca' || mode === 'verify-full') {
        const cert = cfg.sslRootCert ? `&sslrootcert=${encodeURIComponent(cfg.sslRootCert)}` : '';
        return `?sslmode=${mode}${cert}`;
    }
    return '?sslmode=no-verify';
}

/** Build a mysql:// URL from a handoff. Password is included. */
export function mysqlTarget(cfg: HandoffServer): string {
    return `${serverUrl('mysql', cfg)}${mysqlSslQuery(cfg)}`;
}

/**
 * MySQL's own names for the SSL modes, as its clients' `--ssl-mode` spells
 * them, read as the app's driver reads ours (`ssl_mode` in mysql.rs).
 */
const MYSQL_SSL_MODES: Record<string, string> = {
    disable: 'DISABLED',
    allow: 'PREFERRED',
    prefer: 'PREFERRED',
    require: 'REQUIRED',
    'verify-ca': 'VERIFY_CA',
    'verify-full': 'VERIFY_IDENTITY',
};

/**
 * The SSL mode the app used, in MySQL's words: `ssl-mode`, and `ssl-ca` for
 * the verify modes. mysql2 reads neither; `mysqlTls` turns them into its
 * options.
 */
function mysqlSslQuery(cfg: HandoffServer): string {
    // The app's driver takes no mode as prefer, as MySQL's own clients do.
    const mode = cfg.sslMode ?? 'prefer';
    const name = MYSQL_SSL_MODES[mode] ?? mode.toUpperCase();
    const verifies = mode === 'verify-ca' || mode === 'verify-full';
    const ca = verifies && cfg.sslRootCert ? `&ssl-ca=${encodeURIComponent(cfg.sslRootCert)}` : '';
    return `?ssl-mode=${name}${ca}`;
}

/** How mysql2 is to encrypt and verify, from a mysql:// URL's `ssl-mode`. */
export interface MySqlTls {
    /** The URL for mysql2, less the parameters it does not know. */
    uri: string;
    /** mysql2's `ssl` option. Absent: plain TCP. */
    ssl?: { rejectUnauthorized: boolean; verifyIdentity?: boolean };
    /** A CA file to trust along with the usual roots. Verify modes only. */
    caPath?: string;
    /** Connect again without `ssl` when the server offers no TLS. */
    fallBackToPlain?: true;
}

/**
 * The mysql2 options that encrypt and verify the way the app's driver (sqlx,
 * src-tauri/src/db/mysql.rs) does for the URL's `ssl-mode`.
 *
 * mysql2 sends plain TCP unless it is given `ssl`, and given `ssl` it insists
 * on TLS and checks the certificate chain, though not the host name, which is
 * `verifyIdentity`. The app's prefer and require encrypt without checking,
 * which mysql2 spells `rejectUnauthorized: false`; without it the self-signed
 * certificate a MySQL server makes for itself, which the app accepted, would
 * fail in the agent with a certificate error. Prefer also goes on in plain TCP
 * when the server offers no TLS, as a MariaDB without certificates does, and
 * mysql2 has no mode for that: the caller connects again without `ssl`.
 * verify-ca checks the chain against the CA file and the usual roots, as sqlx
 * does, and verify-full checks the host name too. For a host given as an IP
 * address mysql2 names no server, and Node checks the certificate against
 * localhost instead: one that names only the address is refused, though the
 * app accepts it.
 *
 * A URL with no `ssl-mode` goes to mysql2 as it was given.
 */
export function mysqlTls(target: string): MySqlTls {
    let url: URL;
    try {
        url = new URL(target);
    } catch {
        return { uri: target };
    }
    const given = url.searchParams.get('ssl-mode');
    if (given === null) return { uri: target };
    const caPath = url.searchParams.get('ssl-ca') || undefined;
    // The mode decides. Left in, mysql2's own `ssl` would fill the gap DISABLED leaves.
    for (const key of ['ssl-mode', 'ssl-ca', 'ssl']) url.searchParams.delete(key);
    const uri = url.toString();
    const verifyWith = caPath ? { caPath } : {};
    switch (given.trim().toUpperCase()) {
        case 'DISABLED':
            return { uri };
        case 'PREFERRED':
            return { uri, ssl: { rejectUnauthorized: false }, fallBackToPlain: true };
        case 'REQUIRED':
            return { uri, ssl: { rejectUnauthorized: false } };
        case 'VERIFY_CA':
            return { uri, ssl: { rejectUnauthorized: true }, ...verifyWith };
        case 'VERIFY_IDENTITY':
            return { uri, ssl: { rejectUnauthorized: true, verifyIdentity: true }, ...verifyWith };
        default:
            throw new Error(
                `The MySQL URL has ssl-mode=${given}. Use DISABLED, PREFERRED, REQUIRED, VERIFY_CA or VERIFY_IDENTITY.`,
            );
    }
}

/** What the app connected with: where, as whom, and how encrypted. */
export interface ServerConnectConfig {
    host: string;
    port: number;
    database: string;
    username: string;
    password: string;
    sslMode?: string;
    sslRootCert?: string;
    ssh?: { host: string } | null;
}

/**
 * Where litedb-mcp signs in to a Postgres or MySQL connection the app opened:
 * through the app's SSH tunnel when there is one (`agentHost`, `agentPort`),
 * with the SSL mode the app's driver used. `defaultSslMode` is that driver's
 * mode when the config names none.
 */
export function serverHandoff(
    config: ServerConnectConfig,
    agent: { agentHost: string | null; agentPort: number | null },
    defaultSslMode: 'disable' | 'prefer',
): HandoffServer {
    const sslMode = config.sslMode ?? defaultSslMode;
    // The tunnel's local end is 127.0.0.1, which no certificate names, so the
    // app checks the CA alone there, and so must the agent.
    const tunneled = !!config.ssh?.host;
    return {
        host: agent.agentHost ?? config.host,
        port: agent.agentPort ?? config.port,
        database: config.database,
        username: config.username,
        password: config.password,
        ssl: sslMode !== 'disable',
        sslMode: tunneled && sslMode === 'verify-full' ? 'verify-ca' : sslMode,
        ...(config.sslRootCert ? { sslRootCert: config.sslRootCert } : {}),
    };
}

function inTauri(): boolean {
    return '__TAURI_INTERNALS__' in globalThis;
}

export interface HandoffConnection {
    id: string;
    label: string;
    dialect: SqlDialect;
    sqlitePath?: string | null;
    postgres?: HandoffServer;
    mysql?: HandoffServer;
    production?: boolean;
}

export interface HandoffOptions {
    approveInApp?: boolean;
    directWrites?: { maxRows: number } | null;
    /** Write the Postgres or MySQL password for the npm server. Off unless asked for. */
    sharePassword?: boolean;
    masking?: Masking;
}

/** What the handoff says about `connection`. */
export function buildHandoff(
    connection: HandoffConnection,
    policy: SafetyPolicy,
    options: HandoffOptions = {},
): McpHandoff {
    const server =
        connection.dialect === 'postgres' ? connection.postgres : connection.dialect === 'mysql' ? connection.mysql : undefined;
    const withheld = !!server && !options.sharePassword;
    const written = server && withheld ? { ...server, password: '' } : server;
    return {
        version: HANDOFF_VERSION,
        updatedAt: new Date().toISOString(),
        connectionId: connection.id,
        label: connection.label,
        dialect: connection.dialect,
        policy,
        sqlitePath: connection.dialect === 'sqlite' ? (connection.sqlitePath ?? null) : undefined,
        postgres: connection.dialect === 'postgres' ? written : undefined,
        mysql: connection.dialect === 'mysql' ? written : undefined,
        ...(connection.production ? { production: true } : {}),
        ...(options.approveInApp ? { approveInApp: true } : {}),
        ...(options.directWrites && !connection.production ? { directWrites: options.directWrites } : {}),
        ...(withheld ? { passwordWithheld: true as const } : {}),
        ...(options.masking && masksAnything(options.masking) ? { masking: options.masking } : {}),
    };
}

/**
 * Write the current connection so a separately-launched MCP server can follow
 * it. Never throws: failing to advertise the connection must not fail Connect.
 */
export function writeActiveHandoff(connection: HandoffConnection, policy: SafetyPolicy, options: HandoffOptions = {}): Promise<void> {
    return persist(serializeHandoff(buildHandoff(connection, policy, options)));
}

/** Remove the handoff so a disconnected app is not still advertised. */
export function clearHandoff(): Promise<void> {
    return persist(null);
}

/**
 * Quit path. Writes already queued are dropped, so a connect that was
 * mid-flight cannot put a password back after the file is deleted.
 * Not permanent: a write requested after this, the window stayed open after
 * all, goes through. Rust deletes the file again once the window is actually
 * destroyed, which covers a write that lands during the close itself.
 */
export function sealHandoff(): Promise<void> {
    generation++;
    return persist(null);
}

let persistChain: Promise<void> = Promise.resolve();
/** Bumped by sealHandoff; a write queued under an older generation is stale. */
let generation = 0;

async function persistNow(contents: string | null, queuedAt: number): Promise<void> {
    if (!inTauri()) return;
    if (contents !== null && queuedAt !== generation) return;
    try {
        const { BaseDirectory, exists, remove, writeTextFile } = await import(
            '@tauri-apps/plugin-fs'
        );
        if (contents === null) {
            const present = await exists(HANDOFF_FILENAME, { baseDir: BaseDirectory.AppLocalData });
            if (present) {
                await remove(HANDOFF_FILENAME, { baseDir: BaseDirectory.AppLocalData });
            }
        } else {
            await writeTextFile(HANDOFF_FILENAME, contents, {
                baseDir: BaseDirectory.AppLocalData,
            });
        }
    } catch (error) {
        console.error('Failed to write MCP handoff:', error);
        return;
    }
    notifyHandoffChanged();
}

/**
 * Tell the Agents panel the file changed. `globalThis` instead of `window`
 * so this module still typechecks under the MCP Node tsconfig (no DOM lib).
 */
function notifyHandoffChanged(): void {
    const host = globalThis as {
        Event?: new (type: string) => object;
        dispatchEvent?: (event: object) => void;
    };
    if (typeof host.Event !== 'function' || typeof host.dispatchEvent !== 'function') return;
    host.dispatchEvent(new host.Event('mcpHandoffChanged'));
}

function persist(contents: string | null): Promise<void> {
    const queuedAt = generation;
    persistChain = persistChain.then(
        () => persistNow(contents, queuedAt),
        () => persistNow(contents, queuedAt),
    );
    return persistChain;
}
