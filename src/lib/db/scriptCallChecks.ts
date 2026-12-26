// What a script of writes asks of the backend, on a real SQLite database
// (node:sqlite) behind a stand-in for the Tauri commands. The time a script
// takes is mostly the number of calls it makes, so these count them, and check
// that asking less changes nothing: the rows, the undo files and the errors.

import { DatabaseSync } from 'node:sqlite';
import { classifyStatement } from '../sqlClassifier';
import { previewImpact } from '../impactPreview';
import type { UndoRecord } from '../undoWrite';
import type { OpenConnection } from './connections';
import { dbRun, type RunOptions, type RunResponse } from './native';
import { runScriptWithUndo } from './runWithUndo';
import { readTogether } from './together';
import { undoRefusal, UndoCollector } from './undoCapture';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Equal = (name: string, actual: unknown, expected: unknown) => void;

const SEED = `
CREATE TABLE big (id INTEGER PRIMARY KEY, v INT, t TEXT);
CREATE TABLE lines (id INTEGER PRIMARY KEY, big INT REFERENCES big(id) ON DELETE CASCADE);
CREATE TABLE alone (id INTEGER PRIMARY KEY, v INT);
CREATE TABLE log (at INTEGER PRIMARY KEY, what TEXT);
WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 9000) INSERT INTO big SELECT i, i % 100, 't' || i FROM s;
INSERT INTO lines SELECT id, id FROM big;
INSERT INTO alone SELECT id, v FROM big;
`;

/** Runs statements as src-tauri/src/db/sqlite.rs does. */
export function runOn(db: DatabaseSync, statements: string[], options: RunOptions): RunResponse {
    const response: RunResponse = { results: [], errors: [], rolledBack: false, inTransaction: false, elapsedMs: 0 };
    const fail = (statement: number, message: string, code: string | null = null) => response.errors.push({ statement, message, code, cancelled: false, position: null });
    for (let i = 0; i < statements.length; i++) {
        const sql = statements[i];
        if (options.readOnly && !/^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(sql)) {
            fail(i, 'This run is read-only.', 'ReadOnly');
            break;
        }
        try {
            const statement = db.prepare(sql);
            const columns = statement.columns();
            const result = { statement: i, columns: columns.map((c) => c.name), columnTypes: [], rows: [] as unknown[][], returnsRows: columns.length > 0, rowsAffected: 0, truncated: false, elapsedMs: 0 };
            if (columns.length) {
                statement.setReturnArrays(true);
                const rows = statement.all() as unknown as unknown[][];
                result.rows = rows.slice(0, options.maxRows);
                result.truncated = rows.length > result.rows.length;
            } else {
                const { changes } = statement.run();
                if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) result.rowsAffected = Number(changes);
            }
            response.results.push(result);
        } catch (error) {
            fail(i, error instanceof Error ? error.message : String(error));
            if (!options.continueOnError) break;
        }
    }
    response.inTransaction = db.isTransaction;
    return response;
}

