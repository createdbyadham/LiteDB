// The servers LiteDB connects to: what each is called, its defaults, and the
// connection strings its hosts and tools hand out.
//
// SQL Server has no one URL. Azure's portal gives an ADO.NET string
// (`Server=tcp:…;Initial Catalog=…`), Java tools a `jdbc:sqlserver://…;…` one,
// and Node and Python libraries `mssql://`. Oracle has Easy Connect
// (`user/password@//host:1521/service`), the same after `jdbc:oracle:thin:`,
// and the bracketed descriptor from tnsnames.ora that Oracle Cloud gives.
//
// Kept free of browser and Tauri imports so the self-test can run it.

import { formatMySqlUrl, formatPostgresUrl, parseMySqlUrl, parsePostgresUrl, type ParsedPostgresUrl, type SslMode } from './pgUrl';

export type ServerEngine = 'postgres' | 'mysql' | 'mssql' | 'oracle';

/** What a connection has besides the fields every server shares. */
export interface ServerExtras {
    /** SQL Server: the named instance, `SQLEXPRESS` in `localhost\SQLEXPRESS`. */
    instance?: string;
    /** Oracle: `database` is a SID, not a service name. */
    sid?: boolean;
    /** Oracle: sign in as an administrator. */
    role?: 'sysdba' | 'sysoper';
}

export type ParsedServerUrl = ParsedPostgresUrl & ServerExtras & { engine: ServerEngine };

export interface ServerFields extends ServerExtras {
    host: string;
    port: number;
    database: string;
    username: string;
    password?: string;
    sslMode?: SslMode;
}

interface ServerDefaults {
    /** In a sentence. */
    name: string;
    /** On the switch between servers. */
    label: string;
    port: number;
    username: string;
    sslMode: SslMode;
    /** What `database` is called, and whether it may be left out. */
    database: string;
    databaseOptional: boolean;
    url: string;
    urlHint: string;
}

export const SERVERS: Record<ServerEngine, ServerDefaults> = {
    postgres: {
        name: 'Postgres', label: 'PostgreSQL', port: 5432, username: 'postgres', sslMode: 'disable',
        database: 'Database', databaseOptional: false,
        url: 'postgresql://user:password@host:5432/database', urlHint: 'What Neon, Supabase, Railway and most hosts give you.',
    },
    mysql: {
        name: 'MySQL', label: 'MySQL / MariaDB', port: 3306, username: 'root', sslMode: 'prefer',
        database: 'Database', databaseOptional: true,
        url: 'mysql://user:password@host:3306/database', urlHint: 'What PlanetScale, Railway, Aiven and most hosts give you.',
    },
    mssql: {
        name: 'SQL Server', label: 'SQL Server', port: 1433, username: 'sa', sslMode: 'prefer',
        database: 'Database', databaseOptional: true,
        url: 'Server=host,1433;Database=database;User Id=user;Password=password', urlHint: 'An ADO.NET, JDBC or mssql:// connection string. Azure SQL shows one under Connection strings.',
    },
    oracle: {
        name: 'Oracle', label: 'Oracle', port: 1521, username: 'system', sslMode: 'disable',
        database: 'Service name', databaseOptional: false,
        url: 'user/password@//host:1521/service', urlHint: 'An Easy Connect string, a JDBC URL, or a descriptor from tnsnames.ora.',
    },
};

export const SERVER_ENGINES = Object.keys(SERVERS) as ServerEngine[];

const MSSQL_YEARS: Record<string, string> = { 17: '2025', 16: '2022', 15: '2019', 14: '2017', 13: '2016', 12: '2014', 11: '2012' };

/** `SQL Server 2022`, `PostgreSQL 17.2`: what the server says it is. */
export function serverTitle(engine: ServerEngine, info: { engine: string; serverVersion: string }): string {
    const version = info.serverVersion.split(/[ -]/)[0];
    if (engine === 'mssql') {
        if (/azure/i.test(info.serverVersion)) return 'Azure SQL';
        const major = version.split('.')[0];
        return `SQL Server ${MSSQL_YEARS[major] ?? version}`.trim();
    }
    if (engine === 'oracle') return `Oracle ${version.split('.').slice(0, 2).join('.')}`.trim();
    const name = engine === 'postgres' ? 'PostgreSQL' : info.engine === 'mariadb' ? 'MariaDB' : 'MySQL';
    return version ? `${name} ${version}` : name;
}

const isPlaceholder = (text: string) => /^([[{<]\s*)?(your[\s_-]*password([\s_-]*here)?)(\s*[\]}>])?$/i.test(text.trim());

