// Undo on SQL Server and Oracle, against real servers: every kind of change is
// made, undone and, where rows changed, done again, and the whole schema has to
// read the same as before. How the schema is read here has nothing in common
// with how Undo reads it (mcp/src/undoCatalogs.ts), or both could miss the same.

import type { QueryResult } from '../../../mcp/src/catalog';
import { prepareUndoFor, runPictured, type UndoSource } from '../../../mcp/src/undoCapture';
import { classifyStatement } from '../sqlClassifier';
import { quoteName } from '../sqlDialect';
import { splitStatements } from '../sqlTokenizer';
import { parseUndo, planChangeFrom, redoRecord, serializeUndo, undoSteps, type UndoPlan, type UndoRecord } from '../undoWrite';
import { inSession, type TestServer } from './serverTestDriver';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Dialect = 'mssql' | 'oracle';

/** The server as Undo's code sees it. */
export function undoSource(server: TestServer, dialect: Dialect) {
    const result = (r: { columns: string[]; rows: unknown[][]; rowsAffected: number } | undefined): QueryResult => ({ columns: r?.columns ?? [], rows: r?.rows ?? [], rowsAffected: r?.rowsAffected ?? 0 });
    const source: UndoSource = {
        dialect,
        read: async (sql) => {
            const { results, errors } = await server.run([sql], { readOnly: true });
            if (errors.length) throw new Error(`${errors[0].message}\n${sql}`);
            return result(results[results.length - 1]);
        },
        columns: async () => [],
    };
    const writeAll = async (sqls: string[]): Promise<QueryResult[]> => {
        const { results, errors } = await server.run(sqls, { transaction: true });
        if (errors.length) throw new Error(errors[0].message);
        return sqls.map((_, i) => result(results.filter((r) => r.statement === i).pop()));
    };
    return { ...source, writeAll };
}

/** Run a script as the app runs one that is to be undone as a whole. */
export async function changed(server: TestServer, dialect: Dialect, sql: string): Promise<{ record: UndoRecord | null; reason: string | null; partial?: string }> {
    const db = undoSource(server, dialect);
    const statements = splitStatements(sql, dialect).map((s) => classifyStatement(typeof s === 'string' ? s : s.sql, dialect));
    let record: UndoRecord | null = null;
    const write = async (r: UndoRecord) => {
        // As the file has it.
        record = parseUndo(serializeUndo(r));
        return r.id;
    };
    const { undo, reason } = await prepareUndoFor(db, statements.length === 1 ? statements[0] : statements, 'live', write, { around: true, returning: true });
    const run = async (transaction: boolean) => {
        const { errors } = await server.run(statements.map((s) => s.sql), { transaction });
        if (errors.length) throw new Error(errors[0].message);
    };
    if (!undo) {
        await run(false);
        return { record: null, reason };
    }
    if (undo.around) await runPictured(db, undo.around, statements.map((s) => s.sql));
    else {
        await run(dialect === 'mssql');
        await undo.save();
    }
    return { record, reason: undo.reason?.() ?? null, partial: undo.partial };
}

export async function undone(server: TestServer, record: UndoRecord): Promise<UndoPlan> {
    const read = async (sql: string) => ({ rows: await server.rows(sql) });
    const plan = await planChangeFrom(record, read);
    if (plan.reason) throw new Error(plan.reason);
    if (!plan.statements.length) throw new Error('nothing to undo');
    try {
        for (const step of undoSteps(record, plan).steps) {
            const { errors } = await server.run(step.statements, { transaction: step.transaction });
            if (errors.length) throw new Error(`${errors[0].message}\n         in: ${step.statements[errors[0].statement]?.slice(0, 600)}`);
        }
    } finally {
        for (const sql of plan.after ?? []) await server.rows(sql);
    }
    return plan;
}

const hash = (text: string) => {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
    return h.toString(36);
};

