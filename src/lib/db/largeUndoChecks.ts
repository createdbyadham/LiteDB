// Undo where LiteDB cannot look at everything: rows whose key changes in a
// table too large to picture whole, and a database with more columns than one
// read used to bring back. In both, a write was called undoable and was not.
//
// Every case is either put back exactly, or refused with a reason. SQLite
// always runs (node:sqlite). MySQL and MariaDB need EVAL_MYSQL_URL, Postgres
// EVAL_POSTGRES_URL.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../../mcp/src/config';
import { openDatabase, type Database } from '../../../mcp/src/db';
import { prepareUndoFor, runPictured } from '../../../mcp/src/undoCapture';
import { classifyStatement } from '../sqlClassifier';
import { currentStateQueries, parseUndo, planChangeFrom, planUndo, redoRecord, serializeUndo, undoSteps, type UndoPlan, type UndoRecord } from '../undoWrite';
import type { OpenConnection } from './connections';
import { dbRun, type RunOptions } from './native';
import { runScriptWithUndo } from './runWithUndo';
import { runOn } from './scriptCallChecks';
import { undoRefusal, UndoCollector } from './undoCapture';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Dialect = 'sqlite' | 'postgres' | 'mysql';

interface Engine {
    label: string;
    dialect: Dialect;
    db: Database;
    exec(sql: string): Promise<unknown[][]>;
}

const TABLES = ['lu_line', 'lu_child', 'lu_big', 'lu_two', 'lu_moody', 'lu_staff', 'lu_round'];
const ROWS = 6000;

function seed(dialect: Dialect): string[] {
    const numbers =
        dialect === 'postgres'
            ? `SELECT i FROM generate_series(1, ${ROWS}) AS s(i)`
            : `SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 1 AS i FROM ${['a', 'b', 'c', 'e'].map((x) => `(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9) ${x}`).join(' CROSS JOIN ')} WHERE a.d + 10 * b.d + 100 * c.d + 1000 * e.d < ${ROWS}`;
    const fill = (table: string, columns: string) => `INSERT INTO ${table} SELECT ${columns} FROM (${numbers}) AS n`;
    return [
        'CREATE TABLE lu_big (id INTEGER PRIMARY KEY, v INTEGER, t VARCHAR(20))',
        fill('lu_big', dialect === 'mysql' ? "i, i, CONCAT('t', i)" : "i, i, 't' || i"),
        'CREATE TABLE lu_child (id INTEGER PRIMARY KEY, big INTEGER, FOREIGN KEY (big) REFERENCES lu_big (id) ON UPDATE CASCADE)',
        fill('lu_child', 'i, i'),
        'CREATE TABLE lu_two (a INTEGER, b VARCHAR(20), v INTEGER, PRIMARY KEY (a, b), UNIQUE (a))',
        fill('lu_two', dialect === 'mysql' ? "i, CONCAT('b', i), i" : "i, 'b' || i, i"),
        // Its own key goes along when the key it refers to changes.
        'CREATE TABLE lu_line (big INTEGER, n INTEGER, v INTEGER, PRIMARY KEY (big, n), FOREIGN KEY (big) REFERENCES lu_two (a) ON UPDATE CASCADE)',
        fill('lu_line', 'i, 1, i'),
        'CREATE TABLE lu_moody (id INTEGER PRIMARY KEY, v INTEGER)',
        fill('lu_moody', 'i, i'),
        // MySQL does not let a row change what others of its own table refer to.
        `CREATE TABLE lu_staff (id INTEGER PRIMARY KEY, boss INTEGER${dialect === 'mysql' ? '' : ', FOREIGN KEY (boss) REFERENCES lu_staff (id) ON UPDATE CASCADE'})`,
        fill('lu_staff', 'i, CASE WHEN i > 1 THEN 1 END'),
        `CREATE TABLE lu_round (id INTEGER, v INTEGER, PRIMARY KEY (id)${dialect === 'postgres' ? ' DEFERRABLE' : ''})`,
        fill('lu_round', 'i, i'),
    ];
}

/** A trigger that gives a row another key than the statement asks for. SQLite's cannot. */
const MOODY: Record<Dialect, string[]> = {
    sqlite: [],
    postgres: [
        'CREATE OR REPLACE FUNCTION lu_moody_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.id := NEW.id + 7; RETURN NEW; END $$',
        'CREATE TRIGGER lu_moody_key BEFORE UPDATE ON lu_moody FOR EACH ROW EXECUTE FUNCTION lu_moody_key()',
    ],
    mysql: ['CREATE TRIGGER lu_moody_key BEFORE UPDATE ON lu_moody FOR EACH ROW SET NEW.id = NEW.id + 7'],
};

