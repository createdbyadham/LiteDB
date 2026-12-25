// SQL Server and Oracle for the self-tests, answering as the app's Rust
// drivers do (src-tauri/src/db/mssql.rs, oracle.rs), through the drivers their
// makers publish for Node. The TypeScript around the database is what these
// tests are about; the Rust drivers have tests of their own.
//
// Named by EVAL_MSSQL_URL and EVAL_ORACLE_URL, in any form the connection
// dialog reads: mssql://sa:pw@localhost:1433/master, oracle://me:pw@localhost:1521/FREEPDB1.

import { isPlsql } from '../plsql';
import { tokenize } from '../sqlTokenizer';
import type { RunError, RunOptions, RunResponse, StatementResult } from './native';
import { parseServerUrl } from './serverUrls';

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
function explained(sql: string, dialect: 'mssql' | 'oracle'): string | null {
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

function serverOf(session: Session, dialect: 'mssql' | 'oracle'): TestServer {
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
    return {
        run,
        rows: async (sql) => {
            const { results, errors } = await run([sql]);
            if (errors.length) throw new Error(errors[0].message);
            return results[results.length - 1]?.rows ?? [];
        },
        close: () => session.close(),
    };
}

/** `2026-01-02 03:04:05.5`: no zeros at the end that say nothing. */
const time = (text: string) => text.replace(/(\.\d*?)0+(?=$| )/, '$1').replace(/\.(?=$| )/, '');

export async function openMsSqlForTests(url: string, database?: string): Promise<TestServer> {
    const at = parseServerUrl(url);
    if (at?.engine !== 'mssql') throw new Error('EVAL_MSSQL_URL is not a SQL Server connection string.');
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