/** Everything in the tests' schema, as text: one line per thing, so a difference can be named. */
export async function pictureOf(server: TestServer, dialect: Dialect, prefix: string): Promise<string[]> {
    const out: string[] = [];
    const like = `${prefix}%`;
    const lines = (label: string, rows: unknown[][]) => {
        for (const row of rows) out.push(`${label} ${row.map((v) => (v === null ? '-' : String(v).replace(/\s+/g, ' ').trim())).join(' | ')}`);
    };
    // One trip for all of them where the server allows it: this is read some six times a case.
    const asked: [string, string][] = [];
    const take = (label: string, sql: string) => asked.push([label, sql]);
    const answered = async () => {
        if (dialect === 'oracle') {
            for (const [label, sql] of asked) lines(label, await server.rows(sql));
            return;
        }
        const { results, errors } = await server.run([asked.map(([, sql]) => sql).join(';\n')]);
        if (errors.length) throw new Error(errors[0].message);
        for (const [i, [label]] of asked.entries()) lines(label, results[i].rows);
    };
    let tables: string[];
    if (dialect === 'mssql') {
        const mine = `OBJECT_NAME(x.object_id) LIKE '${like}'`;
        tables = (await server.rows(`SELECT name FROM sys.tables WHERE name LIKE '${like}' ORDER BY name`)).map((r) => String(r[0]));
        take('object', `SELECT name, type, OBJECT_NAME(parent_object_id) FROM sys.objects WHERE (name LIKE '${like}' OR OBJECT_NAME(parent_object_id) LIKE '${like}') AND is_ms_shipped = 0 AND type NOT IN ('PK', 'UQ', 'D') ORDER BY name`);
        take('column', `SELECT OBJECT_NAME(x.object_id), x.name, TYPE_NAME(x.user_type_id), x.max_length, x.precision, x.scale, x.is_nullable, x.collation_name, x.is_identity, x.is_computed, OBJECT_DEFINITION(x.default_object_id) FROM sys.columns x WHERE ${mine} ORDER BY 1, 2`);
        take('index', `SELECT OBJECT_NAME(x.object_id), x.name, x.type_desc, x.is_unique, x.is_primary_key, x.is_unique_constraint, x.filter_definition,
            (SELECT STRING_AGG(COL_NAME(k.object_id, k.column_id) + CONVERT(varchar(9), k.is_descending_key) + CONVERT(varchar(9), k.is_included_column), ',') WITHIN GROUP (ORDER BY k.index_column_id) FROM sys.index_columns k WHERE k.object_id = x.object_id AND k.index_id = x.index_id)
            FROM sys.indexes x WHERE ${mine} AND x.name NOT LIKE 'PK[_][_]%' ORDER BY 1, 2`);
        take('foreign key', `SELECT x.name, OBJECT_NAME(x.parent_object_id), OBJECT_NAME(x.referenced_object_id), x.delete_referential_action_desc, x.update_referential_action_desc, x.is_disabled FROM sys.foreign_keys x WHERE x.name LIKE '${like}' ORDER BY 1`);
        take('check', `SELECT x.name, x.definition, x.is_disabled, x.is_not_trusted FROM sys.check_constraints x WHERE OBJECT_NAME(x.parent_object_id) LIKE '${like}' ORDER BY 1`);
        take('trigger', `SELECT x.name, x.is_disabled FROM sys.triggers x WHERE x.name LIKE '${like}' ORDER BY 1`);
        await answered();
        for (const [name, body] of await server.rows(`SELECT OBJECT_NAME(x.object_id), x.definition FROM sys.sql_modules x WHERE ${mine} ORDER BY 1`)) out.push(`code ${name} | ${String(body).replace(/CREATE\s+(OR\s+ALTER\s+)?/i, '').replace(/\s+/g, ' ').trim()}`);
    } else {
        const p = `${prefix.toUpperCase()}%`;
        tables = (await server.rows(`SELECT table_name FROM user_tables WHERE UPPER(table_name) LIKE '${p}' ORDER BY table_name`)).map((r) => String(r[0]));
        take('object', `SELECT object_name, object_type FROM user_objects WHERE UPPER(object_name) LIKE '${p}' AND generated = 'N' ORDER BY 1, 2`);
        take('column', `SELECT table_name, column_name, data_type, data_length, char_length, char_used, data_precision, data_scale, nullable, virtual_column, identity_column, CASE WHEN identity_column = 'YES' THEN '' ELSE data_default_vc END FROM user_tab_cols WHERE UPPER(table_name) LIKE '${p}' AND hidden_column = 'NO' ORDER BY 1, 2`);
        take('identity', `SELECT table_name, column_name, generation_type FROM user_tab_identity_cols WHERE UPPER(table_name) LIKE '${p}' ORDER BY 1`);
        take('constraint', `SELECT CASE WHEN generated = 'GENERATED NAME' OR constraint_name LIKE 'BIN$%' OR constraint_name LIKE 'SYS_%' THEN '(made up)' ELSE constraint_name END, table_name, constraint_type, search_condition_vc, delete_rule, status, (SELECT LISTAGG(k.column_name, ',') WITHIN GROUP (ORDER BY k.position) FROM user_cons_columns k WHERE k.constraint_name = c.constraint_name) FROM user_constraints c WHERE UPPER(table_name) LIKE '${p}' ORDER BY 2, 3, 4, 7`);
        take('index', `SELECT CASE WHEN x.generated = 'Y' OR x.index_name LIKE 'SYS_%' THEN '(made up)' ELSE x.index_name END, x.table_name, x.index_type, x.uniqueness, (SELECT LISTAGG(k.column_name || k.descend, ',') WITHIN GROUP (ORDER BY k.column_position) FROM user_ind_columns k WHERE k.index_name = x.index_name) FROM user_indexes x WHERE UPPER(x.table_name) LIKE '${p}' AND x.index_type <> 'LOB' ORDER BY 2, 1, 5`);
        take('trigger', `SELECT trigger_name, table_name, triggering_event, status FROM user_triggers WHERE UPPER(trigger_name) LIKE '${p}' ORDER BY 1`);
        take('view', `SELECT view_name, text_vc FROM user_views WHERE UPPER(view_name) LIKE '${p}' ORDER BY 1`);
        take('sequence', `SELECT sequence_name, increment_by, max_value, cycle_flag FROM user_sequences WHERE UPPER(sequence_name) LIKE '${p}' ORDER BY 1`);
        await answered();
        // Oracle writes the names in a trigger's first line anew, quoted, when they change.
        const code = new Map<string, string>();
        for (const [name, type, text] of await server.rows(`SELECT name, type, text FROM user_source WHERE UPPER(name) LIKE '${p}' ORDER BY name, type, line`)) code.set(`${name} ${type}`, (code.get(`${name} ${type}`) ?? '') + String(text).replace(/\0/g, ''));
        for (const [name, text] of code) out.push(`code ${name} | ${text.replace(/[\s"]+/g, ' ').replace(/ ?([(),;:]) ?/g, '$1').toUpperCase().trim()}`);
    }
    for (const table of tables) {
        const { results, errors } = await server.run([`SELECT * FROM ${quoteName(table, dialect)}`]);
        if (errors.length) throw new Error(errors[0].message);
        const { columns, rows } = results[0];
        // Undo adds a dropped column at the end, and a row's version counts on.
        const order = columns.map((c, i) => [c, i] as const).filter(([c]) => c !== 'stamp').sort(([a], [b]) => (a < b ? -1 : 1));
        const say = (v: unknown) => {
            const text = v === null ? '-' : v instanceof Uint8Array ? Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('') : typeof v === 'object' ? JSON.stringify(v) : String(v);
            return text.length > 60 ? `${text.slice(0, 40)}..${text.length}:${hash(text)}` : JSON.stringify(text);
        };
        out.push(...rows.map((row) => `row ${table} | ${order.map(([c, i]) => `${c}=${say(row[i])}`).join(' ')}`).sort());
    }
    return out;
}

const difference = (was: string[], is: string[]) => {
    const [a, b] = [new Set(was), new Set(is)];
    return [...was.filter((x) => !b.has(x)).slice(0, 8).map((x) => `lost ${x.slice(0, 400)}`), ...is.filter((x) => !a.has(x)).slice(0, 8).map((x) => `new  ${x.slice(0, 400)}`)].join('\n         ');
};

export interface UndoCase {
    name: string;
    sql: string;
    /** Refused, with a reason like this. The change is then taken back by running these. */
    refused?: RegExp;
    back?: string[];
    /** Not looked at once it is undone: things that are known to differ. */
    ignore?: RegExp;
    /** Run before, and taken back after, as part of nothing that is checked. */
    before?: string[];
    after?: string[];
}

