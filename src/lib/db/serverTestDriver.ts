// The servers for the self-tests, answering as the app's Rust drivers do
// (src-tauri/src/db/mssql.rs, oracle.rs and the like), through the drivers for
// Node. With LITEDB_DRIVERS_PORT set it is the Rust drivers
// themselves, served on that port by src-tauri/src/db/bridge.rs.
//
// Named by EVAL_MSSQL_URL and EVAL_ORACLE_URL, in any form the connection
// dialog reads: mssql://sa:pw@localhost:1433/master, oracle://me:pw@localhost:1521/FREEPDB1.

import { isPlsql } from '../plsql';
import { tokenize } from '../sqlTokenizer';
import type { SqlDialect } from '../schemaTypes';
import { decodeCell, type RunError, type RunOptions, type RunResponse, type StatementResult } from './native';
import { parseServerUrl, SERVERS } from './serverUrls';

export interface TestServer {
    run(statements: string[], options?: RunOptions): Promise<RunResponse>;
    /** One statement's rows; throws what the server says. */
    rows(sql: string): Promise<unknown[][]>;
    close(): Promise<void>;
}

type Answer = Omit<StatementResult, 'statement' | 'elapsedMs' | 'truncated'>;
type Outcome = { results: Answer[] } | { error: string; code: string | null };

const none = (rowsAffected = 0): Answer => ({ columns: [], columnTypes: [], rows: [], returnsRows: false, rowsAffected });

/** LiteDB's own EXPLAIN: the statement after it, or null. */
function explained(sql: string, dialect: SqlDialect): string | null {
    if (dialect !== 'mssql' && dialect !== 'oracle') return null;
    const [first, second] = tokenize(sql, dialect);
    if (first?.kind !== 'word' || first.value !== 'EXPLAIN' || !second || second.value === 'PLAN') return null;
    return sql.slice(second.start);
}

interface Session {
    /** One statement as the driver sends it. */
    send(sql: string): Promise<Outcome>;
    explain(sql: string): Promise<Outcome>;
    begin(): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
    inTransaction(): Promise<boolean>;
    close(): Promise<void>;
}

const rowsOver = (run: TestServer['run'], options?: RunOptions): TestServer['rows'] => async (sql) => {
    const { results, errors } = await run([sql], options);
    if (errors.length) throw new Error(errors[0].message);
    return results[results.length - 1]?.rows ?? [];
};

/** On the connection the editor keeps, where a transaction stays open. */
export const inSession = (server: TestServer): TestServer['rows'] => rowsOver(server.run, { session: true });

function serverOf(session: Session, dialect: SqlDialect): TestServer {
    const runNow = async (statements: string[], options: RunOptions = {}): Promise<RunResponse> => {
        const results: StatementResult[] = [];
        const errors: RunError[] = [];
        const max = options.maxRows ?? Infinity;
        const around = options.transaction || options.readOnly;
        if (around) await session.begin();
        let changed = 0;
        for (const [statement, sql] of statements.entries()) {
            const plan = explained(sql, dialect);
            const outcome = await (plan === null ? session.send(sql) : session.explain(plan));
            if ('error' in outcome) {
                errors.push({ statement, message: outcome.error, code: outcome.code, cancelled: false, position: null });
                if (around || !options.continueOnError) break;
                continue;
            }
            for (const r of outcome.results) {
                changed += r.rowsAffected;
                results.push({ ...r, rows: r.rows.slice(0, max), truncated: r.rows.length > max, statement, elapsedMs: 0 });
            }
        }
        if (options.transaction && options.maxChanges !== undefined && changed > options.maxChanges && !errors.length) {
            errors.push({ statement: statements.length - 1, message: `This would change ${changed} rows, more than the ${options.maxChanges} allowed.`, code: 'TooManyChanges', cancelled: false, position: null });
        }
        const back = !!around && (errors.length > 0 || !!options.readOnly);
        if (around) await (back ? session.rollback() : session.commit());
        return { results, errors, rolledBack: back, inTransaction: await session.inTransaction(), elapsedMs: 0 };
    };
    // The app has a pool of connections; here there is one, which takes one run at a time.
    let last: Promise<unknown> = Promise.resolve();
    const run: TestServer['run'] = (statements, options) => {
        const next = last.then(() => runNow(statements, options));
        last = next.catch(() => undefined);
        return next;
    };
    return { run, rows: rowsOver(run), close: () => session.close() };
}