/** Every row, a line of text per table. */
async function pictures(e: Engine): Promise<string[]> {
    const out: string[] = [];
    for (const table of TABLES) out.push(JSON.stringify((await e.exec(`SELECT * FROM ${table} ORDER BY 1, 2`)).map((r) => r.map(String))));
    return out;
}
const picture = async (e: Engine) => (await pictures(e)).join('\n');

/** Foreign keys not looked at, and back. */
const UNCHECKED: Record<Dialect, [string, string]> = {
    sqlite: ['PRAGMA foreign_keys = OFF', 'PRAGMA foreign_keys = ON'],
    postgres: ['SET session_replication_role = replica', 'SET session_replication_role = origin'],
    mysql: ['SET FOREIGN_KEY_CHECKS = 0', 'SET FOREIGN_KEY_CHECKS = 1'],
};

/** Run a write the way the app runs one, and say what was kept of it. `told` is the reason given before it ran. */
async function changed(e: Engine, ...sql: string[]): Promise<{ record: UndoRecord | null; told: string | null; after: string | null }> {
    const statement = sql.map((one) => classifyStatement(one, e.dialect));
    let record: UndoRecord | null = null;
    const write = async (r: UndoRecord) => {
        // As the file has it.
        record = parseUndo(serializeUndo(r));
        return r.id;
    };
    const { undo, reason } = await prepareUndoFor(e.db, statement, 'live', write, { around: true });
    if (undo?.around) await runPictured(e.db, undo.around, sql);
    else {
        for (const one of sql) await e.db.write(one);
        await undo?.save();
    }
    return { record, told: reason, after: undo?.reason?.() ?? null };
}

async function undone(e: Engine, record: UndoRecord): Promise<UndoPlan> {
    const read = async (sql: string) => ({ rows: await e.exec(sql) });
    const current: unknown[][] = [];
    if (record.kind !== 'change') for (const sql of currentStateQueries(record)) current.push(...(await e.exec(sql)));
    const plan = record.kind === 'change' ? await planChangeFrom(record, read) : planUndo(record, current);
    if (plan.reason || plan.skipped) throw new Error(plan.reason ?? `${plan.skipped} rows were left as they are`);
    const { steps } = undoSteps(record, plan);
    for (const step of steps) {
        if (step.transaction) await e.exec('BEGIN');
        for (const sql of step.statements) await e.exec(sql);
        if (step.transaction) await e.exec('COMMIT');
    }
    return plan;
}