export async function undoCase(check: Check, server: TestServer, dialect: Dialect, prefix: string, c: UndoCase): Promise<void> {
    const label = `undo: ${c.name}`;
    // Oracle's triggers run while the change is undone, and one here keeps a log.
    const logged = dialect === 'oracle' && !/lu_log/i.test(c.sql);
    const seen = async () => (await pictureOf(server, dialect, prefix)).filter((x) => !c.ignore?.test(x) && !(logged && x.startsWith('row LU_LOG')));
    try {
        for (const sql of c.before ?? []) await server.rows(sql);
        const was = await seen();
        const { record, reason } = await changed(server, dialect, c.sql);
        const did = await seen();
        if (c.refused) {
            check(label, !record && c.refused.test(reason ?? ''), `${record ? 'it was saved' : reason}`);
            for (const sql of c.back ?? []) await server.rows(sql);
            const now = await seen();
            check(`${label} (as before)`, now.join('\n') === was.join('\n'), difference(was, now));
            return;
        }
        if (!record) {
            check(label, false, reason ?? 'it saw no change');
            for (const sql of c.back ?? []) await server.rows(sql);
            return;
        }
        check(`${label} changes something`, did.join('\n') !== was.join('\n'));
        const plan = await undone(server, record);
        const now = await seen();
        check(label, now.join('\n') === was.join('\n'), `${difference(was, now)}\n         ${plan.statements.slice(0, 6).map((s) => s.slice(0, 300)).join('\n         ')}`);
        const redo = redoRecord(record, plan, 'redo', 'redo');
        if (redo && now.join('\n') === was.join('\n')) {
            const back = await undone(server, redo);
            const again = await seen();
            check(`${label}, and done again`, again.join('\n') === did.join('\n'), `${difference(did, again)}\n         ${back.statements.slice(0, 6).map((s) => s.slice(0, 300)).join('\n         ')}`);
            await undone(server, redoRecord(redo, back, 'undo', 'undo') as UndoRecord);
            const last = await seen();
            check(`${label}, and undone again`, last.join('\n') === was.join('\n'), difference(was, last));
        }
        for (const sql of c.after ?? []) await server.rows(sql);
    } catch (error) {
        check(label, false, error instanceof Error ? error.message : String(error));
        for (const sql of c.back ?? []) await server.run([sql]);
    }
}

// --- the cases ------------------------------------------------------------------------------

/** Text with everything in it that a literal could trip over. */
const HARD = {
    mssql: `N'it''s ＇wide＇ ' + NCHAR(92) + NCHAR(13) + NCHAR(10) + N'next ' + NCHAR(92) + NCHAR(13) + N' lone, ' + NCHAR(92) + NCHAR(10) + N' ünï 漢字 😀 -- /* '`,
    oracle: `'it''s ＇wide＇ \\' || CHR(13) || CHR(10) || 'next ünï 漢字 😀 -- /* & :x '`,
};