/** The app's own drivers, over the port they are served on. */
async function throughRust(engine: 'mssql' | 'oracle', config: Record<string, unknown>): Promise<TestServer | null> {
    const port = Number(process.env.LITEDB_DRIVERS_PORT);
    if (!port) return null;
    const { connect } = await import('node:net');
    const { createInterface } = await import('node:readline');
    const socket = connect(port, '127.0.0.1');
    type Reply = { id: number; ok?: unknown; error?: string };
    const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    const ended = (why: string) => {
        for (const { reject } of waiting.values()) reject(new Error(why));
        waiting.clear();
    };
    socket.on('error', (error) => ended(error.message));
    socket.on('close', () => ended('The drivers closed the connection.'));
    createInterface({ input: socket }).on('line', (line) => {
        const { id, ok, error } = JSON.parse(line) as Reply;
        const asked = waiting.get(id);
        waiting.delete(id);
        if (error === undefined) asked?.resolve(ok);
        else asked?.reject(new Error(error));
    });
    let last = 0;
    const ask = (message: object, id: number) =>
        new Promise<unknown>((resolve, reject) => {
            waiting.set(id, { resolve, reject });
            socket.write(`${JSON.stringify(message)}\n`);
        });
    await ask({ engine, config }, 0);
    const run: TestServer['run'] = async (statements, options = {}) => {
        const id = ++last;
        const response = (await ask({ id, statements, options }, id)) as RunResponse;
        return { ...response, results: response.results.map((r) => ({ ...r, rows: r.rows.map((row) => row.map(decodeCell)) })) };
    };
    return { run, rows: rowsOver(run), close: async () => void socket.end() };
}

/** `2026-01-02 03:04:05.5`: no zeros at the end that say nothing. */
const time = (text: string) => text.replace(/(\.\d*?)0+(?=$| )/, '$1').replace(/\.(?=$| )/, '');