async function keyChecks(check: Check, e: Engine): Promise<void> {
    process.stdout.write(`\nUndo of changed keys in large tables, ${e.label}\n`);
    const clear = async () => {
        for (const table of TABLES.flatMap((t) => [t, `${t}_0`])) await e.exec(`DROP TABLE IF EXISTS ${table}${e.dialect === 'postgres' ? ' CASCADE' : ''}`);
    };
    await clear();
    for (const sql of [...seed(e.dialect), ...MOODY[e.dialect]]) await e.exec(sql);
    for (const table of TABLES) await e.exec(`CREATE TABLE ${table}_0 AS SELECT * FROM ${table}`);
    const first = await pictures(e);
    const start = first.join('\n');
    /** What one case leaves behind is not to decide the next. */
    const again = async () => {
        const now = await pictures(e);
        if (now.join('\n') === start) return;
        await e.exec(UNCHECKED[e.dialect][0]);
        for (const [i, table] of TABLES.entries()) {
            if (now[i] === first[i]) continue;
            await e.exec(`DELETE FROM ${table}`);
            await e.exec(`INSERT INTO ${table} SELECT * FROM ${table}_0`);
        }
        await e.exec(UNCHECKED[e.dialect][1]);
        if ((await picture(e)) !== start) throw new Error('the tables are not as they were');
    };

    /** Postgres checks each key as it goes, so keys can only move by one when it comes to the rows in order. */
    const inOrder = async () => {
        if (e.dialect === 'postgres') await e.exec('CLUSTER lu_big USING lu_big_pkey');
    };
    /** Put back exactly. */
    const back = async (name: string, sql: string) => {
        let detail = '';
        let ok = false;
        try {
            const { record, told, after } = await changed(e, sql).catch((error) => {
                throw new Error(`the change itself failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            detail = told ?? after ?? '';
            const during = await picture(e);
            if (record) await undone(e, record);
            const now = await picture(e);
            ok = record !== null && during !== start && now === start;
            if (record && !ok) detail = `${detail} ${during === start ? 'nothing changed' : 'not as it was'}`.trim();
        } catch (error) {
            await e.exec('ROLLBACK').catch(() => undefined);
            detail = error instanceof Error ? error.message : String(error);
        }
        check(`${e.label} undone: ${name}`, ok, detail);
        await again();
    };
    /** Not saved, and said so: `when` it was known. */
    const refused = async (name: string, sql: string, when: 'before' | 'after' = 'before') => {
        const { record, told, after } = await changed(e, sql);
        const reason = when === 'before' ? told : after;
        // What an undo that was saved all the same would leave.
        const left = record ? await undone(e, record).then(async () => ((await picture(e)) === start ? 'puts it back' : `leaves ${JSON.stringify(await e.exec('SELECT COUNT(*) FROM lu_big'))} rows of ${ROWS}`), String) : '';
        check(`${e.label} refused ${when} it runs: ${name}`, record === null && /key/.test(reason ?? '') && !/too many/.test(reason ?? ''), record ? `saved as ${(record as UndoRecord).kind}, and undo ${left}` : `before: ${told}; after: ${after}`);
        await again();
    };

    await back('one row given another key', 'UPDATE lu_big SET id = 30001 WHERE id = 30');
    await back('a key and a value', "UPDATE lu_big SET t = 'new', id = 30001 WHERE id = 30");
    await back('a key worked out from the old one, for 300 rows', 'UPDATE lu_big SET id = id + 100000 WHERE id <= 300');
    await back('a key written as text', "UPDATE lu_big SET id = '30002' WHERE id = 31");
    await back('a table with another name in the statement', `UPDATE lu_big ${e.dialect === 'mysql' ? '' : 'AS '}x SET id = x.id + 200000 WHERE x.v = 32`);
    await back('keys given by a CASE', 'UPDATE lu_big SET id = CASE id WHEN 5999 THEN 50000 ELSE 50001 END WHERE id IN (5999, 6000)');
    // Each takes the key the one before it had.
    await inOrder();
    await back('keys that all move by one', 'UPDATE lu_big SET id = id - 1 WHERE id <= 5');
    await inOrder();
    await back('keys that all move by one, and a value', "UPDATE lu_big SET id = id - 1, t = 'moved' WHERE id <= 5");
    // Only a key checked at the end can go in a circle.
    if (e.dialect === 'postgres') await back('two rows that swap keys', 'UPDATE lu_round SET id = 9 - id WHERE id IN (4, 5)');
    await back('part of a key of two columns', "UPDATE lu_two SET b = 'moved' WHERE a = 7");

    const random = e.dialect === 'mysql' ? 'FLOOR(RAND() * 1000)' : e.dialect === 'postgres' ? 'floor(random() * 1000)::int' : 'abs(random() % 1000)';
    await refused('a random key', `UPDATE lu_big SET id = 700000 + ${random} WHERE id = 34`);
    await refused('a key looked up in another table', 'UPDATE lu_big SET id = 800000 + (SELECT COUNT(*) FROM lu_two) WHERE id = 35');
    if (e.dialect !== 'mysql') {
        await refused('a key set together with a value', 'UPDATE lu_big SET (id, v) = (30003, 36) WHERE id = 36');
        await refused('an upsert that changes the key', "INSERT INTO lu_big (id, v, t) VALUES (37, 0, 'x') ON CONFLICT (id) DO UPDATE SET id = 30004");
    } else {
        // MySQL sets one column after the other, and the second sees the first.
        await refused('a key worked out from a value just set', 'UPDATE lu_big SET v = 90000, id = v + 1 WHERE id = 36');
        await refused('an upsert that changes the key', "INSERT INTO lu_big (id, v, t) VALUES (37, 0, 'x') ON DUPLICATE KEY UPDATE id = 30004");
    }
    if (e.dialect === 'sqlite') await back('the key by its other name, rowid', 'UPDATE lu_big SET rowid = 30005 WHERE id = 38');
    else await refused('a trigger that gives it another key than asked for', 'UPDATE lu_moody SET id = 40000 WHERE id = 39', 'after');
    // In SQLite such a key is not what a row is found by.
    if (e.dialect === 'sqlite') await back('rows elsewhere whose own key goes along', 'UPDATE lu_two SET a = 60000 WHERE a = 40');
    else await refused('rows elsewhere whose own key goes along', 'UPDATE lu_two SET a = 60000 WHERE a = 40');
    if (e.dialect !== 'mysql') await refused('a key that other rows of the same table refer to', 'UPDATE lu_staff SET id = 60000 WHERE id = 1');
    // As programs that write every column back have it.
    await back('a key set to what it was, with rows that depend on it', "UPDATE lu_two SET a = 41, b = 'other', v = 0 WHERE a = 41");
    const same = e.dialect === 'mysql' ? 'ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id), t = VALUES(t)' : 'ON CONFLICT (id) DO UPDATE SET id = excluded.id, t = excluded.t';
    await back('an upsert that writes the key it found', `INSERT INTO lu_big (id, v, t) VALUES (43, 0, 'again') ${same}`);

    // Undone, done again, and undone again.
    for (const [name, sql] of [
        ['a changed key', "UPDATE lu_big SET id = 30006, t = 'twice' WHERE id = 44"],
        ['a move by one', 'UPDATE lu_big SET id = id - 1 WHERE id <= 5'],
    ]) {
        await inOrder();
        const redone = await changed(e, sql);
        const during = await picture(e);
        const redo = redone.record && redoRecord(redone.record, await undone(e, redone.record), 'redo', 'undo');
        const between = await picture(e);
        const second = redo ? await undone(e, redo) : null;
        const twice = await picture(e);
        if (redo && second) await undone(e, redoRecord(redo, second, 'undo', 'redo') as UndoRecord);
        check(`${e.label} ${name} can be undone, done again and undone again`, during !== start && between === start && twice === during && (await picture(e)) === start);
        await again();
    }
    // Someone else has the old key by now: their row stays.
    const taken = await changed(e, 'UPDATE lu_big SET id = 30007, v = 0 WHERE id = 45');
    await e.exec("INSERT INTO lu_big (id, v, t) VALUES (45, 1, 'theirs')");
    const said = taken.record ? await undone(e, taken.record).then(() => 'undone', String) : 'not saved';
    const both = (await e.exec('SELECT id, t FROM lu_big WHERE id IN (45, 30007) ORDER BY id')).map((r) => r.map(String).join(' ')).join(', ');
    check(`${e.label} a key someone else took since is left to them`, both === '45 theirs, 30007 t45' && /left as they are/.test(said), `${both}; ${said}`);
    await e.exec('DELETE FROM lu_big WHERE id = 45');
    await again();
    // The same with a key that is needed first: none of the others can go back either.
    await inOrder();
    const row = await changed(e, 'UPDATE lu_big SET id = id - 1 WHERE id <= 5');
    await e.exec("INSERT INTO lu_big (id, v, t) VALUES (5, 9, 'theirs')");
    const with5 = await picture(e);
    const left = row.record ? await undone(e, row.record).then(() => 'undone', String) : 'not saved';
    check(`${e.label} ...and so are the rows that would have to move after it`, (await picture(e)) === with5 && /left as they are/.test(left), left);
    await again();
    await back('no key at all', 'UPDATE lu_big SET v = v + 1 WHERE id IN (41, 42)');
    await clear();
}

/** Through the app's own reader, which is where the list was cut off. */
async function columnChecks(check: Check): Promise<void> {
    process.stdout.write('\nUndo in a database with many columns\n');
    const globals = globalThis as unknown as Record<string, unknown>;
    const before = { window: globals.window, internals: globals.__TAURI_INTERNALS__ };
    const db = new DatabaseSync(':memory:');
    const files = new Map<string, string>();
    /** What the database holds beyond what a call may bring back, whatever that is. */
    let most = Infinity;
    globals.window ??= globalThis;
    globals.__TAURI_INTERNALS__ = {
        invoke: async (command: string, args: unknown, options?: { headers: Record<string, string> }) => {
            if (command === 'db_run') {
                const { statements, options: run } = args as { statements: string[]; options?: RunOptions };
                return runOn(db, statements, { ...run, maxRows: Math.min(run?.maxRows ?? Infinity, most) });
            }
            if (command === 'plugin:fs|write_text_file') files.set(decodeURIComponent(options?.headers.path ?? ''), new TextDecoder().decode(args as Uint8Array));
            return null;
        },
    };
    try {
        db.exec('BEGIN');
        const columns = Array.from({ length: 11 }, (_, i) => `c${i} INT`).join(', ');
        for (let i = 0; i < 900; i++) db.exec(`CREATE TABLE m${i} (id INTEGER PRIMARY KEY, ${columns})`);
        db.exec('CREATE TABLE zlast (id INTEGER PRIMARY KEY, v INT)');
        db.exec('INSERT INTO zlast VALUES (1, 1), (2, 2)');
        db.exec('COMMIT');
        const conn = { id: 'many', client: { id: 'many' }, dialect: 'sqlite', inTransaction: false } as unknown as OpenConnection;
        const script = async (sqls: string[]) => {
            files.clear();
            const statements = sqls.map((sql) => classifyStatement(sql, 'sqlite'));
            const refusal = await undoRefusal(conn, statements);
            const undo = new UndoCollector(conn, { session: true, inTransaction: false });
            await runScriptWithUndo({ execute: (s, o) => dbRun('many', s, o) }, statements, statements.map(() => true), { transaction: sqls.length > 1, base: { session: true, maxRows: 1000 }, stopAtLimit: true, inTransaction: false }, undo);
            const notes = undo.notesFor(statements);
            return { refusal, notes: statements.map((s) => notes.get(s)), records: statements.map((s) => parseUndo(files.get(`audit/${notes.get(s)?.link}`) ?? '')) };
        };
        const rows = () => JSON.stringify(db.prepare('SELECT * FROM zlast ORDER BY id').all());
        const start = rows();
        const putBack = async (records: (UndoRecord | null)[]) => {
            for (const record of [...records].reverse()) {
                if (!record) continue;
                const plan = await planChangeFrom(record, async (sql) => ({ rows: runOn(db, [sql], {}).results[0]?.rows ?? [] }));
                for (const sql of plan.statements) db.exec(sql);
            }
            return rows();
        };
        for (const sqls of [['UPDATE zlast SET v = 100 WHERE id = 1'], ['UPDATE zlast SET v = 100 WHERE id = 1', 'DELETE FROM zlast WHERE id = 2']]) {
            const { refusal, records } = await script(sqls);
            const kept = records.every((r) => (r?.change?.tables[0]?.columns.length ?? 0) === 2);
            const now = await putBack(records).catch((error) => String(error));
            check(`with 10,802 columns, ${sqls.length === 1 ? 'one write' : 'a script'} is undone`, kept && now === start && refusal === null, `${refusal ?? ''} ${JSON.stringify(records).slice(0, 200)}`);
            db.exec("DELETE FROM zlast; INSERT INTO zlast VALUES (1, 1), (2, 2)");
        }
        most = 5000;
        const cut = await script(['UPDATE zlast SET v = 100 WHERE id = 1']);
        check('a list that is cut off all the same is said to be, before it runs', /columns/.test(cut.refusal ?? '') && cut.records[0] === null, cut.refusal ?? 'nothing said');
        check('and after', /columns/.test(cut.notes[0]?.reason ?? ''), JSON.stringify(cut.notes[0]));
    } finally {
        globals.window = before.window;
        globals.__TAURI_INTERNALS__ = before.internals;
        db.close();
    }
}

/** Rows that go, change or move with others, in tables of every size. */
async function familyChecks(check: Check, e: Engine): Promise<void> {
    process.stdout.write(`\nUndo of what goes along by a foreign key, ${e.label}\n`);
    const own = e.dialect !== 'mysql';
    const digits = '(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)';
    const numbers = `(SELECT a.d + 10 * b.d + 100 * c.d + 1000 * f.d + 1 AS i FROM ${digits} a, ${digits} b, ${digits} c, ${digits} f) n WHERE i <= ${ROWS}`;
    const fill = (table: string, columns: string) => `INSERT INTO ${table} SELECT ${columns} FROM ${numbers}`;
    const refers = (column: string, table: string, rules: string) => `FOREIGN KEY (${column}) REFERENCES ${table} (id) ${rules}`;
    const tables: Record<string, [create: string, ...rows: string[]]> = {
        // 100 leads 101 to 110, 101 leads 111 to 115, and 111 leads 116.
        lf_emp: [`id INTEGER PRIMARY KEY, boss INTEGER, name VARCHAR(20), ${refers('boss', 'lf_emp', 'ON DELETE CASCADE')}`, fill('lf_emp', "i, NULL, 'n'"), 'UPDATE lf_emp SET boss = CASE WHEN id <= 110 THEN 100 WHEN id <= 115 THEN 101 ELSE 111 END WHERE id BETWEEN 101 AND 116'],
        lf_task: [`id INTEGER PRIMARY KEY, emp INTEGER, ${refers('emp', 'lf_emp', 'ON DELETE CASCADE')}`, fill('lf_task', 'i, i')],
        lf_note: [`id INTEGER PRIMARY KEY, emp INTEGER, ${refers('emp', 'lf_emp', 'ON DELETE SET NULL')}`, fill('lf_note', 'i, i')],
        // Those that 200 leads stay, without a lead.
        lf_mate: [`id INTEGER PRIMARY KEY, lead_id INTEGER, ${refers('lead_id', 'lf_mate', 'ON DELETE SET NULL')}`, fill('lf_mate', 'i, NULL'), 'UPDATE lf_mate SET lead_id = CASE WHEN id <= 210 THEN 200 ELSE 201 END WHERE id BETWEEN 201 AND 215'],
        // Each refers to the other: 300 heads department 3, whose 301 heads department 4.
        lf_dept: ['id INTEGER PRIMARY KEY, head INTEGER' + (e.dialect === 'sqlite' ? `, ${refers('head', 'lf_person', 'ON DELETE CASCADE')}` : ''), 'INSERT INTO lf_dept VALUES (3, NULL), (4, NULL), (5, NULL)'],
        lf_person: [
            `id INTEGER PRIMARY KEY, dept INTEGER, ${refers('dept', 'lf_dept', 'ON DELETE CASCADE')}`,
            fill('lf_person', 'i, CASE WHEN i BETWEEN 301 AND 310 THEN 3 WHEN i BETWEEN 311 AND 312 THEN 4 END'),
            ...(e.dialect === 'sqlite' ? [] : [`ALTER TABLE lf_dept ADD ${refers('head', 'lf_person', 'ON DELETE CASCADE')}`]),
            'UPDATE lf_dept SET head = 297 + id WHERE id = 3',
            'UPDATE lf_dept SET head = 297 + id WHERE id = 4',
        ],
        lf_chain: [`id INTEGER PRIMARY KEY, prev INTEGER, ${refers('prev', 'lf_chain', 'ON DELETE CASCADE')}`, fill('lf_chain', 'i, NULL'), 'UPDATE lf_chain SET prev = id - 1 WHERE id > 5000'],
        // Found by a column that is not the key.
        lf_code: [`id INTEGER PRIMARY KEY, code INTEGER UNIQUE, up INTEGER, FOREIGN KEY (up) REFERENCES lf_code (code) ${own ? 'ON UPDATE CASCADE' : ''}`, fill('lf_code', 'i, i + 10000, NULL'), 'UPDATE lf_code SET up = 10400 WHERE id BETWEEN 401 AND 405'],
        lf_p: ['id INTEGER PRIMARY KEY, name VARCHAR(20)', "INSERT INTO lf_p VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e'), (6, 'f')"],
        lf_both: [`id INTEGER PRIMARY KEY, p INTEGER, ${refers('p', 'lf_p', 'ON UPDATE CASCADE ON DELETE CASCADE')}`, 'INSERT INTO lf_both VALUES (1, 1), (2, 2), (3, 3), (4, 4), (11, 1)'],
        lf_upd: [`id INTEGER PRIMARY KEY, p INTEGER, ${refers('p', 'lf_p', 'ON UPDATE CASCADE')}`, 'INSERT INTO lf_upd VALUES (1, 1), (2, 2), (3, 3), (4, NULL)'],
        lf_line: [`p INTEGER, n INTEGER, v INTEGER, PRIMARY KEY (p, n), ${refers('p', 'lf_p', 'ON UPDATE CASCADE ON DELETE CASCADE')}`, 'INSERT INTO lf_line VALUES (1, 1, 10), (1, 2, 20), (4, 1, 30)'],
        // Only the second of three has rows that refer to it.
        lf_q: ['id INTEGER PRIMARY KEY, name VARCHAR(20)', "INSERT INTO lf_q VALUES (1, 'a'), (2, 'b'), (3, 'c'), (9, 'i')"],
        lf_some: [`id INTEGER PRIMARY KEY, q INTEGER, ${refers('q', 'lf_q', 'ON UPDATE CASCADE ON DELETE CASCADE')}`, 'INSERT INTO lf_some VALUES (1, 2), (2, 9)'],
        lf_own: [`id INTEGER PRIMARY KEY, name VARCHAR(20), boss INTEGER, ${refers('boss', 'lf_own', own ? 'ON UPDATE CASCADE ON DELETE CASCADE' : 'ON DELETE CASCADE')}`, "INSERT INTO lf_own VALUES (1, 'a', NULL), (2, 'b', 1), (3, 'c', 1), (4, 'd', 2)"],
    };
    const names = Object.keys(tables);
    const [off, on] = UNCHECKED[e.dialect];
    const clear = async () => {
        await e.exec(off);
        for (const table of names.flatMap((t) => [t, `${t}_0`])) await e.exec(`DROP TABLE IF EXISTS ${table}${e.dialect === 'postgres' ? ' CASCADE' : ''}`);
        await e.exec(on);
    };
    const look = async () => {
        const out: string[] = [];
        for (const table of names) out.push(JSON.stringify((await e.exec(`SELECT * FROM ${table} ORDER BY 1, 2`)).map((r) => r.map(String))));
        return out;
    };
    await clear();
    for (const [table, [columns]] of Object.entries(tables)) await e.exec(`CREATE TABLE ${table} (${columns})`);
    for (const [, ...rows] of Object.values(tables)) for (const sql of rows) await e.exec(sql);
    for (const table of names) await e.exec(`CREATE TABLE ${table}_0 AS SELECT * FROM ${table}`);
    const first = await look();
    const start = first.join('\n');
    const again = async () => {
        const now = await look();
        if (now.join('\n') === start) return;
        await e.exec(off);
        for (const table of names.filter((_, i) => now[i] !== first[i])) await e.exec(`DELETE FROM ${table}`);
        for (const table of names.filter((_, i) => now[i] !== first[i])) await e.exec(`INSERT INTO ${table} SELECT * FROM ${table}_0`);
        await e.exec(on);
        if ((await look()).join('\n') !== start) throw new Error('the tables are not as they were');
    };
    /** `twice`: done again and undone again too. */
    const back = async (name: string, sql: string | string[], twice = false) => {
        let detail = '';
        let ok = false;
        try {
            const { record, told, after } = await changed(e, ...[sql].flat()).catch((error) => {
                throw new Error(`the change itself failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            detail = told ?? after ?? '';
            const during = await look();
            const plan = record && (await undone(e, record));
            const now = await look();
            ok = record !== null && during.join('\n') !== start && now.join('\n') === start;
            if (record && !ok) {
                const count = (text: string) => (JSON.parse(text) as unknown[]).length;
                detail = names.filter((_, i) => now[i] !== first[i]).map((t) => `${t} has ${count(now[names.indexOf(t)])} of ${count(first[names.indexOf(t)])} rows, or others`).join('; ') || 'nothing changed';
            }
            const redo = twice && ok && record && plan ? redoRecord(record, plan, 'redo', 'undo') : null;
            if (redo) {
                const second = await undone(e, redo);
                ok = (await look()).join('\n') === during.join('\n');
                await undone(e, redoRecord(redo, second, 'undo', 'redo') as UndoRecord);
                ok = ok && (await look()).join('\n') === start;
                if (!ok) detail = 'done again it is something else';
            }
        } catch (error) {
            await e.exec('ROLLBACK').catch(() => undefined);
            detail = error instanceof Error ? error.message : String(error);
        }
        check(`${e.label} undone: ${name}`, ok, detail);
        await again();
    };

    // --- rows that go with others of their own table ---
    await back('a delete that takes three levels of its own table along, and what refers to those', 'DELETE FROM lf_emp WHERE id = 100', true);
    await back('several of them, one below another', 'DELETE FROM lf_emp WHERE id IN (100, 111, 500)');
    await back('a REPLACE does the same', e.dialect === 'postgres' ? 'DELETE FROM lf_emp WHERE id = 101' : "REPLACE INTO lf_emp (id, boss, name) VALUES (100, NULL, 'new')");
    await back('rows of its own table that lose what they refer to', 'DELETE FROM lf_mate WHERE id = 200', true);
    await back('two tables that refer to each other', 'DELETE FROM lf_person WHERE id = 300', true);
    await back('an update of a row that others of its table refer to', "UPDATE lf_emp SET name = 'x' WHERE id = 100");
    if (own) {
        await back('a chain of fifty', 'DELETE FROM lf_chain WHERE id = 5951');
        const { record, told } = await changed(e, 'DELETE FROM lf_chain WHERE id = 5700');
        check(`${e.label} refused before it runs: a chain longer than LiteDB follows`, record === null && /one after another/.test(told ?? ''), `${record ? 'saved' : ''} ${told}`);
        await again();
        await back('a column that is not the key, which others of its table refer to', 'UPDATE lf_code SET code = 90000 WHERE id = 400');
    }

    // --- rows whose key changes, and what refers to them ---
    const inOrder = async (table: string) => {
        if (e.dialect === 'postgres') await e.exec(`CLUSTER ${table} USING ${table}_pkey`);
    };
    await back('a key and a value, in a small table', "UPDATE lf_p SET id = 9, name = 'z' WHERE id = 1", true);
    await inOrder('lf_p');
    await back('keys that all move by one, in a small table', 'UPDATE lf_p SET id = id - 1 WHERE id <= 4', true);
    await inOrder('lf_p');
    await back('the same with a value', "UPDATE lf_p SET id = id - 1, name = 'z' WHERE id <= 4", true);
    await back('keys and values of rows with and without others that refer to them', "UPDATE lf_p SET id = id + 10, name = 'z' WHERE id IN (4, 5)", true);
    await inOrder('lf_q');
    await back('keys that move by one, with only one that is referred to', 'UPDATE lf_q SET id = id - 1 WHERE id <= 3', true);
    if (own) await back('a key and a value, with rows of its own table that refer to it', "UPDATE lf_own SET id = 9, name = 'z' WHERE id = 1", true);
    await back('a row added, and one that refers to another given to it', ["INSERT INTO lf_p VALUES (9, 'new')", 'UPDATE lf_both SET p = 9 WHERE id = 1'], true);

    // A record as LiteDB 2.14 saved it, one row gone and one added: put back, or left alone and said so.
    for (const [name, sql, table] of [
        ['a key and a value', "UPDATE lf_p SET id = 9, name = 'z' WHERE id = 1", 'lf_p'],
        ...(own ? [['a key and a value in a table that refers to itself', "UPDATE lf_own SET id = 9, name = 'z' WHERE id = 1", 'lf_own']] : []),
    ]) {
        const { record } = await changed(e, sql);
        const old = JSON.parse(JSON.stringify(record)) as UndoRecord;
        for (const t of old.change?.tables ?? []) {
            const at = t.columns.indexOf(t.key[0]);
            const pairs = t.name.includes(table) ? t.changed.filter((c) => c.before[at] !== c.after[at]) : [];
            t.changed = t.changed.filter((c) => !pairs.includes(c));
            t.removed.push(...pairs.map((c) => c.before));
            t.added.push(...pairs.map((c) => c.after));
            t.children = t.children.filter((c) => c.table !== t.name).map(({ table: to, columns, refs }) => ({ table: to, columns, refs }));
        }
        const said = await undone(e, old).then(() => 'undone', async (error) => {
            await e.exec('ROLLBACK').catch(() => undefined);
            return String(error);
        });
        check(`${e.label} ${name}, saved by an earlier LiteDB, is undone`, said === 'undone' && (await look()).join('\n') === start, said);
        await again();
    }

    // Someone else's row depends on the one it added: that one stays.
    const added = await changed(e, "INSERT INTO lf_own VALUES (20, 'mine', NULL)");
    await e.exec("INSERT INTO lf_own VALUES (21, 'theirs', 20)");
    const said = added.record ? await undone(e, added.record).then(() => 'undone', String) : 'not saved';
    await e.exec('ROLLBACK').catch(() => undefined);
    check(`${e.label} a newer row of the same table that depends on what it added keeps that`, /depend/.test(said) && (await e.exec('SELECT id FROM lf_own WHERE id >= 20')).length === 2, said);
    await clear();
}

/** `only`: one part of them, while working on it. */
export async function largeUndoChecks(check: Check, only?: 'columns' | 'keys' | 'families'): Promise<void> {
    if (!only || only === 'columns') await columnChecks(check);
    if (only === 'columns') return;

    const dir = mkdtempSync(join(tmpdir(), 'litedb-large-undo-'));
    const audit = join(dir, 'audit.jsonl');
    const path = join(dir, 'large.sqlite');
    const handle = new DatabaseSync(path);
    handle.exec('PRAGMA foreign_keys = ON');
    const sqlite = await openDatabase(loadConfig({ LITEDB_SQLITE_PATH: path, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: audit }));
    try {
        const exec = async (sql: string) => {
            const statement = handle.prepare(sql);
            if (!statement.columns().length) {
                statement.run();
                return [];
            }
            statement.setReturnArrays(true);
            return statement.all() as unknown as unknown[][];
        };
        const engine: Engine = { label: 'SQLite', dialect: 'sqlite', db: sqlite, exec };
        if (only !== 'families') await keyChecks(check, engine);
        if (only !== 'keys') await familyChecks(check, engine);
    } finally {
        await sqlite.close();
        handle.close();
    }

    try {
        const mysqlUrl = process.env.EVAL_MYSQL_URL;
        if (!mysqlUrl) process.stdout.write('\nUndo of changed keys in large tables, MySQL\n  skip set EVAL_MYSQL_URL to run these against a server\n');
        else {
            const mysql = await import('mysql2/promise');
            const conn = await mysql.createConnection({ uri: mysqlUrl, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
            const db = await openDatabase(loadConfig({ LITEDB_DATABASE_URL: mysqlUrl, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: audit }));
            try {
                const exec = async (sql: string) => {
                    const [rows] = await conn.query({ sql, rowsAsArray: true });
                    return Array.isArray(rows) ? (rows as unknown as unknown[][]) : [];
                };
                const engine: Engine = { label: 'MySQL', dialect: 'mysql', db, exec };
                if (only !== 'families') await keyChecks(check, engine);
                if (only !== 'keys') await familyChecks(check, engine);
            } finally {
                await db.close();
                await conn.end();
            }
        }
        const pgUrl = process.env.EVAL_POSTGRES_URL;
        if (!pgUrl) process.stdout.write('\nUndo of changed keys in large tables, Postgres\n  skip set EVAL_POSTGRES_URL to run these against a server\n');
        else {
            const pg = await import('pg');
            const conn = new pg.default.Client({ connectionString: pgUrl });
            await conn.connect();
            const db = await openDatabase(loadConfig({ LITEDB_DATABASE_URL: pgUrl, LITEDB_POLICY: 'unrestricted', LITEDB_AUDIT_PATH: audit }));
            try {
                const exec = async (sql: string) => ((await conn.query({ text: sql, rowMode: 'array' })).rows ?? []) as unknown[][];
                const engine: Engine = { label: 'Postgres', dialect: 'postgres', db, exec };
                if (only !== 'families') await keyChecks(check, engine);
                if (only !== 'keys') await familyChecks(check, engine);
            } finally {
                await conn.query('DROP FUNCTION IF EXISTS lu_moody_key() CASCADE').catch(() => undefined);
                await db.close();
                await conn.end();
            }
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