const SETUP: Record<Dialect, string[]> = {
    mssql: [
        `CREATE TABLE lu_people (id INT IDENTITY(1,1) CONSTRAINT PK_lu_people PRIMARY KEY, name NVARCHAR(60) NOT NULL, city VARCHAR(30) CONSTRAINT DF_lu_people_city DEFAULT ('Paris'), boss INT NULL CONSTRAINT FK_lu_people_boss REFERENCES lu_people(id), stamp ROWVERSION, shout AS UPPER(name))`,
        `CREATE TABLE lu_orders (id INT CONSTRAINT PK_lu_orders PRIMARY KEY, person INT CONSTRAINT FK_lu_orders_person REFERENCES lu_people(id) ON DELETE CASCADE ON UPDATE CASCADE, total DECIMAL(12,4) CONSTRAINT CK_lu_orders_total CHECK (total >= 0), state VARCHAR(12) NOT NULL CONSTRAINT DF_lu_orders_state DEFAULT ('new'))`,
        `CREATE TABLE lu_lines (order_id INT NOT NULL, line INT NOT NULL, what NVARCHAR(40), CONSTRAINT PK_lu_lines PRIMARY KEY (order_id, line), CONSTRAINT FK_lu_lines_order FOREIGN KEY (order_id) REFERENCES lu_orders(id) ON DELETE CASCADE)`,
        `CREATE TABLE lu_log (at INT IDENTITY(1,1) PRIMARY KEY, said NVARCHAR(100))`,
        `CREATE TABLE lu_heap (a INT, b NVARCHAR(20), c FLOAT)`,
        `CREATE TABLE lu_types (id INT PRIMARY KEY, tiny TINYINT, big BIGINT, dec DECIMAL(38,10), cash MONEY, r REAL, f FLOAT, yes BIT, c CHAR(5), t VARCHAR(MAX), n NVARCHAR(MAX), nt NTEXT, d DATE, tm TIME(7), dt DATETIME, dt2 DATETIME2(7), sdt SMALLDATETIME, dto DATETIMEOFFSET(7), g UNIQUEIDENTIFIER, b VARBINARY(MAX), img IMAGE, x XML, geo GEOGRAPHY, shape GEOMETRY, tree HIERARCHYID)`,
        `CREATE INDEX lu_orders_state ON lu_orders (state DESC) INCLUDE (total) WHERE state <> 'done'`,
        `CREATE UNIQUE INDEX lu_people_name ON lu_people (name)`,
        `CREATE VIEW lu_totals AS SELECT person, SUM(total) AS total FROM lu_orders GROUP BY person`,
        `CREATE PROCEDURE lu_pay @order INT AS UPDATE lu_orders SET state = 'paid' WHERE id = @order`,
        `CREATE TRIGGER lu_orders_log ON lu_orders AFTER INSERT, UPDATE, DELETE AS BEGIN SET NOCOUNT ON; INSERT INTO lu_log (said) SELECT CONCAT('order ', id) FROM inserted; UPDATE lu_people SET city = 'Busy' WHERE id IN (SELECT person FROM deleted) AND name = 'Ada' END`,
        `INSERT INTO lu_people (name, city, boss) VALUES (N'Ada', 'London', NULL), (N'Grace', 'New York', 1), (N'Linus', NULL, 1), (N'Édith', 'Paris', 2)`,
        `INSERT INTO lu_orders VALUES (1, 1, 10.5, 'new'), (2, 1, 20, 'done'), (3, 2, 0.0001, 'new'), (4, 3, 7, 'new')`,
        `INSERT INTO lu_lines VALUES (1, 1, N'pen'), (1, 2, N'ink'), (2, 1, N'book'), (3, 1, N'lamp')`,
        `INSERT INTO lu_heap VALUES (1, N'same', 0.1), (1, N'same', 0.1), (2, NULL, NULL), (3, N'x', 1e300)`,
        `INSERT INTO lu_types VALUES (1, 255, 9223372036854775807, 1234567890123456789012345678.0123456789, -922337203685477.5808, 0.1, 1.7976931348623157e308, 1, 'ab', REPLICATE(CONVERT(varchar(max), 'x''y'), 9000), REPLICATE(CONVERT(nvarchar(max), ${HARD.mssql}), 300), ${HARD.mssql}, '0001-01-01', '23:59:59.9999999', '2026-01-02 03:04:05.997', '9999-12-31 23:59:59.9999999', '2026-01-02 03:04', '2026-01-02 03:04:05.1234567 +05:30', NEWID(), CONVERT(varbinary(max), REPLICATE(CONVERT(varchar(max), 'bytes'), 20000)), 0x00FF, '<a b="1"> x <c/></a>', geography::Point(47.6, -122.3, 4326), geometry::STGeomFromText('LINESTRING (1 1, 2 3)', 0), '/1/2/'), (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL), (3, 0, 0, 0, 0, 0, -0.0, 0, '', '', N'', N'', '2026-02-28', '00:00', '1753-01-01', '0001-01-01', '1900-01-01', '0001-01-01 00:00 +00:00', '00000000-0000-0000-0000-000000000000', 0x, 0x, '', NULL, NULL, '/')`,
        `CREATE SEQUENCE lu_seq AS INT START WITH 10`,
    ],
    oracle: [
        `CREATE TABLE lu_people (id NUMBER GENERATED ALWAYS AS IDENTITY CONSTRAINT PK_lu_people PRIMARY KEY, name NVARCHAR2(60) NOT NULL, city VARCHAR2(30) DEFAULT 'Paris', boss NUMBER CONSTRAINT FK_lu_people_boss REFERENCES lu_people(id), shout AS (UPPER(name)))`,
        `CREATE TABLE lu_orders (id NUMBER(9) CONSTRAINT PK_lu_orders PRIMARY KEY, person NUMBER CONSTRAINT FK_lu_orders_person REFERENCES lu_people(id) ON DELETE CASCADE, total NUMBER(12,4) CONSTRAINT CK_lu_orders_total CHECK (total >= 0), state VARCHAR2(12) DEFAULT 'new' NOT NULL)`,
        `CREATE TABLE lu_lines (order_id NUMBER(9) NOT NULL, line NUMBER(9) NOT NULL, what NVARCHAR2(40), CONSTRAINT PK_lu_lines PRIMARY KEY (order_id, line), CONSTRAINT FK_lu_lines_order FOREIGN KEY (order_id) REFERENCES lu_orders(id) ON DELETE CASCADE)`,
        `CREATE TABLE lu_log (at NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, said NVARCHAR2(100))`,
        `CREATE TABLE lu_heap (a NUMBER, b NVARCHAR2(20), c BINARY_DOUBLE)`,
        `CREATE TABLE lu_types (id NUMBER PRIMARY KEY, n NUMBER, dec NUMBER(38,10), fl FLOAT, bf BINARY_FLOAT, bd BINARY_DOUBLE, yes BOOLEAN, c CHAR(5), v VARCHAR2(4000), nv NVARCHAR2(2000), cl CLOB, ncl NCLOB, d DATE, ts TIMESTAMP(9), tz TIMESTAMP(9) WITH TIME ZONE, tl TIMESTAMP(6) WITH LOCAL TIME ZONE, ym INTERVAL YEAR(4) TO MONTH, ds INTERVAL DAY(9) TO SECOND(9), rw RAW(2000), b BLOB, x XMLTYPE, j JSON, vec VECTOR)`,
        `CREATE INDEX lu_orders_state ON lu_orders (state, total)`,
        `CREATE UNIQUE INDEX lu_people_name ON lu_people (name)`,
        `CREATE VIEW lu_totals AS SELECT person, SUM(total) AS total FROM lu_orders GROUP BY person`,
        `CREATE PROCEDURE lu_pay (p_order IN NUMBER) AS BEGIN UPDATE lu_orders SET state = 'paid' WHERE id = p_order; END;`,
        `CREATE TRIGGER lu_orders_log AFTER INSERT OR UPDATE OR DELETE ON lu_orders FOR EACH ROW BEGIN INSERT INTO lu_log (said) VALUES ('order ' || NVL(:NEW.id, :OLD.id)); END;`,
        `INSERT INTO lu_people (name, city, boss) SELECT 'Ada', 'London', NULL FROM dual`,
        `INSERT INTO lu_people (name, city, boss) SELECT 'Grace', 'New York', 1 FROM dual`,
        `INSERT INTO lu_people (name, city, boss) SELECT 'Linus', NULL, 1 FROM dual`,
        `INSERT INTO lu_people (name, city, boss) SELECT N'Édith', 'Paris', 2 FROM dual`,
        `INSERT INTO lu_orders SELECT 1, 1, 10.5, 'new' FROM dual UNION ALL SELECT 2, 1, 20, 'done' FROM dual UNION ALL SELECT 3, 2, 0.0001, 'new' FROM dual UNION ALL SELECT 4, 3, 7, 'new' FROM dual`,
        `INSERT INTO lu_lines SELECT 1, 1, 'pen' FROM dual UNION ALL SELECT 1, 2, 'ink' FROM dual UNION ALL SELECT 2, 1, 'book' FROM dual UNION ALL SELECT 3, 1, 'lamp' FROM dual`,
        `INSERT INTO lu_heap SELECT 1, 'same', 0.1 FROM dual UNION ALL SELECT 1, 'same', 0.1 FROM dual UNION ALL SELECT 2, NULL, NULL FROM dual UNION ALL SELECT 3, 'x', 1e300d FROM dual`,
        `DECLARE long_text CLOB; bytes BLOB; piece RAW(2000) := UTL_RAW.COPIES(HEXTORAW('00FF10A5'), 500); BEGIN
           DBMS_LOB.CREATETEMPORARY(long_text, TRUE); DBMS_LOB.CREATETEMPORARY(bytes, TRUE);
           FOR i IN 1 .. 400 LOOP DBMS_LOB.APPEND(long_text, TO_CLOB(${HARD.oracle})); END LOOP;
           FOR i IN 1 .. 20 LOOP DBMS_LOB.APPEND(bytes, piece); END LOOP;
           INSERT INTO lu_types VALUES (1, 1/3, 1234567890123456789012345678.0123456789, 0.1, 0.1f, BINARY_DOUBLE_NAN, TRUE, 'ab', RPAD('x''y', 4000, 'x''y'), ${HARD.oracle}, long_text, long_text, DATE '-0044-03-15', TIMESTAMP '2026-01-02 03:04:05.123456789',
             TIMESTAMP '2026-01-02 03:04:05.123456789 Europe/Paris', TIMESTAMP '2026-01-02 03:04:05.123456 +05:30', INTERVAL '-12-3' YEAR(4) TO MONTH, INTERVAL '-100000 02:03:04.123456789' DAY(9) TO SECOND(9), piece, bytes, XMLTYPE('<a b="1"> x <c/></a>'), JSON('{"a": [1, 2.50, "it''s"], "b": null}'), TO_VECTOR('[1, 2.5, -3e-7]'));
           INSERT INTO lu_types (id) VALUES (2);
           INSERT INTO lu_types (id, n, bf, bd, yes, cl, ncl, b, j) VALUES (3, 0, -0.0f, BINARY_DOUBLE_INFINITY, FALSE, EMPTY_CLOB(), EMPTY_CLOB(), EMPTY_BLOB(), JSON('[]'));
         END;`,
        `CREATE SEQUENCE lu_seq START WITH 10`,
    ],
};

