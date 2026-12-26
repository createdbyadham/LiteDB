// A script of writes on a real server, through the editor's own code: that the
// catalog is read once for all of it, and that Undo still has every row when
// someone else changes the schema while it runs. The commands of the app are
// stood in for; the session's statements go to one connection and the rest to
// another, as in the app.

import type { SqlDialect } from '../schemaTypes';
import { classifyStatement } from '../sqlClassifier';
import { DIALECT_NAMES } from '../sqlDialect';
import { splitStatements } from '../sqlTokenizer';
import { previewImpact } from '../impactPreview';
import type { UndoRecord } from '../undoWrite';
import type { OpenConnection } from './connections';
import { dbRun, type RunOptions } from './native';
import { runScriptWithUndo } from './runWithUndo';
import type { TestServer } from './serverTestDriver';
import { undone } from './serverUndoChecks';
import { readTogether } from './together';
import { undoRefusal, UndoCollector } from './undoCapture';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Server = Exclude<SqlDialect, 'sqlite'>;

const TABLES = ['lc_kid', 'lc_big', 'lc_late', 'lc_log'];
/** What only the catalog is asked for with. */
const CATALOG = { postgres: /pg_get_viewdef/, mysql: /information_schema\.TRIGGERS/, mssql: /sys\.index_columns/, oracle: /all_tab_cols/ };
const TRIGGER: Record<Server, string> = {
    postgres: 'CREATE TRIGGER lc_noted AFTER UPDATE ON lc_late FOR EACH ROW EXECUTE FUNCTION lc_note()',
    mysql: 'CREATE TRIGGER lc_noted AFTER UPDATE ON lc_late FOR EACH ROW INSERT INTO lc_log VALUES (NEW.id, NEW.v)',
    mssql: 'CREATE TRIGGER lc_noted ON lc_late AFTER UPDATE AS INSERT INTO lc_log SELECT id, v FROM inserted',
    oracle: 'CREATE TRIGGER lc_noted AFTER UPDATE ON lc_late FOR EACH ROW BEGIN INSERT INTO lc_log VALUES (:NEW.id, :NEW.v); END;',
};

const dropTable = async (server: TestServer, dialect: Server, table: string) =>
    void (await server.run([dialect === 'oracle' ? `DROP TABLE ${table} CASCADE CONSTRAINTS PURGE` : `DROP TABLE IF EXISTS ${table}${dialect === 'postgres' ? ' CASCADE' : ''}`]));

/** What a run that was stopped halfway left: undoing a procedure needs a copy of every table there is. */
export async function dropScriptTables(server: TestServer, dialect: Server): Promise<void> {
    for (const table of TABLES) await dropTable(server, dialect, table);
}

