// MySQL and MariaDB text whose collation compares bytes: every MariaDB JSON
// column, and any VARCHAR, TEXT, ENUM or SET with a `_bin` collation. The
// server flags it as binary, like a BLOB, so it is easy to take for bytes.
// Here it is read, edited, exported and undone on a real server, beside
// columns that do hold bytes. Those bytes are valid UTF-8 on purpose: only the
// column says which is which, never the value.
//
// Needs EVAL_MYSQL_URL. The rows are read as the app's driver delivers them
// (mysqlAppRows.ts); that the driver does is checked in src-tauri/src/db/mysql.rs.

import { csvRow, rowsToJson } from '../exportFormat';
import { parseCellText } from './cellParse';
import { classifyStatement } from '../sqlClassifier';
import { quoteIdent, type RowData } from '../types';
import { currentStateQueries, encodeValue, planChangeFrom, planUndo, undoSteps, type Encoded, type UndoRecord } from '../undoWrite';
import { MySqlCatalog, type QueryResult } from '../../../mcp/src/catalog';
import { prepareUndoFor } from '../../../mcp/src/undoCapture';
import { asTheAppReads } from './mysqlAppRows';
import type { RunOptions, RunResponse } from './native';
import { formatRows } from './sqlLiteral';
import { runEach, type Exec } from './structureChecks';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Equal = (name: string, actual: unknown, expected: unknown) => void;

const TABLE = 'litedb_bintext';
const COPY = 'litedb_bintext_copy';
const MANY = 'litedb_bintext_many';
const LOG = 'litedb_bintext_many_log';
const ENUMS = 'litedb_enums';
const BIN = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';

// The key is in another encoding too: the bytes the app is sent are not the ones stored.
const COLUMNS = `code VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_bin PRIMARY KEY, data JSON, body TEXT ${BIN},
    kind ENUM('a', 'é') ${BIN}, tags SET('x', 'y') ${BIN}, photo BLOB, thumb VARBINARY(20), hash BINARY(4)`;
const TEXT = ['code', 'data', 'body', 'kind', 'tags'];
const BYTES = ['photo', 'thumb', 'hash'];

const JSON_TEXT = '{"name": "Zoë", "path": "C:\\\\new", "quote": "it\'s"}';
const BODY = 'Ünï "q" \\ it\'s\nline 2';

/** A value for a failure message and for comparing: bytes as hex. */
const shown = (value: unknown): unknown => (value instanceof Uint8Array ? `bytes ${Buffer.from(value).toString('hex')}` : value);
const all = (row: RowData | undefined, columns: string[]) => columns.map((c) => shown(row?.[c]));