const both = (name: string, sql: string, more: Partial<UndoCase> = {}): Record<Dialect, UndoCase> => ({ mssql: { name, sql, ...more }, oracle: { name, sql, ...more } });
const each = (name: string, mssql: string | Partial<UndoCase>, oracle: string | Partial<UndoCase>): Record<Dialect, UndoCase> => {
    const of = (c: string | Partial<UndoCase>): UndoCase => ({ name, sql: '', ...(typeof c === 'string' ? { sql: c } : c) });
    return { mssql: of(mssql), oracle: of(oracle) };
};

/** Rows: every type, keys of every kind, cascades and triggers. */
export const ROW_CASES: Record<Dialect, UndoCase>[] = [
    both('an UPDATE', `UPDATE lu_people SET city = 'Oslo' WHERE id > 1`),
    both('an UPDATE that sets a NULL and quotes', `UPDATE lu_people SET city = NULL, name = 'O''Hara' WHERE id = 2`),
    both('a DELETE that cascades two tables down', `DELETE FROM lu_people WHERE id = 3`),
    both('a DELETE with a trigger that writes to other tables', `DELETE FROM lu_orders WHERE id IN (1, 3)`),
    both('an UPDATE with a trigger', `UPDATE lu_orders SET total = total * 2, state = 'done' WHERE person = 1`),
    both('an INSERT that gets its number', `INSERT INTO lu_people (name) VALUES ('Ken')`),
    both('an INSERT with a key', `INSERT INTO lu_orders (id, person, total) VALUES (9, 2, 1.25)`),
    both('a composite key', `UPDATE lu_lines SET what = 'changed' WHERE line = 1`),
    both('a changed key', `UPDATE lu_lines SET line = 7 WHERE order_id = 1 AND line = 2`),
    both('every row of a composite key gone', `DELETE FROM lu_lines`),
    each('one of two rows that are alike', `UPDATE TOP (1) lu_heap SET b = N'other' WHERE a = 1`, `UPDATE lu_heap SET b = 'other' WHERE a = 1 AND ROWNUM = 1`),
    both('a DELETE without a key', `DELETE FROM lu_heap WHERE a = 1 OR b IS NULL`),
    both('an INSERT without a key', `INSERT INTO lu_heap (a, b) VALUES (1, 'same')`),
    both('every type deleted', `DELETE FROM lu_types`),
    each('every type changed', `UPDATE lu_types SET tiny = 1, big = 1, dec = 1, cash = 1, r = 1, f = 1, yes = 0, c = 'z', t = 'z', n = 'z', nt = 'z', d = '2020-01-01', tm = '01:00', dt = '2020-01-01', dt2 = '2020-01-01', sdt = '2020-01-01', dto = '2020-01-01', g = NEWID(), b = 0x01, img = 0x01, x = '<z/>', geo = NULL, shape = NULL, tree = '/9/'`,
        `UPDATE lu_types SET n = 1, dec = 1, fl = 1, bf = 1, bd = 1, yes = FALSE, c = 'z', v = 'z', nv = 'z', cl = 'z', ncl = 'z', d = SYSDATE, ts = SYSTIMESTAMP, tz = SYSTIMESTAMP, tl = SYSTIMESTAMP, ym = NULL, ds = NULL, rw = HEXTORAW('01'), b = HEXTORAW('01'), x = XMLTYPE('<z/>'), j = JSON('1'), vec = TO_VECTOR('[9]')`),
    each('a MERGE', `MERGE INTO lu_orders AS o USING (VALUES (1, 5.5), (8, 6.5)) AS s (id, total) ON o.id = s.id WHEN MATCHED THEN UPDATE SET total = s.total WHEN NOT MATCHED BY TARGET THEN INSERT (id, person, total) VALUES (s.id, 1, s.total) WHEN NOT MATCHED BY SOURCE AND o.id = 4 THEN DELETE`,
        `MERGE INTO lu_orders o USING (SELECT 1 AS id, 5.5 AS total FROM dual UNION ALL SELECT 8, 6.5 FROM dual) s ON (o.id = s.id) WHEN MATCHED THEN UPDATE SET total = s.total WHEN NOT MATCHED THEN INSERT (id, person, total) VALUES (s.id, 1, s.total)`),
    each('an UPDATE by alias over a join', `UPDATE o SET state = 'late' FROM lu_orders o JOIN lu_people p ON p.id = o.person WHERE p.name = N'Ada'`,
        `UPDATE lu_orders o SET o.state = 'late' WHERE EXISTS (SELECT 1 FROM lu_people p WHERE p.id = o.person AND p.name = 'Ada')`),
    each('a DELETE through WITH, or through a query', `WITH last AS (SELECT TOP (1) * FROM lu_lines ORDER BY order_id DESC) DELETE FROM last`, `DELETE FROM (SELECT * FROM lu_lines WHERE what = 'lamp')`),
    each('rows moved with OUTPUT INTO, or INSERT ALL', `DELETE FROM lu_heap OUTPUT deleted.b INTO lu_log (said) WHERE a = 3`, `INSERT ALL INTO lu_heap (a, b) VALUES (id, 'all') INTO lu_log (said) VALUES (name) SELECT id, name FROM lu_people`),
    each('a procedure', `EXEC lu_pay @order = 1`, `CALL lu_pay(1)`),
    each('a block of code', `DECLARE @n INT = 2; IF @n = 2 BEGIN UPDATE lu_orders SET total = @n; DELETE FROM lu_heap END`, `DECLARE n NUMBER := 2; BEGIN UPDATE lu_orders SET total = n; DELETE FROM lu_heap; END;`),
    each('TRUNCATE', `TRUNCATE TABLE lu_heap`, `TRUNCATE TABLE lu_heap`),
    each('a script of several', `UPDATE lu_people SET city = 'A' WHERE id = 1; DELETE FROM lu_orders WHERE id = 4; INSERT INTO lu_heap (a) VALUES (77)`, `UPDATE lu_people SET city = 'A' WHERE id = 1; DELETE FROM lu_orders WHERE id = 4; INSERT INTO lu_heap (a) VALUES (77)`),
];