export async function scriptServerChecks(check: Check, dialect: Server, open: () => Promise<TestServer>): Promise<void> {
    const name = DIALECT_NAMES[dialect];
    process.stdout.write(`\nA script of writes, and someone else at work, ${name}\n`);
    const [session, pool, other] = [await open(), await open(), await open()];
    const dropTrigger = () => other.rows(`DROP TRIGGER lc_noted${dialect === 'postgres' ? ' ON lc_late' : ''}`);
    const digits = `(${Array.from({ length: 10 }, (_, d) => `SELECT ${d} AS d${dialect === 'oracle' ? ' FROM dual' : ''}`).join(' UNION ALL ')})`;
    const seed = async () => {
        // The large one takes a while to fill, and most cases leave it as it was.
        const big = await other.run(['SELECT COUNT(*), SUM(ABS(v)), MAX(id) FROM lc_big']);
        const same = !big.errors.length && big.results[0].rows[0].map(String).join() === '6000,0,6000';
        for (const table of TABLES) if (!same || table !== 'lc_big') await dropTable(other, dialect, table);
        const [create, fill, ...rest] = [
            'CREATE TABLE lc_big (id INT PRIMARY KEY, v INT)',
            `INSERT INTO lc_big SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 1, 0 FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e WHERE e.d < 6`,
            'CREATE TABLE lc_late (id INT PRIMARY KEY, v INT, extra INT)',
            ...[1, 2, 3].map((i) => `INSERT INTO lc_late VALUES (${i}, 0, 7)`),
            'CREATE TABLE lc_log (id INT, v INT)',
        ];
        for (const sql of same ? rest : [create, fill, ...rest]) await other.rows(sql);
        if (dialect === 'postgres') await other.rows('CREATE OR REPLACE FUNCTION lc_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO lc_log VALUES (NEW.id, NEW.v); RETURN NULL; END $$');
    };
    /** Oracle notes a change to the second. Right after one it reads the catalog again, to be safe. */
    const settled = () => new Promise((done) => setTimeout(done, dialect === 'oracle' ? 3100 : 0));
    /** A change by someone else, and the second it was made in over: a run that begins within it cannot tell it from a later one, and is taken back once more. */
    const changes = async (...sqls: string[]) => {
        for (const sql of sqls) await other.rows(sql);
        if (dialect === 'oracle') await new Promise((done) => setTimeout(done, 1100));
    };
    const look = async (tables = TABLES.slice(1)) => JSON.stringify(await Promise.all(tables.map(async (t) => (await other.rows(`SELECT * FROM ${t} WHERE v <> 0 OR ${t === 'lc_big' ? 'id > 6000' : '1 = 1'} ORDER BY 1, 2`)).map((r) => r.map(String)))));

    const globals = globalThis as unknown as Record<string, unknown>;
    const before = { window: globals.window, internals: globals.__TAURI_INTERNALS__ };
    const files = new Map<string, string>();
    let asked: string[] = [];
    /** Runs right before a call that has this in it. */
    let meanwhile: { at: RegExp; work(time: number): Promise<unknown>; times: number } | null = null;
    globals.window ??= globalThis;
    globals.__TAURI_INTERNALS__ = {
        invoke: async (command: string, args: unknown, options?: { headers: Record<string, string> }) => {
            if (command === 'db_run') {
                const { statements, options: how } = args as { statements: string[]; options?: RunOptions };
                asked.push(...statements);
                if (meanwhile && statements.some((s) => meanwhile?.at.test(s))) await meanwhile.work(++meanwhile.times);
                return (how?.session && !how.readOnly ? session : pool).run(statements, how ?? {});
            }
            if (command === 'plugin:fs|write_text_file') files.set(decodeURIComponent(options?.headers.path ?? ''), new TextDecoder().decode(args as Uint8Array));
            return null;
        },
    };
    let client = { id: 'script' };
    const run = async (sqls: string[], { transaction = true, at, work, maxChanges, preview = false }: { transaction?: boolean; at?: RegExp; work?(time: number): Promise<unknown>; maxChanges?: (number | null)[]; preview?: boolean } = {}) => {
        const conn = { id: 'script', client, dialect, inTransaction: false } as unknown as OpenConnection;
        // As the editor takes a script apart.
        const statements = sqls.flatMap((sql) => splitStatements(sql, dialect)).map((s) => classifyStatement(s.sql, dialect));
        files.clear();
        const refusal = preview ? await undoRefusal(conn, statements) : null;
        asked = [];
        meanwhile = at && work ? { at, work, times: 0 } : null;
        const undo = new UndoCollector(conn, { session: true, inTransaction: false });
        const response = await runScriptWithUndo({ execute: (s, o) => dbRun('script', s, o) }, statements, statements.map((s) => s.kind !== 'read'), { transaction, base: { session: true, maxRows: 1000 }, stopAtLimit: true, inTransaction: false, maxChanges }, undo);
        const tries = meanwhile?.times ?? 0;
        meanwhile = null;
        const notes = undo.notesFor(statements);
        const records = statements.map((s) => {
            const link = notes.get(s)?.link;
            return link ? (JSON.parse(files.get(`audit/${link}`) ?? 'null') as UndoRecord | null) : null;
        });
        return { response, records, tries, refusal, reasons: statements.map((s) => notes.get(s)?.reason ?? null), said: response.errors.map((e) => `${e.statement}: ${e.message}`).join('; ') };
    };
    /** Last one first, as someone would. */
    const undoAll = async (records: (UndoRecord | null)[]) => {
        for (const record of [...records].reverse()) if (record) await undone(other, record);
    };
    const updates = (n: number) => Array.from({ length: n }, (_, i) => `UPDATE lc_big SET v = ${i + 1} WHERE id = ${i + 1}`);
    const script = [...updates(3), 'UPDATE lc_late SET v = 4 WHERE id = 1'];
    const third = /UPDATE lc_big SET v = 3/;
    const tablesOf = (record: UndoRecord | null) => (record?.change?.tables ?? []).map((t) => t.name.toLowerCase()).join();

    /** A case of its own, on the tables as they were. */
    const part = async (label: string, work: () => Promise<[boolean, string]>) => {
        try {
            await seed();
            client = { id: 'script' };
            const [ok, detail] = await work();
            check(`${name}: ${label}`, ok, detail);
        } catch (error) {
            check(`${name}: ${label}`, false, error instanceof Error ? error.message : String(error));
            await session.run(['ROLLBACK']);
        }
    };

    try {
        await part('a longer script reads the catalog no more often, and all of it is undone', async () => {
            const start = await look();
            await settled();
            const catalogs = async (n: number) => {
                const { response, records, said } = await run(updates(n));
                if (response.errors.length || records.some((r) => !r)) throw new Error(`${said} ${records.filter(Boolean).length} of ${n} saved`);
                const count = asked.filter((sql) => CATALOG[dialect].test(sql)).length;
                await undoAll(records);
                return count;
            };
            const [few, many] = [await catalogs(3), await catalogs(12)];
            return [many <= few && few <= 2 && (await look()) === start, `${few} for 3, ${many} for 12; ${await look()}`];
        });
        await part('someone adds a trigger to a table the script has yet to write: what it writes is undone too', async () => {
            const start = await look();
            const { response, records, tries, said } = await run(script, { at: third, work: async (time) => time === 1 && changes(TRIGGER[dialect]) });
            const did = await look();
            const during = tablesOf(records[3]);
            // SQL Server switches the trigger off while it undoes, so it has to be there.
            if (dialect !== 'mssql') await dropTrigger();
            await undoAll(records);
            return [!response.errors.length && tries === 2 && /lc_log/.test(during) && did !== start && (await look()) === start, `${tries} tries; ${said}; ${during}; ${did}; ${await look()}`];
        });
        await part('and a cascade', async () => {
            const start = await look();
            const { response, records, tries, said } = await run([...updates(3), 'DELETE FROM lc_late WHERE id = 2'], {
                at: third,
                work: async (time) =>
                    time === 1 && changes('CREATE TABLE lc_kid (id INT PRIMARY KEY, v INT, late INT, FOREIGN KEY (late) REFERENCES lc_late (id) ON DELETE CASCADE)', 'INSERT INTO lc_kid VALUES (1, 1, 2)'),
            });
            await undoAll(records);
            const kids = (await other.rows('SELECT COUNT(*) FROM lc_kid'))[0][0];
            return [!response.errors.length && tries === 2 && Number(kids) === 1 && (await look()) === start, `${tries} tries; ${said}; ${kids} rows; ${tablesOf(records[3])}`];
        });
        await part('a column it was going to keep is dropped meanwhile: the script still runs', async () => {
            const { response, records, tries, said } = await run(script, { at: third, work: async (time) => time === 1 && changes('ALTER TABLE lc_late DROP COLUMN extra') });
            await undoAll(records);
            return [!response.errors.length && tries === 2 && Number((await other.rows('SELECT COUNT(*) FROM lc_late WHERE v = 0'))[0][0]) === 3, `${tries} tries; ${said}`];
        });
        await part('a schema that changes every time: the third time it goes on, reading as it goes', async () => {
            const { response, records, tries, said } = await run(script, { at: third, work: (time) => (time % 2 ? other.rows(TRIGGER[dialect]) : dropTrigger()) });
            // MySQL shows a transaction the catalog as it was when that began, so there the last trigger is not seen.
            return [!response.errors.length && tries === 3 && (dialect === 'mysql' || /lc_log/.test(tablesOf(records[3]))) && Number((await other.rows('SELECT COUNT(*) FROM lc_big WHERE v <> 0'))[0][0]) === 3, `${tries} tries; ${said}; ${tablesOf(records[3])}`];
        });
        await part('a statement that fails takes the script back, once, and says which', async () => {
            const start = await look();
            await settled();
            const { response, records, tries } = await run([...updates(3), 'UPDATE lc_late SET v = 1 / 0 WHERE nope = 1', ...updates(1)], { at: third, work: async () => undefined });
            return [response.rolledBack && response.errors[0]?.statement === 3 && !response.inTransaction && tries === 1 && records.every((r) => !r) && (await look()) === start, `${tries} tries; ${JSON.stringify(response.errors)}`];
        });
        await part('more rows than were approved are rolled back', async () => {
            const start = await look();
            const alone = await run(['UPDATE lc_big SET v = 9 WHERE id <= 3'], { transaction: false, maxChanges: [2] });
            const inScript = await run([...updates(2), 'UPDATE lc_big SET v = 9 WHERE id <= 3'], { maxChanges: [null, null, 2] });
            const enough = await run(['UPDATE lc_big SET v = 9 WHERE id <= 3'], { transaction: false, maxChanges: [3] });
            const did = await look();
            await undoAll(enough.records);
            return [[alone, inScript].every((r) => r.response.errors[0]?.code === 'TooManyChanges') && !enough.response.errors.length && did !== start && (await look()) === start, `${alone.said} | ${inScript.said} | ${enough.said}`];
        });
        await part('one write alone, and two without a transaction where the second fails', async () => {
            const start = await look();
            const one = await run(['UPDATE lc_big SET v = 5 WHERE id = 5'], { transaction: false, preview: true });
            const two = await run(['DELETE FROM lc_big WHERE id = 6', 'UPDATE lc_big SET nope = 1 WHERE id = 7'], { transaction: false });
            const did = await look();
            await undoAll([...one.records, ...two.records]);
            return [!one.said && one.refusal === null && two.response.errors[0]?.statement === 1 && two.records[0] !== null && did !== start && (await look()) === start && Number((await other.rows('SELECT COUNT(*) FROM lc_big'))[0][0]) === 6000, `${one.said}; ${two.said}; ${one.refusal}`];
        });
        await part('a trigger made between the check and the run', async () => {
            const start = await look();
            const conn = { id: 'script', client, dialect, inTransaction: false } as unknown as OpenConnection;
            const statement = classifyStatement('UPDATE lc_late SET v = 4 WHERE id = 1', dialect);
            await undoRefusal(conn, [statement]);
            await other.rows(TRIGGER[dialect]);
            const { records, said } = await run([statement.sql], { transaction: false });
            if (dialect !== 'mssql') await dropTrigger();
            await undoAll(records);
            return [!said && /lc_log/.test(tablesOf(records[0])) && (await look()) === start, `${said}; ${tablesOf(records[0])}`];
        });
        await part('comments, blanks and a semicolon at the end of a write', async () => {
            const start = await look();
            const { response, records, said, reasons } = await run(['UPDATE lc_big SET v = 1 WHERE id = 1 -- the first', 'UPDATE lc_big\nSET v = 2 /* the\nsecond */\nWHERE id = 2', '  /* x */ DELETE FROM lc_big WHERE id = 3  ']);
            const counts = response.results.filter((r) => !r.returnsRows).map((r) => r.rowsAffected).join();
            await undoAll(records);
            return [!response.errors.length && records.every(Boolean) && counts === '1,1,1' && (await look()) === start, `${said}; ${counts}; ${records.map(Boolean).join()}; ${reasons.join()}; ${await look()}`];
        });
        if (dialect === 'mysql') {
            await part('a row that someone else added since the script began is not taken for its own', async () => {
                const { response, records, reasons } = await run([...updates(3), 'UPDATE lc_big SET v = 4 WHERE id = 7001'], { at: third, work: () => other.rows('INSERT INTO lc_big VALUES (7001, 77)') });
                return [!response.errors.length && records[3] === null && /Someone else added/.test(reasons[3] ?? ''), `${reasons[3]} ${JSON.stringify(records[3])?.slice(0, 200)}`];
            });
        }
        await part('the preview says of each statement of a script what it says of it alone', async () => {
            const statements = [...updates(5), 'UPDATE lc_big SET v = 1 WHERE nope = 1', 'UPDATE lc_big SET v = 1 WHERE id < 50', 'DELETE FROM lc_late', "INSERT INTO lc_late VALUES (9, 9, 9)", 'UPDATE lc_nowhere SET v = 1 WHERE id = 1', 'UPDATE lc_late SET v = 2 WHERE id = 2 -- last'].map((sql) => classifyStatement(sql, dialect));
            const alone = async (sql: string) => {
                const { results, errors } = await dbRun('script', [sql], { readOnly: true });
                if (errors.length) throw new Error(errors[0].message);
                return results[results.length - 1]?.rows ?? [];
            };
            const together = readTogether('script', dialect);
            // A plan's own name and time differ each time.
            const text = (value: unknown) => JSON.stringify(value, (key, v) => (key === 'statement' ? undefined : v)).replace(/litedb_\w+|Plan hash value: \d+/g, '');
            const [one, all] = [(await previewImpact(statements, dialect, alone)).map(text), (await previewImpact(statements, dialect, async (sql) => (await together(sql))?.rows ?? [], true)).map(text)];
            const off = one.findIndex((x, i) => x !== all[i]);
            return [one.length === statements.length && off === -1 && one.some((x) => /nope/i.test(x)), `${off}: ${one[off]?.slice(0, 500)} | ${all[off]?.slice(0, 500)}`];
        });
    } finally {
        await dropScriptTables(other, dialect);
        if (dialect === 'postgres') await other.run(['DROP FUNCTION IF EXISTS lc_note()']);
        await Promise.all([session, pool, other].map((s) => s.close()));
        globals.window = before.window;
        globals.__TAURI_INTERNALS__ = before.internals;
        if (before.window === undefined) delete globals.window;
        if (before.internals === undefined) delete globals.__TAURI_INTERNALS__;
    }
}