/** The password part, or that the host left a stand-in where it goes. */
function secret(text: string | undefined): Pick<ParsedPostgresUrl, 'password' | 'passwordPlaceholder'> {
    if (text === undefined) return { password: '' };
    return isPlaceholder(text) ? { password: '', passwordPlaceholder: true } : { password: text };
}

/** `key=value;key=value`, where a value in quotes or braces may hold a semicolon. Keys come back lower case without spaces. */
function keyValues(text: string): Map<string, string> {
    const out = new Map<string, string>();
    const pair = /\s*([^=;]+?)\s*=\s*("(?:[^"]|"")*"|'(?:[^']|'')*'|\{(?:[^}]|\}\})*\}(?=\s*(?:;|$))|[^;]*)\s*(?:;|$)/gy;
    for (let match = pair.exec(text); match && match[0] !== ''; match = pair.exec(text)) {
        let value = match[2].trim();
        const quote = value[0];
        if (value.length > 1 && (quote === '"' || quote === "'") && value.endsWith(quote)) value = value.slice(1, -1).split(quote + quote).join(quote);
        else if (quote === '{' && value.endsWith('}') && !isPlaceholder(value)) value = value.slice(1, -1).split('}}').join('}');
        out.set(match[1].toLowerCase().replace(/[\s_]+/g, ''), value);
    }
    return out;
}

const truthy = (text: string | undefined) => /^(true|yes|1|mandatory|strict)$/i.test(text ?? '');
const falsy = (text: string | undefined) => /^(false|no|0|optional)$/i.test(text ?? '');

/** Encrypt and TrustServerCertificate, as SQL Server's drivers write them. */
function mssqlSsl(encrypt: string | undefined, trust: string | undefined): SslMode | undefined {
    if (encrypt === undefined) return undefined;
    // Without Encrypt the server still decides, which is what Prefer does.
    if (falsy(encrypt)) return 'prefer';
    if (!truthy(encrypt)) return undefined;
    return truthy(trust) && !/^strict$/i.test(encrypt) ? 'require' : 'verify-full';
}

/** `tcp:host\instance,1433` */
function mssqlServer(text: string): { host: string; port: number; instance?: string } {
    const match = /^(?:tcp:)?([^\\,;]*?)(?:\\([^,;:]+))?(?:\s*[,:]\s*(\d+))?$/i.exec(text.trim());
    const host = match?.[1].trim() ?? text.trim();
    return {
        host: ['', '.', '(local)', '(localhost)'].includes(host.toLowerCase()) ? 'localhost' : host,
        port: match?.[3] ? Number(match[3]) : 1433,
        // A port that is written says where the instance is, so its name is not looked up.
        ...(match?.[2] && !match[3] ? { instance: match[2].trim() } : {}),
    };
}