export async function scriptCallChecks(check: Check, equal: Equal): Promise<void> {
    process.stdout.write('\nA script asks the backend for little\n');
    const globals = globalThis as unknown as Record<string, unknown>;
    const before = { window: globals.window, internals: globals.__TAURI_INTERNALS__ };
    let db = new DatabaseSync(':memory:');
    let calls: string[][] = [];
    const files = new Map<string, string>();
    globals.window ??= globalThis;
    globals.__TAURI_INTERNALS__ = {
        invoke: async (command: string, args: unknown, options?: { headers: Record<string, string> }) => {
            if (command === 'db_run') {
                const { statements, options: run } = args as { statements: string[]; options?: RunOptions };
                calls.push(statements);
                return runOn(db, statements, run ?? {});
            }
            if (command === 'plugin:fs|write_text_file') files.set(decodeURIComponent(options?.headers.path ?? ''), new TextDecoder().decode(args as Uint8Array));
            return null;
        },
    };
    const conn = { id: 'calls', client: { id: 'calls' }, dialect: 'sqlite', inTransaction: false } as unknown as OpenConnection;
    const script = async (sqls: string[], transaction = true) => {
        db = new DatabaseSync(':memory:');
        db.exec('PRAGMA foreign_keys = ON');
        db.exec(SEED);
        files.clear();
        const statements = sqls.map((sql) => classifyStatement(sql, 'sqlite'));
        calls = [];
        const together = readTogether('calls', 'sqlite');
        const [impact, refusal] = await Promise.all([previewImpact(statements, 'sqlite', async (sql) => (await together(sql))?.rows ?? [], true), undoRefusal(conn, statements)]);
        const asked = calls.length;
        calls = [];
        const undo = new UndoCollector(conn, { session: true, inTransaction: false });
        const options = { transaction, base: { session: true, maxRows: 1000 }, stopAtLimit: true, inTransaction: false };
        const response = await runScriptWithUndo({ execute: (s, o) => dbRun('calls', s, o) }, statements, statements.map((s) => s.kind !== 'read'), options, undo);
        const notes = undo.notesFor(statements);
        const records = statements.map((s) => {
            const link = notes.get(s)?.link;
            return link ? (JSON.parse(files.get(`audit/${link}`) ?? 'null') as UndoRecord | null) : null;
        });
        return { impact, refusal, asked, ran: calls.length, response, records };
    };
    const value = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
    const updates = (n: number, table = 'alone') => Array.from({ length: n }, (_, i) => `UPDATE ${table} SET v = ${1000 + i} WHERE id = ${i + 1}`);

    try {
        const few = await script(updates(5));
        const many = await script(updates(60));
        check('the preview of a longer script takes no more calls', many.asked === few.asked && many.asked < 15, `${few.asked} for 5, ${many.asked} for 60`);
        equal('and still counts every statement', many.impact.map((p) => p.exactRows), Array(60).fill(1));
        check('each further write takes one call', many.ran - few.ran === 55, `${few.ran} for 5, ${many.ran} for 60`);
        equal('every write is done', value('SELECT COUNT(*) FROM alone WHERE v >= 1000'), 60);
        check('and has an undo file of its own', many.records.every((r) => r?.change?.tables[0]?.changed.length === 1), JSON.stringify(many.records[0]).slice(0, 300));

        const parents = [await script(updates(5, 'big')), await script(updates(60, 'big'))];
        check('nor does one on a table whose rows take others along', parents[0].asked === parents[1].asked, `${parents[0].asked} for 5, ${parents[1].asked} for 60`);

        const failed = await script([...updates(2), 'UPDATE alone SET nope = 1 WHERE id = 3', 'UPDATE alone SET v = 1 WHERE id = 4']);
        check('a failed write takes the script back', failed.response.rolledBack && failed.response.errors[0].statement === 2 && value('SELECT COUNT(*) FROM alone WHERE v >= 1000') === 0, JSON.stringify(failed.response.errors));
        check('with nothing left to undo', failed.records.every((r) => r === null));

        const altered = await script([
            'UPDATE big SET v = 1 WHERE id = 5',
            'ALTER TABLE big ADD COLUMN extra TEXT',
            "UPDATE big SET extra = 'e' WHERE id = 5",
            'CREATE TRIGGER seen AFTER UPDATE ON big BEGIN INSERT INTO log (what) VALUES (new.id); END',
            'UPDATE big SET v = 2 WHERE id = 6',
        ]);
        equal('after a schema change the catalog is read again', altered.response.errors, []);
        check('so a column just added is in the undo file', JSON.stringify(altered.records[2]).includes('extra'), JSON.stringify(altered.records[2]).slice(0, 300));
        check('and what a new trigger writes', altered.records[4]?.change?.tables.some((t) => t.name === '"log"') === true, JSON.stringify(altered.records[4]).slice(0, 300));

        const cascade = await script(['DELETE FROM big WHERE id = 7', "DELETE FROM big WHERE id = 8 OR t = 't9'"]);
        equal('rows that go along are in the undo file, however the write names its rows', cascade.records.map((r) => r?.change?.tables.map((t) => [t.name, t.removed.length])), [
            [['"big"', 1], ['"lines"', 1]],
            [['"big"', 2], ['"lines"', 2]],
        ]);

        calls = [];
        const read = readTogether('calls', 'sqlite');
        const answers = await Promise.allSettled([read('SELECT 1'), read('SELECT nope'), read('SELECT 1'), read('DELETE FROM log'), read('SELECT 2')]);
        equal('reads asked for together: one call, and what follows a refusal is asked again', calls, [['SELECT 1', 'SELECT nope', 'DELETE FROM log', 'SELECT 2'], ['SELECT 2']]);
        equal('an error is only its own', answers.map((a) => (a.status === 'fulfilled' ? a.value?.rows : 'error')), [[[1]], 'error', [[1]], 'error', [[2]]]);
    } finally {
        globals.window = before.window;
        globals.__TAURI_INTERNALS__ = before.internals;
        if (before.window === undefined) delete globals.window;
        if (before.internals === undefined) delete globals.__TAURI_INTERNALS__;
    }
}
