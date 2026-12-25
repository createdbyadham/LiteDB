// An agent on SQL Server and Oracle: the tools LiteDB --mcp serves, over the
// catalog it uses there (mcp/appDatabase.ts), against real servers. What a
// change is said to do, on the card and to the agent, is held against what the
// server says it did.

import { buildRequest } from '../../../mcp/src/approvalRequest';
import { TooManyChangesError } from '../../../mcp/src/catalog';
import type { ToolContext } from '../../../mcp/src/tools/query';
import { runApproved, runQuery } from '../../../mcp/src/tools/query';
import { describeTable, listTables } from '../../../mcp/src/tools/schema';
import { captureUndo } from '../../../mcp/src/undoCapture';
import { buildDiffQuery } from '../agentApproval';
import { previewStatement } from '../impactPreview';
import { AppSchemaDatabase } from '../mcp/appDatabase';
import { classifyStatement } from '../sqlClassifier';
import { DIALECT_NAMES } from '../sqlDialect';
import type { UndoRecord } from '../undoWrite';
import { clientOver, dropTables, OTHER_SCHEMA } from './serverClientChecks';
import type { TestServer } from './serverTestDriver';
import { undone } from './serverUndoChecks';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Dialect = 'mssql' | 'oracle';

/** A change, how many rows it is said to change (null: only an estimate) and how many are shown (null: none can be). */
type Form = [sql: string, exact: number | null, shown: number | null];

const LINES = { mssql: '[note text]', oracle: '"note text"' } as const;

const FORMS = (dialect: Dialect): Form[] => [
    ['DELETE FROM ag_lines WHERE id < 3', 2, 2],
    ['DELETE ag_lines WHERE id < 3', 2, 2],
    ["UPDATE ag_orders SET total = total + 1, state = 'x' WHERE id < 4", 3, 3],
    ['UPDATE ag_orders SET state = DEFAULT WHERE id = 1', 1, null],
    [`INSERT INTO ag_lines (id, order_id, ${LINES[dialect]}) VALUES (10, 1, 'a'), (11, 2, 'b')`, 2, 2],
    ['INSERT INTO ag_lines (id, order_id) SELECT id + 100, id FROM ag_orders WHERE id < 5 ORDER BY id', 4, 4],
    ['INSERT INTO ag_orders (id, state) VALUES (50, DEFAULT)', 1, null],
    ['DELETE FROM ag_lines', 6, 6],
    ['INSERT INTO ag_lines (id, order_id) SELECT id + 100, id FROM ag_orders UNION ALL SELECT 200, 1 FROM ag_orders WHERE id = 1', 31, 21],
    ...(dialect === 'mssql'
        ? ([
              ['DELETE x FROM ag_lines x WHERE x.id < 3', 2, 2],
              ['DELETE x FROM ag_lines x JOIN ag_orders o ON o.id = x.order_id WHERE o.total = 10', null, null],
              ['DELETE TOP (1) FROM ag_lines', null, null],
              ['DELETE TOP (1) FROM ag_lines WHERE id < 5', null, null],
              ['UPDATE x SET total = 2 FROM ag_orders x WHERE x.id < 3', 2, null],
              ['UPDATE dbo.ag_orders SET total = 0 OUTPUT inserted.id WHERE id < 6 OPTION (MAXDOP 1)', 5, 5],
              ['INSERT ag_lines (id, order_id) VALUES (12, 1)', 1, 1],
              ['INSERT INTO ag_lines (id, order_id) VALUES (NEXT VALUE FOR ag_seq, 1)', 1, null],
              ['INSERT INTO ag_lines WITH (TABLOCK) (id, order_id) VALUES (12, 1)', 1, null],
              ['WITH c AS (SELECT TOP (2) * FROM ag_lines ORDER BY id) DELETE FROM c', null, null],
              ['MERGE ag_lines t USING (SELECT 1 id) s ON s.id = t.id WHEN MATCHED THEN DELETE', null, null],
          ] as Form[])
        : ([
              ['DELETE FROM ag_lines x WHERE x.id < 3', 2, 2],
              ['UPDATE ag_orders o SET o.total = 2 WHERE o.id < 3', 2, 2],
              ['UPDATE ag_orders o SET total = (SELECT COUNT(*) FROM ag_lines l WHERE l.order_id = o.id) WHERE o.id < 3', 2, 2],
              ['INSERT ALL INTO ag_lines (id) VALUES (20) INTO ag_lines (id) VALUES (21) SELECT 1 FROM dual', null, null],
              ['INSERT INTO ag_lines (id, order_id) VALUES (ag_seq.NEXTVAL, 1)', 1, null],
              ['INSERT INTO ag_lines (id) WITH w AS (SELECT 77 a FROM dual) SELECT a FROM w', 1, 1],
              ['DELETE ag_lines x WHERE EXISTS (SELECT 1 FROM ag_orders o WHERE o.id = x.order_id AND o.total = 10)', 2, 2],
              ['MERGE INTO ag_lines t USING (SELECT 1 id FROM dual) s ON (s.id = t.id) WHEN MATCHED THEN UPDATE SET order_id = 1', null, null],
          ] as Form[])),
];