export async function mysqlTextChecks(check: Check, equal: Equal): Promise<void> {
    const url = process.env.EVAL_MYSQL_URL;
    process.stdout.write('\nMySQL text with a _bin collation\n');
    if (!url) {
        process.stdout.write('  skip set EVAL_MYSQL_URL to run these against a server\n');
        return;
    }
    const mysql = await import('mysql2/promise');
    const conn = await mysql.createConnection({ uri: url, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, jsonStrings: true });
    await conn.query("SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')");
    const exec: Exec = async (sql) => {
        const [rows, fields] = await conn.query({ sql, rowsAsArray: true });
        if (!Array.isArray(rows)) return { columns: [], rows: [], affected: Number(rows.affectedRows) };
        return { columns: fields.map((f) => f.name), rows: asTheAppReads(rows as unknown[][], fields), affected: 0 };
    };
    const { MySqlClient } = await import('./mysqlClient');
    class Live extends MySqlClient {
        run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
            return runEach(statements, options, exec);
        }
    }
    /** What the app's Undo captures through (CaptureMySql in undoCapture.ts). */
    class Catalog extends MySqlCatalog {
        async read(sql: string): Promise<QueryResult> {
            const { columns, rows } = await exec(sql);
            return { columns, rows, rowsAffected: 0 };
        }
        async write(): Promise<QueryResult> {
            throw new Error('only reads');
        }
        async flushWrites(): Promise<void> {}
        async release(): Promise<void> {}
        async close(): Promise<void> {}
    }
    const client = new Live('bintext', 'bintext');
    const lit = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
    const page = async (table = TABLE) => (await client.queryTable(table, { limit: 50, offset: 0, sortColumn: 'code', sortDirection: 'asc' })).rows;
    const row = async (code: string) => (await page()).find((r) => r.code === code);
    /** Every stored byte of a table, as the server has it. */
    const stored = async (table: string) =>
        JSON.stringify((await exec(`SELECT ${[...TEXT, ...BYTES].map((c) => `HEX(${c === 'data' ? 'CAST(data AS CHAR)' : c})`).join(', ')} FROM ${table} ORDER BY HEX(code)`)).rows);

    /** Run `sql` as the app does with Undo on, and hand back the record it keeps. */
    const captured = async (sql: string): Promise<UndoRecord> => {
        let record: UndoRecord | null = null;
        const { undo, reason } = await prepareUndoFor(new Catalog(), classifyStatement(sql, 'mysql'), 'bintext', async (r) => {
            // Through the file it is saved in.
            record = JSON.parse(JSON.stringify(r)) as UndoRecord;
            return 'undo/x.json';
        });
        if (!undo) throw new Error(`not captured: ${reason}`);
        await exec(sql);
        await undo.save();
        if (!record) throw new Error(`nothing saved: ${undo.reason?.()}`);
        return record;
    };
    const planned = async (record: UndoRecord) => {
        if (record.kind === 'change') return planChangeFrom(record, exec);
        const current: unknown[][] = [];
        for (const sql of currentStateQueries(record)) current.push(...(await exec(sql)).rows);
        return planUndo(record, current);
    };
    const undone = async (record: UndoRecord) => {
        const plan = await planned(record);
        for (const step of undoSteps(record, plan).steps) {
            const response = await runEach(step.statements, { transaction: step.transaction }, exec);
            if (response.errors.length) throw new Error(response.errors[0].message);
        }
        return plan;
    };

    try {
        await exec(`DROP TABLE IF EXISTS ${TABLE}, ${COPY}, ${MANY}, ${LOG}`);
        await exec(`CREATE TABLE ${TABLE} (${COLUMNS})`);
        await exec(
            `INSERT INTO ${TABLE} VALUES ('é1', ${lit(JSON_TEXT)}, ${lit(BODY)}, 'é', 'x,y', X'C3A9', X'616263', X'61626364'),
             ('É1', '[1, 2]', 'other', 'a', 'x', X'00FF', X'', X'00FF1080'), ('none', NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
        );
        await client.init();
        await client.refreshTables();

        // --- reading ---
        const first = await row('é1');
        equal('JSON and _bin text read as text in the grid', all(first, TEXT), ['é1', JSON_TEXT, BODY, 'é', 'x,y']);
        equal('BLOB, VARBINARY and BINARY stay bytes, though these spell text', all(first, BYTES), ['bytes c3a9', 'bytes 616263', 'bytes 61626364']);
        equal('NULL stays NULL in both', all(await row('none'), [...TEXT.slice(1), ...BYTES]), Array(7).fill(null));

        const [result] = (await client.execute([
            `SELECT body AS photo, photo AS body, CONCAT(body, kind) AS joined, JSON_UNQUOTE(JSON_EXTRACT(data, '$.name')) AS name, CAST(body AS BINARY) AS cast_bytes, COALESCE(photo, body) AS mixed FROM ${TABLE} WHERE code = 'é1'`,
        ])).results;
        const hex = `bytes ${Buffer.from(BODY).toString('hex')}`;
        equal(
            'any SELECT in the editor tells them apart, whatever it calls them',
            result.rows[0].map(shown),
            [BODY, 'bytes c3a9', `${BODY}é`, 'Zoë', hex, 'bytes c3a9'],
        );
        if (client.mariadb) {
            const address = (await client.query("SELECT CAST('2001:db8::1' AS INET6)")).rows[0][0];
            check("MariaDB's INET6, which it flags the same way, reads as text", address === '2001:db8::1', String(shown(address)));
        }

        // --- editing ---
        const bytesBefore = await stored(TABLE);
        const next = { data: '{"a": "b\\\\c", "é": null}', body: 'new \\ text\'s "é"', kind: 'a', tags: 'y' };
        for (const [column, value] of Object.entries(next)) {
            const seen = (await row('é1'))!;
            await client.updateRow(TABLE, seen, { ...seen, [column]: value });
        }
        const edited = await row('é1');
        equal('an edit of each lands on its row, by a key in another encoding', all(edited, Object.keys(next)), Object.values(next));
        equal('...and leaves the bytes beside them alone', all(edited, BYTES), all(first, BYTES));
        equal('...and the row whose key differs only by case', all(await row('É1'), TEXT), ['É1', '[1, 2]', 'other', 'a', 'x']);
        await exec(`UPDATE ${TABLE} SET body = 'NEW \\\\ text''s "é"' WHERE code = 'é1'`);
        const clash = await client.updateRow(TABLE, edited!, { ...edited!, body: 'mine' }).then(() => 'saved', (e: Error) => e.message);
        check("someone else's change of case alone is not saved over", /someone else changed/.test(clash) && (await row('é1'))?.body === 'NEW \\ text\'s "é"', clash);
        const back = { ...(await row('é1'))! };
        await client.updateRow(TABLE, back, { ...back, data: JSON_TEXT, body: BODY, kind: 'é', tags: 'x,y' });
        check('put back by hand, every stored byte is as it was', (await stored(TABLE)) === bytesBefore);
        await client.insertRow(TABLE, { code: 'ü2', data: JSON_TEXT, body: BODY, kind: 'é', tags: 'x' });
        equal('a row inserted with them reads back the same', all(await row('ü2'), TEXT), ['ü2', JSON_TEXT, BODY, 'é', 'x']);
        await client.deleteRows(TABLE, [(await row('ü2'))!]);
        check('a row is deleted by such a key, and only that row', (await stored(TABLE)) === bytesBefore);
        const found = await client.queryTable(TABLE, { limit: 50, offset: 0, search: 'zoë', filters: [{ column: 'body', op: '=', value: BODY }] });
        check('search and filters find them', found.total === 1 && found.rows[0]?.code === 'é1', JSON.stringify(found.total));

        // --- enum values that spell a type ---
        await exec(`DROP TABLE IF EXISTS ${ENUMS}`);
        await exec(`CREATE TABLE ${ENUMS} (id INT PRIMARY KEY, channel ENUM('web', 'print', 'it''s real'), marks SET('boolean', 'money'))`);
        await exec(`INSERT INTO ${ENUMS} VALUES (1, 'web', 'money')`);
        await client.refreshTables();
        const job = (await client.query(`SELECT * FROM ${ENUMS}`)).rows[0];
        const types = new Map((await client.getColumns(ENUMS)).map((c) => [c.name, c]));
        const typed: RowData = { id: job[0], channel: job[1], marks: job[2] };
        const wanted = { channel: "it's real", marks: 'boolean,money' };
        const changed: RowData = { ...typed };
        const refused: string[] = [];
        for (const [column, value] of Object.entries(wanted)) {
            const parsed = parseCellText(types.get(column)!, value);
            if (parsed.ok) changed[column] = parsed.value;
            else refused.push(parsed.error);
        }
        await client.updateRow(ENUMS, typed, changed);
        const saved = (await client.query(`SELECT channel, marks FROM ${ENUMS}`)).rows[0];
        equal('an ENUM and a SET whose values spell a type are edited as text', [refused, saved], [[], Object.values(wanted)]);

        // --- export ---
        const { columns, rows } = await client.exportTable(TABLE);
        const one = rows.find((r) => r.code === 'é1')!;
        check('CSV and JSON exports hold the text, and base64 only for bytes', csvRow([one.data, one.photo]) === `"${JSON_TEXT.replace(/"/g, '""')}",w6k=` && rowsToJson([one])[0].body === BODY, csvRow([one.data, one.photo]));
        await exec(`CREATE TABLE ${COPY} (${COLUMNS})`);
        const script = formatRows(columns, rows.map((r) => columns.map((c) => r[c])), 'insert', {
            dialect: 'mysql',
            table: COPY,
            quotedColumns: columns.map((c) => quoteIdent(c, 'column', 'mysql')),
        });
        for (const insert of script.split(/;\n(?=INSERT INTO)|;$/).filter(Boolean)) await exec(insert);
        check('an export as INSERTs makes the same table again, byte for byte', (await stored(COPY)) === bytesBefore, await stored(COPY));

        // --- undo ---
        for (const sql of [
            `UPDATE ${TABLE} SET data = '{}', body = LOWER(body), kind = 'a', photo = X'00' WHERE code = 'é1'`,
            `DELETE FROM ${TABLE}`,
            `INSERT INTO ${TABLE} (code, data, body) VALUES ('ß3', '{"é": 1}', 'é')`,
            `ALTER TABLE ${TABLE} DROP COLUMN data`,
        ]) {
            const record = await captured(sql);
            const changed = await stored(TABLE).catch(() => 'no data column');
            await undone(record);
            check(`undone: ${sql.replace(TABLE, 't')}`, changed !== bytesBefore && (await stored(TABLE)) === bytesBefore);
        }

        // A table too large to picture whole, by a statement that writes every column, the key as it was.
        const digits = `(SELECT 0 AS d ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `UNION ALL SELECT ${n}`).join(' ')})`;
        await exec(`CREATE TABLE ${MANY} (${COLUMNS.replace('CHARACTER SET latin1 COLLATE latin1_bin', BIN)})`);
        await exec(`INSERT INTO ${MANY} (code, body) SELECT CONCAT('r', a.d, b.d, c.d, e.d), 'filler' FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e`);
        await exec(`INSERT INTO ${MANY} SELECT * FROM ${TABLE}`);
        const manyBefore = await stored(MANY);
        const sql = `UPDATE ${MANY} SET code = code, data = '{"n": 1}', body = 'é', photo = X'C3' WHERE code IN ('é1', 'É1')`;
        const pictured = await captured(sql);
        const whole = await undone(pictured);
        check("a large table's UPDATE that sets its key to what it was is pictured, and undone", pictured.kind === 'change' && whole.restore === 2 && whole.skipped === 0 && (await stored(MANY)) === manyBefore, `${pictured.kind}, ${whole.skipped} skipped`);

        // A trigger that may write to another table as large keeps it from being pictured: the record then holds the rows as the driver read them.
        await exec(`CREATE TABLE ${LOG} AS SELECT code FROM ${MANY}`);
        await exec(`CREATE TRIGGER ${LOG}_trigger AFTER UPDATE ON ${MANY} FOR EACH ROW DELETE FROM ${LOG} WHERE code = 'no such row'`);
        const record = await captured(sql);
        const held = record.rows.flat().map((v) => (v !== null && typeof v === 'object' ? 'bytes' : v));
        check("a large table's UPDATE is saved by its rows, text as text and bytes as bytes", record.kind === 'update' && held.includes(JSON_TEXT) && held.includes(BODY) && held.filter((v) => v === 'bytes').length === 6, JSON.stringify(record).slice(0, 400));
        const plan = await undone(record);
        check('...and undone', plan.restore === 2 && plan.skipped === 0 && (await stored(MANY)) === manyBefore, `${plan.skipped} skipped`);

        /** Saved rows as 2.13.0 wrote them, with the text as bytes. */
        const asBytes = (names: string[], saved: Encoded[][]): Encoded[][] =>
            saved.map((values) => values.map((v, i) => (typeof v === 'string' && TEXT.includes(names[i]) ? (encodeValue(new TextEncoder().encode(v)) as Encoded) : v)));
        await exec(sql);
        const update = await undone({ ...record, rows: asBytes(record.columns, record.rows) });
        check('...and so is an UPDATE saved by 2.13.0', update.restore === 2 && update.skipped === 0 && (await stored(MANY)) === manyBefore, `${update.skipped} skipped`);
        await exec(`INSERT INTO ${MANY} SELECT 'ü2', data, body, kind, tags, photo, thumb, hash FROM ${TABLE} WHERE code = 'é1'`);
        const added = await exec(`SELECT * FROM ${MANY} WHERE code = 'ü2'`);
        const rowsAdded = asBytes(added.columns, added.rows.map((r) => r.map((v) => encodeValue(v) as Encoded)));
        const insert = await undone({ ...record, kind: 'insert', assigned: undefined, after: undefined, key: ['code'], columns: added.columns, rows: rowsAdded });
        check('...and an INSERT saved by 2.13.0', insert.restore === 1 && (await stored(MANY)) === manyBefore, `${insert.skipped} skipped`);
    } catch (error) {
        check('the _bin text checks ran to the end', false, error instanceof Error ? error.stack : String(error));
    } finally {
        await exec(`DROP TABLE IF EXISTS ${TABLE}, ${COPY}, ${MANY}, ${LOG}, ${ENUMS}`).catch(() => undefined);
        await conn.end();
    }
}