export async function openMsSqlForTests(url: string, database?: string): Promise<TestServer> {
    const at = parseServerUrl(url);
    if (at?.engine !== 'mssql') throw new Error('EVAL_MSSQL_URL is not a SQL Server connection string.');
    const { host, port, username, password } = at;
    const rust = await throughRust('mssql', { host, port, username, password, database: database ?? at.database, sslMode: at.sslMode ?? SERVERS.mssql.sslMode });
    if (rust) return rust;
    const { Connection, Request } = await import('tedious');
    const connection = new Connection({
        server: at.host,
        authentication: { type: 'default', options: { userName: at.username, password: at.password } },
        options: { port: at.port, database: database ?? (at.database || undefined), encrypt: true, trustServerCertificate: true, useUTC: true, requestTimeout: 60_000 },
    });
    await new Promise<void>((resolve, reject) => {
        connection.on('connect', (error) => (error ? reject(error) : resolve()));
        connection.connect();
    });

    type Column = { colName: string; type: { name: string }; scale?: number; dataLength?: number };
    const value = (raw: unknown, column: Column): unknown => {
        if (raw === null || raw === undefined) return null;
        const type = column.type.name;
        if (raw instanceof Date) {
            const nanos = Math.round(((raw as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0) * 1e7);
            const text = `${raw.toISOString().slice(0, 23).replace('T', ' ')}${String(nanos).padStart(4, '0')}`;
            if (type === 'Date') return text.slice(0, 10);
            if (type === 'Time') return time(text.slice(11));
            return type === 'DateTimeOffset' ? `${time(text)} +00:00` : time(text);
        }
        if (raw instanceof Uint8Array) return new Uint8Array(raw);
        if (/^(Decimal|Numeric)/.test(type)) return Number(raw).toFixed(column.scale ?? 0);
        if (/Money/.test(type)) return Number(raw).toFixed(4);
        return raw;
    };
    const batch = (sql: string): Promise<Outcome> =>
        new Promise((resolve) => {
            const results: Answer[] = [];
            let open: Answer | null = null;
            let columns: Column[] = [];
            const request = new Request(sql, (error) => {
                if (error) {
                    // Several at once come wrapped in one that says nothing.
                    const { message, number } = ((error as Error & { errors?: Error[] }).errors?.[0] ?? error) as Error & { number?: number };
                    resolve({ error: message, code: number === undefined ? null : String(number) });
                } else resolve({ results: results.length ? results : [none()] });
            });
            request.on('columnMetadata', (found) => {
                columns = found as unknown as Column[];
                open = { ...none(), columns: columns.map((c) => c.colName), columnTypes: columns.map((c) => c.type.name), returnsRows: true };
                results.push(open);
            });
            request.on('row', (cells: { value: unknown }[]) => open?.rows.push(cells.map((c, i) => value(c.value, columns[i]))));
            const done = (count: number | undefined) => {
                // Rows and a count together: an OUTPUT clause, or a SELECT, which changed nothing.
                if (open) open.rowsAffected = /\bOUTPUT\b/i.test(sql) ? (count ?? 0) : 0;
                else if (count !== undefined) results.push(none(count));
                open = null;
            };
            request.on('done', done);
            request.on('doneInProc', (count) => open && done(count));
            connection.execSqlBatch(request);
        });
    const quiet = async (sql: string) => {
        const outcome = await batch(sql);
        if ('error' in outcome) throw new Error(outcome.error);
        return outcome.results;
    };
    const depth = async () => Number((await quiet('SELECT @@TRANCOUNT'))[0].rows[0]?.[0]);
    // It needs a `;` where the next word could still belong to the statement, and never minds one.
    const ended = (sql: string) => (/;\s*$/.test(sql) ? sql : `${sql}\n;`);
    return serverOf(
        {
            send: (sql) => batch(ended(sql)),
            explain: async (sql) => {
                await quiet('SET SHOWPLAN_XML ON');
                const plan = await batch(ended(sql));
                await quiet('SET SHOWPLAN_XML OFF');
                return 'error' in plan ? plan : { results: [{ ...none(), columns: ['plan'], columnTypes: ['xml'], rows: plan.results.flatMap((r) => r.rows), returnsRows: true }] };
            },
            begin: async () => void (await quiet('SET XACT_ABORT ON; BEGIN TRANSACTION')),
            commit: async () => void (await quiet('COMMIT; SET XACT_ABORT OFF')),
            rollback: async () => void (await quiet('IF @@TRANCOUNT > 0 ROLLBACK; SET XACT_ABORT OFF')),
            inTransaction: async () => (await depth()) > 0,
            close: async () => connection.close(),
        },
        'mssql',
    );
}

export async function openOracleForTests(url: string, as?: { username: string; password: string }): Promise<TestServer> {
    const at = parseServerUrl(url);
    if (at?.engine !== 'oracle') throw new Error('EVAL_ORACLE_URL is not an Oracle connection string.');
    const { host, port, username, password } = at;
    const rust = await throughRust('oracle', { host, port, username, password, database: at.database, sslMode: at.sslMode ?? SERVERS.oracle.sslMode, ...as });
    if (rust) return rust;
    const oracledb = (await import('oracledb')).default;
    const connection = await oracledb.getConnection({ user: as?.username ?? at.username, password: as?.password ?? at.password, connectString: `${at.host}:${at.port}/${at.database}` });
    // What the app's driver sets on each connection, so dates read the same whatever the server's country.
    await connection.execute(
        "ALTER SESSION SET NLS_NUMERIC_CHARACTERS = '.,' NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
    );
    /** The transaction the caller opened. Without one, each statement is saved as it runs. */
    let open = false;

    type Meta = { name: string; dbTypeName?: string; precision?: number; scale?: number };
    const texts = new Set(['NUMBER', 'CLOB', 'NCLOB', 'ROWID']);
    const fetchTypeHandler = (meta: Meta) => {
        if (meta.dbTypeName === 'BLOB') return { type: oracledb.BUFFER };
        return texts.has(meta.dbTypeName ?? '') ? { type: oracledb.STRING } : undefined;
    };
    const value = (raw: unknown, meta: Meta): unknown => {
        if (raw === null || raw === undefined) return null;
        if (raw instanceof Uint8Array) return new Uint8Array(raw);
        if (raw instanceof Date) {
            // What has no zone comes as this computer's time, what has one as the moment it names.
            if (/TIME ZONE/.test(meta.dbTypeName ?? '')) return `${time(raw.toISOString().slice(0, 23).replace('T', ' '))} +00:00`;
            const local = new Date(raw.getTime() - raw.getTimezoneOffset() * 60_000);
            return time(local.toISOString().slice(0, 23).replace('T', ' '));
        }
        if (/^INTERVAL/.test(meta.dbTypeName ?? '')) {
            const parts = raw as Record<string, number>;
            const two = (n: number) => String(Math.abs(n)).padStart(2, '0');
            const sign = Object.values(parts).some((n) => n < 0) ? '-' : '+';
            if ('years' in parts) return `${sign}${two(parts.years)}-${two(parts.months)}`;
            return `${sign}${two(parts.days)} ${two(parts.hours)}:${two(parts.minutes)}:${two(parts.seconds)}${time(`.${String(Math.abs(parts.fseconds)).padStart(9, '0')}`)}`;
        }
        if (typeof raw !== 'string') return raw;
        // Whole numbers JavaScript holds exactly are numbers; the rest keep every digit as text.
        if (meta.dbTypeName === 'NUMBER') return /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) && !meta.scale ? Number(raw) : raw.replace(/^(-?)\./, '$10.');
        return raw;
    };
    const execute = async (sql: string, autoCommit: boolean): Promise<Outcome> => {
        try {
            const result = await connection.execute(sql, [], { autoCommit, fetchTypeHandler: fetchTypeHandler as never, maxRows: 0 });
            const meta = (result.metaData ?? []) as Meta[];
            if (!result.metaData) return { results: [none(result.rowsAffected ?? 0)] };
            const rows = (result.rows as unknown[][]).map((row) => row.map((cell, i) => value(cell, meta[i])));
            return { results: [{ columns: meta.map((m) => m.name), columnTypes: meta.map((m) => m.dbTypeName ?? ''), rows, returnsRows: true, rowsAffected: 0 }] };
        } catch (error) {
            const { message, code } = error as Error & { code?: string };
            return { error: message.split('\n')[0], code: code ?? null };
        }
    };
    const send = async (sql: string): Promise<Outcome> => {
        const [first, second] = tokenize(sql, 'oracle');
        if (first?.value === 'COMMIT' || first?.value === 'ROLLBACK') {
            const back = await execute(sql, false);
            if (second?.value !== 'TO') open = false;
            return back;
        }
        if (first?.value === 'SET' && second?.value === 'TRANSACTION') open = true;
        return execute(isPlsql(tokenize(sql, 'oracle')) ? `${sql.replace(/;\s*$/, '')};` : sql.replace(/;\s*$/, ''), !open);
    };
    return serverOf(
        {
            send,
            explain: async (sql) => {
                const planned = await execute(`EXPLAIN PLAN SET STATEMENT_ID = 'litedb_test' FOR ${sql}`, false);
                const plan = 'error' in planned ? planned : await execute("SELECT plan_table_output AS plan FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, 'litedb_test'))", false);
                if (!open) await connection.rollback();
                return plan;
            },
            begin: async () => void (open = true),
            commit: async () => {
                await connection.commit();
                open = false;
            },
            rollback: async () => {
                await connection.rollback();
                open = false;
            },
            inTransaction: async () => open,
            close: () => connection.close(),
        },
        'oracle',
    );
}