/** The schema itself. */
export const SCHEMA_CASES: Record<Dialect, UndoCase>[] = [
    each('CREATE TABLE', `CREATE TABLE lu_new (id INT PRIMARY KEY, a INT REFERENCES lu_people(id)); CREATE INDEX lu_new_a ON lu_new (a)`, `CREATE TABLE lu_new (id NUMBER PRIMARY KEY, a NUMBER REFERENCES lu_people(id))`),
    each('a table made from a query', `SELECT id, name INTO lu_copy FROM lu_people`, `CREATE TABLE lu_copy AS SELECT id, name FROM lu_people`),
    each('DROP TABLE with keys, indexes, a trigger and rows', `DROP TABLE lu_lines; DROP TABLE lu_orders`, `DROP TABLE lu_orders CASCADE CONSTRAINTS`),
    each('DROP TABLE without a key', `DROP TABLE lu_heap`, `DROP TABLE lu_heap`),
    each('DROP TABLE with every type', `DROP TABLE lu_types`, `DROP TABLE lu_types PURGE`),
    each('DROP TABLE that counts by itself', `DROP TABLE lu_log`, `DROP TABLE lu_log PURGE`),
    each('ADD a column', `ALTER TABLE lu_people ADD age INT NOT NULL CONSTRAINT DF_lu_people_age DEFAULT (7)`, `ALTER TABLE lu_people ADD (age NUMBER DEFAULT 7 NOT NULL)`),
    each('DROP a column with values', `ALTER TABLE lu_lines DROP COLUMN what`, `ALTER TABLE lu_lines DROP COLUMN what`),
    each('DROP a column with a default', `ALTER TABLE lu_people DROP CONSTRAINT DF_lu_people_city; ALTER TABLE lu_people DROP COLUMN city`, `ALTER TABLE lu_people DROP COLUMN city`),
    each('DROP a column of a table without a key', `ALTER TABLE lu_heap DROP COLUMN b`, `ALTER TABLE lu_heap DROP COLUMN b`),
    each('a type changed', `ALTER TABLE lu_lines ALTER COLUMN what NVARCHAR(200) NOT NULL`, `ALTER TABLE lu_lines MODIFY (what NVARCHAR2(200) NOT NULL)`),
    each('NOT NULL taken off', { sql: `ALTER TABLE lu_heap ALTER COLUMN b NVARCHAR(20) NULL; ALTER TABLE lu_types ALTER COLUMN tiny INT` }, `ALTER TABLE lu_orders MODIFY (state NULL)`),
    each('a default changed', `ALTER TABLE lu_people DROP CONSTRAINT DF_lu_people_city; ALTER TABLE lu_people ADD CONSTRAINT DF_lu_people_city DEFAULT ('Rome') FOR city`, `ALTER TABLE lu_people MODIFY (city DEFAULT 'Rome')`),
    each('a column renamed', `EXEC sp_rename 'lu_lines.what', 'thing', 'COLUMN'`, `ALTER TABLE lu_lines RENAME COLUMN what TO thing`),
    each('a table renamed', { sql: `EXEC sp_rename 'lu_heap', 'lu_pile'` }, `ALTER TABLE lu_heap RENAME TO lu_pile`),
    each('an index made', `CREATE UNIQUE INDEX lu_lines_what ON lu_lines (what)`, `CREATE UNIQUE INDEX lu_lines_what ON lu_lines (what)`),
    each('an index dropped', `DROP INDEX lu_orders_state ON lu_orders`, `DROP INDEX lu_orders_state`),
    each('a check dropped', `ALTER TABLE lu_orders DROP CONSTRAINT CK_lu_orders_total`, `ALTER TABLE lu_orders DROP CONSTRAINT CK_lu_orders_total`),
    each('a foreign key dropped', `ALTER TABLE lu_orders DROP CONSTRAINT FK_lu_orders_person`, `ALTER TABLE lu_orders DROP CONSTRAINT FK_lu_orders_person`),
    each('a key added', `ALTER TABLE lu_people ADD CONSTRAINT UQ_lu_people UNIQUE (id, name)`, `ALTER TABLE lu_people ADD CONSTRAINT UQ_lu_people UNIQUE (id, name)`),
    each('a view changed', `ALTER VIEW lu_totals AS SELECT 1 AS one`, `CREATE OR REPLACE VIEW lu_totals AS SELECT 1 AS one FROM dual`),
    each('a view dropped', `DROP VIEW lu_totals`, `DROP VIEW lu_totals`),
    each('a view made', `CREATE VIEW lu_seen AS SELECT id FROM lu_people`, `CREATE VIEW lu_seen AS SELECT id FROM lu_people`),
    each('a procedure changed', `ALTER PROCEDURE lu_pay @order INT AS DELETE FROM lu_orders WHERE id = @order`, `CREATE OR REPLACE PROCEDURE lu_pay (p_order IN NUMBER) AS BEGIN DELETE FROM lu_orders WHERE id = p_order; END;`),
    each('a procedure dropped', `DROP PROCEDURE lu_pay`, `DROP PROCEDURE lu_pay`),
    each('a trigger dropped', `DROP TRIGGER lu_orders_log`, `DROP TRIGGER lu_orders_log`),
    each('a sequence dropped', `DROP SEQUENCE lu_seq`, `DROP SEQUENCE lu_seq`),
    each('GRANT is refused', { sql: `GRANT SELECT ON lu_people TO public`, refused: /permission/i, back: ['REVOKE SELECT ON lu_people FROM public'] }, { sql: `GRANT SELECT ON lu_people TO public`, refused: /permission/i, back: ['REVOKE SELECT ON lu_people FROM public'] }),
];