const clear = async (server: TestServer, dialect: Dialect) => {
    await dropTables(server, dialect, ['ag_lines', 'ag_orders'].map((t) => (dialect === 'oracle' ? t.toUpperCase() : t)));
    await server.run(['DROP SEQUENCE ag_seq']);
};

/** `other`: whether the second schema is there, with its table `clients`. */
export async function agentChecks(check: Check, server: TestServer, dialect: Dialect, other: boolean): Promise<void> {
    const ora = dialect === 'oracle';
    const N = (name: string) => (ora ? name.toUpperCase() : name);
    const text = ora ? 'VARCHAR2(20)' : 'NVARCHAR(20)';
    await clear(server, dialect);
    for (const sql of [
        `CREATE TABLE ag_orders (id INT PRIMARY KEY, state ${text} DEFAULT 'new' NOT NULL, total INT)`,
        `CREATE TABLE ag_lines (id INT PRIMARY KEY, order_id INT REFERENCES ag_orders(id), ${LINES[dialect]} ${text})`,
        'CREATE SEQUENCE ag_seq START WITH 500',
        ...Array.from({ length: 30 }, (_, i) => `INSERT INTO ag_orders VALUES (${i + 1}, '${['open', 'paid', 'sent'][i % 3]}', ${(i + 1) * 10})`),
        ...Array.from({ length: 6 }, (_, i) => `INSERT INTO ag_lines VALUES (${i + 1}, ${(i % 3) + 1}, 'n${i + 1}')`),
    ]) await server.rows(sql);

    const db = new AppSchemaDatabase(clientOver(server, dialect), true);
    let saved: UndoRecord | null = null;
    const save = async (r: UndoRecord) => ((saved = r), r.id);
    const ctx: ToolContext = {
        db,
        config: { dialect, target: 'live', connectionId: 'live', label: 'live', policy: 'guarded', maxRows: 50, embeddingModelId: '' },
        record: async () => undefined,
        undo: (statements) => captureUndo(db, statements, 'live', save),
    };
    const states = async () => JSON.stringify(await server.rows('SELECT id, state, total FROM ag_orders ORDER BY id'));

    const listed = (await listTables(ctx)).text;
    check('agents: tables are listed with their size and key', listed.includes(`${N('ag_orders')}, 3 columns, 30 rows, primary key: ${N('id')}`), listed);
    check('agents: and it says which SQL to write', listed.includes(`This is ${DIALECT_NAMES[dialect]}.`), listed);
    const described = (await describeTable(ctx, 'AG_ORDERS', true)).text;
    check('agents: a table is described whichever way its name is written, with the values a column holds', /values: open, paid, sent/.test(described) && /PRIMARY KEY/.test(described) && /DEFAULT 'new'/.test(described), described);
    const lines = (await describeTable(ctx, 'ag_lines', false)).text;
    check('agents: and with its foreign keys and indexes', lines.includes(`-> ${N('ag_orders')}.${N('id')}`) && /\(unique\) on/.test(lines), lines);
    if (other) {
        const name = `${OTHER_SCHEMA[dialect]}.${N('clients')}`;
        check('agents: a table of another schema goes by both names, and is counted', new RegExp(`${name}, \\d+ columns, \\d+ rows`).test(listed) && (await describeTable(ctx, name, true)).text.includes(N('last_name')), listed);
        const { undo, reason } = await captureUndo(db, [classifyStatement(`UPDATE ${name} SET tier = 'x'`, dialect)], 'live', async (r) => r.id);
        check('agents: a trigger whose code is hidden from the account is named as not covered by Undo', !!undo?.partial?.includes(`the trigger ${N('clients_log')}`), undo ? undo.partial : String(reason));
    }

    const read = (await runQuery(ctx, 'SELECT state, COUNT(*) AS n FROM ag_orders GROUP BY state ORDER BY state')).text;
    check('agents: a read runs', /open\s+10/.test(read) && /3 rows returned/.test(read), read);
    const before = await states();
    const preview = (await runQuery(ctx, "UPDATE ag_orders SET state = 'late' WHERE total > 250")).text;
    const token = /token: (\S+)/.exec(preview)?.[1] ?? '';
    check('agents: a write is held, with how many rows it would change, and its plan', /APPROVAL REQUIRED/.test(preview) && /affects: 5 rows of 30/.test(preview) && /plan: \S/.test(preview) && (await states()) === before, preview);
    const ran = await runApproved(ctx, token);
    check('agents: approved, it runs', !ran.isError && /5 rows changed/.test(ran.text) && (await server.rows("SELECT COUNT(*) FROM ag_orders WHERE state = 'late'"))[0][0] === 5, ran.text);
    if (saved) await undone(server, saved);
    check('agents: and Undo puts it back', !!saved && (await states()) === before, await states());

    const wrong: string[] = [];
    for (const [sql, exact, shown] of FORMS(dialect)) {
        const statement = classifyStatement(sql, dialect);
        const estimate = await previewStatement(statement, dialect, async (q) => (await db.read(q)).rows);
        const sample = buildDiffQuery(statement);
        const rows = sample && (await db.read(sample.sql).then((r) => r.rows.length, (e: Error) => e.message));
        const begin = dialect === 'oracle' ? 'SET TRANSACTION READ WRITE' : 'BEGIN TRANSACTION';
        const did = await server.run([begin, sql, 'ROLLBACK'], { session: true, continueOnError: true });
        const really = did.errors.length ? did.errors[0].message : did.results.reduce((sum, r) => sum + r.rowsAffected, 0);
        if (estimate.exactRows !== exact || (exact !== null && exact !== really) || (exact === null && estimate.estimatedRows === null) || rows !== shown || estimate.error) {
            wrong.push(`${sql}\n         says ${estimate.exactRows}, about ${estimate.estimatedRows}, shows ${rows}, did ${really} ${estimate.error ?? ''}`);
        }
    }
    check('agents: every form of a change is counted as the server counts it, or called an estimate', !wrong.length, wrong.join('\n       '));

    const held = (await runQuery(ctx, `UPDATE ag_orders SET total = 0 WHERE id < 3; DELETE FROM ag_lines WHERE id = 1`)).text;
    check('agents: two statements are two lines of one approval', /1\. UPDATE/.test(held) && /2\. DELETE/.test(held), held);
    const statement = classifyStatement('UPDATE ag_orders SET total = 0 WHERE id < 3', dialect);
    const estimates = [await previewStatement(statement, dialect, async (q) => (await db.read(q)).rows)];
    const card = await buildRequest(ctx, {
        token: 't', createdAt: Date.now(), estimates,
        decision: { statements: [statement], appliedPolicy: 'guarded', reason: '', kind: 'write', requireTypedConfirmation: false, worst: statement },
    } as never);
    const [shown] = card.statements;
    check('agents: the card shows the rows, old and new', shown.affectedRows === 2 && shown.diff?.rows.length === 2 && shown.diff.changes?.[0].values.join() === '0,0' && !card.noUndo, JSON.stringify(shown));

    const many = await db.writeAll(['UPDATE ag_orders SET total = 1'], { maxChanges: 10 }).then(() => 'ran', (e: unknown) => (e instanceof TooManyChangesError ? 'refused' : String(e)));
    check('agents: a write of more rows than allowed is rolled back', many === 'refused' && (await states()) === before, many);
    const both = ['CREATE TABLE ag_made (id INT)', 'INSERT INTO ag_nowhere VALUES (1)'];
    const refused = await db.writeAll(both).then(() => 'ran', (e: Error) => e.message);
    check(ora ? 'agents: what Oracle would commit partway is refused before it starts' : 'agents: a table made before a failure goes again', ora ? /^Oracle commits at CREATE/.test(refused) : /ag_nowhere/.test(refused), refused);
    check('agents: and nothing of it is left', !(await clientOver(server, dialect).refreshTables().then((all) => all.some((t) => t.name === N('ag_made')))));
    const locked = new AppSchemaDatabase(clientOver(server, dialect), false);
    check('agents: a read-only connection takes no write', /read-only/.test(await locked.write('DELETE FROM ag_lines').then(() => 'ran', (e: Error) => e.message)));
    await clear(server, dialect);
}