/** A connection that answers statement by statement, with its own EXPLAIN. */
function plainServer(dialect: 'postgres' | 'mysql', ask: (sql: string) => Promise<Answer>, close: () => Promise<void>): TestServer {
    let open = false;
    const send = async (sql: string): Promise<Outcome> => {
        const [first, second] = tokenize(sql, dialect);
        try {
            const answer = await ask(sql);
            if (first?.value === 'BEGIN') open = true;
            if (first?.value === 'COMMIT' || (first?.value === 'ROLLBACK' && second?.value !== 'TO')) open = false;
            return { results: [answer] };
        } catch (error) {
            const { message, code } = error as Error & { code?: string };
            return { error: message, code: code ?? null };
        }
    };
    const quiet = async (sql: string) => void (await send(sql));
    return serverOf({ send, explain: send, begin: () => quiet('BEGIN'), commit: () => quiet('COMMIT'), rollback: () => quiet('ROLLBACK'), inTransaction: async () => open, close }, dialect);
}

export async function openPostgresForTests(url: string): Promise<TestServer> {
    const { default: pg } = await import('pg');
    const connection = new pg.Client({ connectionString: url });
    await connection.connect();
    return plainServer(
        'postgres',
        async (sql) => {
            const { fields = [], rows = [], rowCount } = await connection.query({ text: sql, rowMode: 'array' });
            return { columns: fields.map((f) => f.name), columnTypes: fields.map(() => ''), rows: rows as unknown[][], returnsRows: fields.length > 0, rowsAffected: fields.length ? 0 : (rowCount ?? 0) };
        },
        () => connection.end(),
    );
}

export async function openMySqlForTests(url: string): Promise<TestServer> {
    const mysql = await import('mysql2/promise');
    const connection = await mysql.createConnection({ uri: url, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
    return plainServer(
        'mysql',
        async (sql) => {
            const [rows, fields] = await connection.query({ sql, rowsAsArray: true });
            if (!Array.isArray(rows)) return none(rows.affectedRows);
            return { columns: fields.map((f) => f.name), columnTypes: fields.map(() => ''), rows: rows as unknown as unknown[][], returnsRows: true, rowsAffected: 0 };
        },
        () => connection.end(),
    );
}