/** What a run of these leaves behind, gone. */
export async function clearUndo(server: TestServer, dialect: Dialect): Promise<void> {
    if (dialect === 'mssql') {
        await server.run(["DECLARE @sql NVARCHAR(MAX) = N''; SELECT @sql += N'ALTER TABLE ' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N'; ' FROM sys.foreign_keys WHERE OBJECT_NAME(parent_object_id) LIKE N'lu[_]%'; EXEC (@sql)"]);
        const kinds: Record<string, string> = { V: 'VIEW', P: 'PROCEDURE', U: 'TABLE', SO: 'SEQUENCE' };
        for (const [name, type] of await server.rows("SELECT name, type FROM sys.objects WHERE name LIKE 'lu[_]%' AND type IN ('V', 'P', 'U', 'SO')")) await server.rows(`DROP ${kinds[String(type).trim()]} [${String(name).replace(/]/g, ']]')}]`);
        return;
    }
    for (const [name, type] of await server.rows("SELECT object_name, object_type FROM user_objects WHERE UPPER(object_name) LIKE 'LU\\_%' ESCAPE '\\' AND object_type IN ('TABLE', 'VIEW', 'PROCEDURE', 'SEQUENCE')")) {
        await server.rows(`DROP ${type} "${name}"${type === 'TABLE' ? ' CASCADE CONSTRAINTS PURGE' : ''}`);
    }
    await server.rows('PURGE RECYCLEBIN');
}

export async function undoChecks(check: Check, server: TestServer, dialect: Dialect, only?: RegExp): Promise<void> {
    await clearUndo(server, dialect);
    for (const sql of SETUP[dialect]) await server.rows(sql);
    for (const c of [...ROW_CASES, ...SCHEMA_CASES]) if (!only || only.test(c[dialect].name)) await undoCase(check, server, dialect, 'lu_', c[dialect]);
    await clearUndo(server, dialect);
}