/** Null when the text is not a SQL Server connection string. */
export function parseMsSqlUrl(input: string): ParsedServerUrl | null {
    let text = input.trim();
    if (/^(["'`]).*\1$/s.test(text)) text = text.slice(1, -1).trim();
    text = text.replace(/^jdbc:/i, '');

    // sqlserver://host\instance:port;databaseName=…;user=…
    const jdbc = /^sqlserver:\/\/([^;/@?]*)(;[\s\S]*)?$/i.exec(text);
    if (jdbc) {
        const params = keyValues((jdbc[2] ?? '').slice(1));
        const at = mssqlServer(jdbc[1] || params.get('servername') || params.get('server') || '');
        const instance = params.get('instancename') ?? at.instance;
        return {
            engine: 'mssql',
            host: at.host,
            port: params.has('portnumber') ? Number(params.get('portnumber')) : at.port,
            ...(instance && !/:\d+$/.test(jdbc[1]) && !params.has('portnumber') ? { instance } : {}),
            database: params.get('databasename') ?? params.get('database') ?? '',
            username: params.get('user') ?? params.get('username') ?? '',
            ...secret(params.get('password')),
            ...withSsl(mssqlSsl(params.get('encrypt'), params.get('trustservercertificate'))),
        };
    }

    // mssql://user:password@host:1433/database?encrypt=true
    const url = /^(?:mssql|sqlserver)(?:\+\w+)?:\/\//i.exec(text);
    if (url) {
        const rest = text.slice(url[0].length);
        const parsed = parsePostgresUrl(`postgresql://${rest}`);
        if (!parsed) return null;
        const query = new Map([...new URLSearchParams(rest.includes('?') ? rest.slice(rest.indexOf('?') + 1) : '')].map(([k, v]) => [k.toLowerCase(), v]));
        const authority = rest.split('?')[0];
        const afterUser = authority.slice(authority.lastIndexOf('@') + 1);
        const at = mssqlServer(parsed.host);
        const port = /:\d+(\/|$)/.test(afterUser);
        return {
            ...parsed,
            engine: 'mssql',
            host: at.host,
            port: port ? parsed.port : 1433,
            ...(at.instance && !port ? { instance: at.instance } : {}),
            database: /\/[^/]/.test(afterUser) ? parsed.database : (query.get('database') ?? ''),
            ...withSsl(mssqlSsl(query.get('encrypt'), query.get('trustservercertificate')) ?? parsed.sslMode),
        };
    }

    const params = keyValues(text);
    const server = params.get('server') ?? params.get('datasource') ?? params.get('address') ?? params.get('addr') ?? params.get('networkaddress');
    if (server === undefined || !/[;=]/.test(text)) return null;
    // `Data Source=file.db` is SQLite's, and `Server=…;Uid=…` could be MySQL's: a word only SQL Server has decides.
    const own = ['initialcatalog', 'userid', 'user', 'integratedsecurity', 'trustedconnection', 'encrypt', 'trustservercertificate', 'multipleactiveresultsets', 'driver'];
    if (!own.some((key) => params.has(key)) && !(params.has('database') && params.has('uid'))) return null;
    if (/mysql|postgres|oracle|sqlite/i.test(params.get('driver') ?? '') || /^3306$/.test(params.get('port') ?? '')) return null;
    if (/\(DESCRIPTION\s*=/i.test(server) || /^\/\//.test(server) || /^[\w.-]+:\d+\/[\w.]+$/.test(server)) return null;
    return {
        engine: 'mssql',
        ...mssqlServer(server),
        database: params.get('initialcatalog') ?? params.get('database') ?? '',
        username: params.get('userid') ?? params.get('uid') ?? params.get('user') ?? '',
        ...secret(params.get('password') ?? params.get('pwd')),
        ...withSsl(mssqlSsl(params.get('encrypt'), params.get('trustservercertificate'))),
    };
}

const withSsl = (sslMode: SslMode | undefined) => (sslMode ? { sslMode } : {});

/** A descriptor: `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=…)(PORT=…))(CONNECT_DATA=(SERVICE_NAME=…)))`. */
function descriptor(text: string): Omit<ParsedServerUrl, 'engine' | 'username' | 'password'> | null {
    const value = (key: string) => new RegExp(`\\(\\s*${key}\\s*=\\s*"?([^()"]*?)"?\\s*\\)`, 'i').exec(text)?.[1].trim();
    const host = value('HOST');
    const service = value('SERVICE_NAME');
    const database = service ?? value('SID');
    if (!host || !database) return null;
    const encrypted = /^TCPS$/i.test(value('PROTOCOL') ?? '');
    return {
        host,
        port: Number(value('PORT') ?? (encrypted ? 2484 : 1521)),
        database,
        ...(service === undefined ? { sid: true } : {}),
        ...(encrypted ? { sslMode: /^(no|off|false)$/i.test(value('SSL_SERVER_DN_MATCH') ?? '') ? ('verify-ca' as const) : ('verify-full' as const) } : {}),
    };
}

/** Null when the text is not an Oracle connection string. */
export function parseOracleUrl(input: string): ParsedServerUrl | null {
    let text = input.trim();
    if (/^(["'`]).*\1$/s.test(text)) text = text.slice(1, -1).trim();
    text = text.replace(/^sqlplus\s+(-\S+\s+)*/i, '');
    let role: ServerExtras['role'];
    text = text.replace(/\s+as\s+(sysdba|sysoper)\s*$/i, (_, word: string) => {
        role = word.toLowerCase() as 'sysdba' | 'sysoper';
        return '';
    });
    const extra = role ? { role } : {};

    const url = /^oracle(?:\+\w+)?:\/\//i.exec(text);
    if (url) {
        const rest = text.slice(url[0].length);
        const parsed = parsePostgresUrl(`postgresql://${rest}`);
        if (!parsed) return null;
        const params = new URLSearchParams(rest.includes('?') ? rest.slice(rest.indexOf('?') + 1) : '');
        const authority = rest.split('?')[0];
        const afterUser = authority.slice(authority.lastIndexOf('@') + 1);
        // SQLAlchemy writes the service as a parameter, and what stands in the path is then a SID.
        const service = params.get('service_name');
        const path = /\/[^/]/.test(afterUser) ? parsed.database : '';
        return {
            ...parsed,
            engine: 'oracle',
            port: /:\d+(\/|$)/.test(afterUser) ? parsed.port : 1521,
            database: service ?? params.get('sid') ?? path,
            ...(!service && params.get('sid') ? { sid: true } : {}),
            ...extra,
        };
    }

    const thin = /^(?:jdbc:)?oracle:(?:thin|oci8?):/i.exec(text);
    if (thin) text = text.slice(thin[0].length);

    const open = text.search(/\(\s*DESCRIPTION\s*=/i);
    // The user and password stand before the last @ that is not part of a descriptor.
    const head = open >= 0 ? text.slice(0, open) : text;
    const at = head.lastIndexOf('@');
    const login = at >= 0 ? head.slice(0, at) : '';
    let address = (at >= 0 ? text.slice(at + 1) : text).trim();
    // `/` in a password is written in quotes: scott/"ti/ger"@…
    const slash = login.indexOf('/');
    const username = (slash < 0 ? login : login.slice(0, slash)).replace(/^"(.*)"$/, '$1');
    const signIn = { username, ...secret(slash < 0 ? undefined : login.slice(slash + 1).replace(/^"(.*)"$/s, '$1')) };

    if (open >= 0) {
        const found = descriptor(text.slice(open));
        return found ? { engine: 'oracle', ...found, ...signIn, ...extra } : null;
    }
    // tcps://host:port/service, //host:port/service, host:port/service
    const scheme = /^(tcps?):\/\//i.exec(address);
    const plain = /^\/\//.test(address);
    address = address.replace(/^(tcps?:)?\/\//i, '');
    const easy = /^(\[[^\]]+\]|[^\s:/?,]+)(?::(\d+))?\/([^\s:/?]+)(?::\w+)?(?:\/[^\s?]*)?(?:\?.*)?$/.exec(address);
    // host:port:SID, which only JDBC writes.
    const sid = thin ? /^(\[[^\]]+\]|[^\s:/?,]+):(\d+):([^\s:/?]+)$/.exec(address) : null;
    // `path/to/file` has the shape of an address too: something else must say it is one.
    if (!sid && (!easy || !(thin || scheme || plain || (login && easy[2])))) return null;
    const [, host, port, database] = (sid ?? easy)!;
    const encrypted = /^tcps$/i.test(scheme?.[1] ?? '');
    return {
        engine: 'oracle',
        host: host.replace(/^\[(.*)\]$/, '$1'),
        port: port ? Number(port) : encrypted ? 2484 : 1521,
        database,
        ...(sid ? { sid: true } : {}),
        ...(encrypted ? { sslMode: /ssl_server_dn_match=(no|off|false)/i.test(address) ? ('verify-ca' as const) : ('verify-full' as const) } : {}),
        ...signIn,
        ...extra,
    };
}

/** What any of the servers' connection strings says, or null for other text. */
export function parseServerUrl(input: string): ParsedServerUrl | null {
    const mysql = parseMySqlUrl(input);
    if (mysql) return { ...mysql, engine: 'mysql' };
    const postgres = parsePostgresUrl(input);
    if (postgres) return { ...postgres, engine: 'postgres' };
    return parseMsSqlUrl(input) ?? parseOracleUrl(input);
}

const inBrackets = (host: string) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);

/** A connection string for the server, without the password. */
export function formatServerUrl(engine: ServerEngine, fields: ServerFields): string {
    if (engine === 'postgres') return formatPostgresUrl(fields);
    if (engine === 'mysql') return formatMySqlUrl(fields);
    if (engine === 'oracle') {
        const at = `${inBrackets(fields.host)}:${fields.port}`;
        const as = fields.role ? ` as ${fields.role}` : '';
        // Easy Connect has no way to write a SID.
        if (fields.sid) return `jdbc:oracle:thin:${fields.username}@${at}:${fields.database}${as}`;
        const encrypted = fields.sslMode && !['disable', 'prefer'].includes(fields.sslMode);
        const match = encrypted && fields.sslMode !== 'verify-full' ? '?ssl_server_dn_match=off' : '';
        return `${fields.username}@${encrypted ? 'tcps:' : ''}//${at}/${fields.database}${match}${as}`;
    }
    const value = (text: string) => (/[;"'={}]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
    const mode = fields.sslMode ?? 'prefer';
    const parts = [
        `Server=${fields.host}${fields.instance ? `\\${fields.instance}` : `,${fields.port}`}`,
        ...(fields.database ? [`Database=${value(fields.database)}`] : []),
        `User Id=${value(fields.username)}`,
        `Encrypt=${mode === 'disable' || mode === 'prefer' ? 'False' : 'True'}`,
        ...(mode === 'require' ? ['TrustServerCertificate=True'] : []),
    ];
    return parts.join(';');
}