/** Names, keys and states that trip up what looks right on plain tables. */
export async function undoEdges(check: Check, server: TestServer, dialect: Dialect): Promise<void> {
    const ora = dialect === 'oracle';
    const say = (work: Promise<unknown>) => work.then(() => 'done', (e: Error) => e.message);
    await clearUndo(server, dialect);
    const text = ora ? 'VARCHAR2(40)' : 'NVARCHAR(40)';
    const odd = ora ? `"lu_o'dd ]t.x"` : `[lu_o'dd ]]t.x]`;
    const oddColumn = ora ? `"a ]b'c"` : `[a ]]b'c]`;
    const day = (d: string) => (ora ? `TO_DATE('${d}', 'YYYY-MM-DD')` : `'${d}'`);
    for (const sql of [
        `CREATE TABLE ${odd} (${oddColumn} ${text} PRIMARY KEY, ${ora ? '"select"' : '[select]'} ${text})`,
        `INSERT INTO ${odd} VALUES ('it''s', 'x')`,
        `CREATE TABLE lu_dates (d DATE, code ${ora ? 'RAW(16)' : 'UNIQUEIDENTIFIER'}, amount ${ora ? 'NUMBER(20,6)' : 'DECIMAL(20,6)'}, note ${text}, PRIMARY KEY (d, code, amount))`,
        `INSERT INTO lu_dates VALUES (${day('2026-01-02')}, ${ora ? "HEXTORAW('00FF')" : "'6F9619FF-8B86-D011-B42D-00C04FC964FF'"}, 0.000001, 'a')`,
        `INSERT INTO lu_dates VALUES (${day('2026-01-02')}, ${ora ? "HEXTORAW('00FF')" : "'6F9619FF-8B86-D011-B42D-00C04FC964FF'"}, 0.000002, 'b')`,
        `CREATE TABLE lu_top (id INT PRIMARY KEY, name ${text})`,
        `CREATE TABLE lu_sub (id INT PRIMARY KEY, top_id INT REFERENCES lu_top(id) ON DELETE CASCADE)`,
        `INSERT INTO lu_top VALUES (1, 'one')`,
        `INSERT INTO lu_top VALUES (2, 'two')`,
        `CREATE VIEW lu_door AS SELECT id, name FROM lu_top`,
        ora
            ? `CREATE TRIGGER lu_door_in INSTEAD OF INSERT ON lu_door FOR EACH ROW BEGIN INSERT INTO lu_top (id, name) VALUES (:NEW.id + 100, :NEW.name); END;`
            : `CREATE TRIGGER lu_door_in ON lu_door INSTEAD OF INSERT AS INSERT INTO lu_top (id, name) SELECT id + 100, name FROM inserted`,
    ]) await server.rows(sql);
    const case_ = (name: string, sql: string, more: Partial<UndoCase> = {}) => undoCase(check, server, dialect, 'lu', { name, sql, ...more });

    await case_('names with quotes and brackets in them', `UPDATE ${odd} SET ${ora ? '"select"' : '[select]'} = 'y' WHERE ${oddColumn} = 'it''s'`);
    await case_('a DELETE by such a name', `DELETE FROM ${odd}`);
    await case_('a table with such a name dropped', `DROP TABLE ${odd}${ora ? ' PURGE' : ''}`);
    await case_('a key of a date, an id and a decimal', `UPDATE lu_dates SET note = 'z' WHERE amount = 0.000002`);
    await case_('a DELETE by that key', `DELETE FROM lu_dates WHERE amount < 1`);
    await case_('an INSERT through a view with a trigger of its own', `INSERT INTO lu_door (id, name) VALUES (5, 'five')`);
    await case_('an UPDATE of a view', `UPDATE lu_door SET name = 'uno' WHERE id = 1`);
    if (!ora) {
        await case_('another database', `CREATE TABLE #lu_t (id INT); INSERT INTO #lu_t VALUES (1)`, { refused: /temporary/i });
        const elsewhere = await changed(server, dialect, `UPDATE tempdb.dbo.lu_gone SET a = 1`).then(() => 'ran', (e: Error) => e.message);
        check('undo: a table of another database is not taken for one of this', /Invalid object name/.test(elsewhere), elsewhere);
    }

    // Newer work is never overwritten.
    const first = await changed(server, dialect, `UPDATE lu_top SET name = 'mine'`);
    await server.rows(`UPDATE lu_top SET name = 'theirs' WHERE id = 1`);
    const plan = await planChangeFrom(first.record as UndoRecord, async (sql) => ({ rows: await server.rows(sql) }));
    await undone(server, first.record as UndoRecord);
    const names = JSON.stringify((await server.rows('SELECT name FROM lu_top ORDER BY id')).map((r) => r[0]));
    check('undo: a row changed since is left alone, and the rest goes back', plan.skipped === 1 && names === '["theirs","two"]', `${plan.skipped} ${names}`);

    const added = await changed(server, dialect, `INSERT INTO lu_top (id, name) VALUES (3, 'three')`);
    await server.rows('INSERT INTO lu_sub (id, top_id) VALUES (1, 3)');
    const blocked = await say(undone(server, added.record as UndoRecord));
    check('undo: a row that newer rows depend on is not deleted from under them', /newer row/.test(blocked), blocked);

    const made = await changed(server, dialect, `ALTER TABLE lu_top ADD ${ora ? '(extra NUMBER)' : 'extra INT'}`);
    await server.rows('UPDATE lu_top SET extra = 5 WHERE id = 1');
    const kept = await say(undone(server, made.record as UndoRecord));
    check('undo: a new column that has been filled since is kept', /changed again since/.test(kept), kept);

    // Inside a transaction the user has open, the picture is of that transaction.
    const held = inSession(server);
    const begin = ora ? 'SET TRANSACTION READ WRITE' : 'BEGIN TRANSACTION';
    await held(begin);
    await held(`UPDATE lu_top SET name = 'open' WHERE id = 2`);
    const statement = classifyStatement(`UPDATE lu_top SET name = 'later' WHERE id = 2`, dialect);
    let record: UndoRecord | null = null;
    const source: UndoSource = { dialect, read: async (sql) => ({ columns: [], rows: await held(sql), rowsAffected: 0 }), columns: async () => [] };
    const { undo } = await prepareUndoFor(source, statement, 'live', async (r) => ((record = r), r.id), { around: true, open: true });
    const locks = undo?.around?.queries.filter((q) => /UPDLOCK/.test(q)).length;
    const looks = async () => Promise.all((undo?.around?.queries ?? []).map((q) => held(q)));
    const before = await looks();
    await held(statement.sql);
    await undo?.around?.taken(before, await looks());
    await held('COMMIT');
    if (record) await undone(server, record);
    const now = String((await server.rows('SELECT name FROM lu_top WHERE id = 2'))[0][0]);
    check('undo: inside an open transaction, back to what that transaction had', now === 'open' && locks === 0, `${now}, ${locks} locks`);
    // Last, since every picture from here on has 6,000 more rows in it.
    for (const sql of [
        `CREATE TABLE lu_many (id INT PRIMARY KEY, n INT)`,
        ora ? `INSERT INTO lu_many SELECT LEVEL, 0 FROM dual CONNECT BY LEVEL <= 6000` : `INSERT INTO lu_many SELECT TOP (6000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), 0 FROM sys.all_columns a CROSS JOIN sys.all_columns b`,
    ]) await server.rows(sql);
    await case_('a few rows of a table too large to picture', `UPDATE lu_many SET n = 1 WHERE id <= 3`);
    await case_('a row deleted from it', `DELETE FROM lu_many WHERE id = 7`);
    await case_('a row added to it', `INSERT INTO lu_many (id, n) VALUES (9000, 1)`);
    await case_('5,000 rows', `UPDATE lu_many SET n = 2 WHERE id <= 5000`);
    await case_('more rows than are kept', `UPDATE lu_many SET n = 3`, { refused: /too many|5,000/i, back: ['UPDATE lu_many SET n = 0'] });
    if (!ora) {
        await case_('a TOP that says less than its WHERE', `UPDATE TOP (2) lu_many SET n = 4 WHERE id > 5990`);
    }
    // Rows that go, or change, with others by a foreign key.
    await server.rows('DROP TABLE lu_many' + (ora ? ' PURGE' : ''));
    if (ora) {
        for (const sql of [
            `CREATE TABLE lu_tree (id INT PRIMARY KEY, boss INT REFERENCES lu_tree (id) ON DELETE CASCADE, lead_id INT REFERENCES lu_tree (id) ON DELETE SET NULL)`,
            `CREATE TABLE lu_leaf (id INT PRIMARY KEY, tree INT REFERENCES lu_tree (id) ON DELETE CASCADE)`,
            `INSERT INTO lu_tree SELECT LEVEL, NULL, NULL FROM dual CONNECT BY LEVEL <= 6000`,
            `INSERT INTO lu_leaf SELECT LEVEL, LEVEL FROM dual CONNECT BY LEVEL <= 6000`,
            `UPDATE lu_tree SET boss = CASE WHEN id <= 110 THEN 100 WHEN id <= 115 THEN 101 ELSE 111 END WHERE id BETWEEN 101 AND 116`,
            `UPDATE lu_tree SET lead_id = 111 WHERE id BETWEEN 201 AND 205`,
        ]) await server.rows(sql);
        await case_('a delete that takes three levels of its own large table along, and what refers to those', `DELETE FROM lu_tree WHERE id = 100`);
        await case_('an update of a row that others of its large table refer to', `UPDATE lu_tree SET boss = 3 WHERE id = 100`);
    } else {
        for (const sql of [
            `CREATE TABLE lu_head (id INT PRIMARY KEY, name VARCHAR(20))`,
            `CREATE TABLE lu_part (id INT PRIMARY KEY, head INT REFERENCES lu_head (id) ON UPDATE CASCADE ON DELETE CASCADE)`,
            `INSERT INTO lu_head VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e')`,
            `INSERT INTO lu_part VALUES (1, 1), (2, 2), (3, 3), (4, 4), (11, 1)`,
        ]) await server.rows(sql);
        await case_('a key and a value, with rows that refer to it', `UPDATE lu_head SET id = 9, name = 'z' WHERE id = 1`);
        await case_('keys that all move by one, with rows that refer to them', `UPDATE lu_head SET id = id - 1 WHERE id <= 4`);
        await case_('the same with a value', `UPDATE lu_head SET id = id - 1, name = 'z' WHERE id <= 4`);
    }
    await clearUndo(server, dialect);
}
