// Masking against real servers: the names in a question
// are looked up with the SQL the app runs, on tables listed by the app's own
// clients. SQLite is covered in selftest.ts. What differs here is what a
// server adds: tables in other schemas, collations, padded and encoded text.
//
// MySQL and MariaDB need EVAL_MYSQL_URL, Postgres EVAL_POSTGRES_URL. SQL
// Server and Oracle run from serverSelftest.ts.

import { serializeSchema } from '../promptBuilder';
import type { DatabaseSchema } from '../schemaTypes';
import { levelBy, type ColumnChoice, type ColumnLevel } from '../privacy/columns';
import { lookUpValues } from '../privacy/lookup';
import { resultColumns } from '../privacy/resultColumns';
import { HIDDEN, MaskSession, maskQuestion, maskRows, maskSql, type MaskContext } from '../privacy/session';
import { isKnownTable, tablesNamed } from '../privacy/tables';
import { quoteName } from '../sqlDialect';
import { aiSchemaOf } from './aiSchema';
import type { DbClient } from './client';
import { asTheAppReads } from './mysqlAppRows';
import type { RunOptions, RunResponse } from './native';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Exec = (sql: string) => Promise<unknown[][]>;

const PEOPLE = new Set(['customers', 'staff', 'members', 'clients', 'key contacts']);

const OWN = 'litedb_mask_home';
const SECOND = 'litedb_mask_crm';

type Server = 'postgres' | 'mysql' | 'mssql' | 'oracle';

/** Text that compares byte by byte, or is padded: the kinds a comparison could miss a name in. */
const ODD: Record<Server, { bytes: string; exact: string; document: string }> = {
    postgres: { bytes: 'CHAR(60)', exact: 'VARCHAR(60)', document: 'TEXT' },
    mysql: { bytes: 'VARCHAR(60) CHARACTER SET latin1 COLLATE latin1_bin', exact: 'VARCHAR(60) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', document: 'JSON' },
    mssql: { bytes: 'VARCHAR(60) COLLATE Latin1_General_BIN2', exact: 'NVARCHAR(60) COLLATE Latin1_General_BIN2', document: 'NVARCHAR(MAX)' },
    oracle: { bytes: 'CHAR(60)', exact: 'NVARCHAR2(60)', document: 'CLOB' },
};

/** The same people on every server, in the connection's own schema and in another one. */
export function fixtureSql(dialect: Server, HOME = OWN, OTHER = SECOND): string[] {
    const q = (name: string) => quoteName(name, dialect);
    const { bytes, exact, document } = ODD[dialect];
    return [
        `CREATE TABLE ${HOME}.customers (id INT PRIMARY KEY, first_name VARCHAR(50), last_name VARCHAR(50), company VARCHAR(50))`,
        `INSERT INTO ${HOME}.customers VALUES (1, 'Grace', 'Okoro', 'Blue Kite'), (2, 'Dara', 'O''Brien', 'Acme'), (3, 'Élodie', 'Martin', 'Acme'), (4, 'JOÃO', 'PEREIRA', 'Acme')`,
        `CREATE TABLE ${HOME}.staff (id INT PRIMARY KEY, full_name ${bytes})`,
        `INSERT INTO ${HOME}.staff VALUES (1, 'Björn Åkesson'), (2, 'Wanjiru Hoffmann')`,
        `CREATE TABLE ${HOME}.members (id INT PRIMARY KEY, member_name ${exact}, surname ${exact}, details ${document})`,
        `INSERT INTO ${HOME}.members VALUES (1, 'x', 'Adeyemi', '{"plan": "gold", "email": "funmi@example.com"}')`,
        `CREATE TABLE ${OTHER}.clients (id INT PRIMARY KEY, first_name VARCHAR(50), last_name ${dialect === 'postgres' || dialect === 'mysql' ? 'TEXT' : 'VARCHAR(80)'}, tier VARCHAR(50))`,
        `INSERT INTO ${OTHER}.clients VALUES (1, 'Zofia', 'Lindqvist', 'gold'), (2, 'Kwame', 'Rosenthal', 'gold'), (3, 'Kwame', 'Rosenthal', 'basic')`,
        `CREATE TABLE ${OTHER}.customers (id INT PRIMARY KEY, first_name VARCHAR(50), last_name VARCHAR(50), company VARCHAR(50))`,
        `INSERT INTO ${OTHER}.customers VALUES (1, 'Hassan', 'Delacroix', 'Red Fern')`,
        `CREATE TABLE ${OTHER}.${q('Key Contacts')} (id INT PRIMARY KEY, ${q('Full Name')} VARCHAR(60), username VARCHAR(60))`,
        `INSERT INTO ${OTHER}.${q('Key Contacts')} VALUES (1, 'Marisol Quispe', 'marisolq')`,
    ];
}

export async function exercise(check: Check, label: string, client: DbClient, exec: Exec, HOME = OWN, OTHER = SECOND): Promise<void> {
    const dialect = client.dialect as Server;
    /** A name as the catalog keeps it. */
    const N = (name: string) => (dialect === 'oracle' ? name.toUpperCase() : name);
    await client.refreshTables();
    const schema: DatabaseSchema = await aiSchemaOf(client, client.tables.filter((t) => (t.schema === HOME || t.schema === OTHER) && PEOPLE.has((t.table ?? '').toLowerCase())));
    const choices: Record<string, ColumnChoice> = {};
    // As levelFor in privacy/index.ts, with the choices held here, by name in lower case as the app keeps them.
    const levelOf = (column: string, tables: string[]): ColumnLevel =>
        levelBy({ auto: true, columns: choices }, column, [...new Set(tables.flatMap((t) => tablesNamed(t, schema)))], (t) => isKnownTable(t, schema));
    const refused: string[] = [];
    const read = async (sql: string) => {
        try {
            return await exec(sql);
        } catch (error) {
            refused.push(`${error instanceof Error ? error.message : String(error)}: ${sql}`);
            throw error;
        }
    };
    const ctx: MaskContext = { dialect, levelOf, patterns: {}, lookUp: (text) => lookUpValues(text, { schema, levelOf, read }) };
    const ask = async (question: string) => {
        const session = new MaskSession();
        return { sent: await maskQuestion(question, session, ctx), session };
    };

    for (const [what, question, expected] of [
        ['a first and a last name', 'how many orders has grace okoro placed?', 'how many orders has <name_1> <name_2> placed?'],
        ['a name with an apostrophe', "What is Dara O'Brien's plan?", "What is <name_1> <name_2>'s plan?"],
        ['a name with an accent, in lower case', 'is élodie martin active?', 'is <name_1> <name_2> active?'],
        ['a name the database writes in capitals', 'What did João Pereira buy?', 'What did <name_1> <name_2> buy?'],
        ['a full name in a column of another encoding or width', 'Is Björn Åkesson on leave?', 'Is <name_1> on leave?'],
        ['a name in another schema', 'Is Zofia Lindqvist on the gold plan?', 'Is <name_1> <name_2> on the gold plan?'],
        ['a name in another schema, in a table whose name both have', 'Who is Hassan Delacroix?', 'Who is <name_1> <name_2>?'],
        ['a name behind names that need quotes', 'Call marisol quispe today', 'Call <name_1> today'],
        ['a surname in a column that compares bytes', 'Where is adeyemi today?', 'Where is <name_1> today?'],
        ['a username', 'Reset marisolq please', 'Reset <username_1> please'],
    ] as const) {
        refused.length = 0;
        const { sent, session } = await ask(question);
        check(`${label}: ${what} is masked in a question`, sent === expected && session.valuesChecked, `${sent} | checked: ${session.valuesChecked}${refused.length ? ` | ${refused[0]}` : ''}`);
    }

    const one = (await ask('What plan is Zofia Lindqvist on?')).session.namesNote() ?? '';
    const two = (await ask('What plan is Kwame Rosenthal on?')).session.namesNote() ?? '';
    check(`${label}: the model is told which table in another schema a person is in, and how many`, one.includes(`one person in ${OTHER}.${N('clients')}`) && two.includes(`several people in ${OTHER}.${N('clients')}`), `${one} | ${two}`);

    // The table names the model is shown are ones the server accepts.
    const shown = serializeSchema(schema).split('\n').map((line) => /^table (.+?): /.exec(line)?.[1] ?? '');
    const broken: string[] = [];
    for (const name of shown) await exec(`SELECT 1 FROM ${name}`).catch((e: unknown) => broken.push(`${name}: ${String(e)}`));
    check(`${label}: every table name the model is shown can be queried as written`, shown.length === 6 && !broken.length, broken[0]);

    // Text that compares bytes, MariaDB's JSON included, goes to Star as text: masked, or kept back, like any other.
    const membersSql = `SELECT surname, details FROM ${HOME}.members`;
    const members = await client.query(membersSql);
    const toStar = async () => JSON.stringify(await maskRows(members.rows, resultColumns(membersSql, dialect, members.columns, levelOf, schema), new MaskSession(), ctx, () => '[binary]'));
    const masked = await toStar();
    check(`${label}: a name and a JSON document in columns that compare bytes are masked as text`, masked === JSON.stringify([['<name_1>', '{"plan": "gold", "email": "<email_1>"}']]), masked);
    choices['members.surname'] = 'hide';
    choices['members.details'] = 'hide';
    const hidden = await toStar();
    check(`${label}: ...and hidden, they are not sent`, hidden === JSON.stringify([[HIDDEN, HIDDEN]]), hidden);

    // What the user chose for a column holds however the query names its table.
    choices[`${OTHER.toLowerCase()}.clients.tier`] = 'hide';
    choices[`${OTHER.toLowerCase()}.customers.company`] = 'mask';
    const q = (name: string) => quoteName(name, dialect);
    const leaks: string[] = [];
    for (const [sql, secret] of [
        [`SELECT tier FROM ${OTHER}.clients`, 'gold'],
        [`SELECT c.tier AS p, c.id FROM ${OTHER}.clients c`, 'gold'],
        [`SELECT * FROM ${q(OTHER)}.${q(N('clients'))}`, 'gold'],
        [`SELECT clients.tier FROM ${OTHER}.clients JOIN ${HOME}.customers h ON h.id = clients.id`, 'gold'],
        [`SELECT company FROM ${OTHER}.customers`, 'Red Fern'],
    ] as const) {
        const result = await client.query(sql);
        const session = new MaskSession();
        const rows = await maskRows(result.rows, resultColumns(sql, dialect, result.columns, levelOf, schema), session, ctx, String);
        if (JSON.stringify(rows).includes(secret)) leaks.push(sql);
    }
    check(`${label}: a column the user hid or masks in another schema stays private in a result`, !leaks.length, leaks.join(' | '));
    const own = await maskRows([['Blue Kite']], resultColumns(`SELECT company FROM ${HOME}.customers`, dialect, ['company'], levelOf, schema), new MaskSession(), ctx, String);
    check(`${label}: ...and a table of the same name in the open schema is not caught by it`, JSON.stringify(own).includes('Blue Kite'), JSON.stringify(own));
    const typed = await maskSql(`SELECT id FROM ${OTHER}.customers WHERE company = 'Red Fern'`, new MaskSession(), ctx);
    check(`${label}: ...and in a query the user wrote`, !typed.includes('Red Fern'), typed);
}

const answered = (rows: unknown[][], columns: string[]): RunResponse => ({
    results: [{ statement: 0, columns, columnTypes: [], rows, returnsRows: true, rowsAffected: 0, truncated: false, elapsedMs: 0 } as unknown as RunResponse['results'][number]],
    errors: [],
    rolledBack: false,
    inTransaction: false,
    elapsedMs: 0,
});

export async function privacyServerChecks(check: Check): Promise<void> {
    process.stdout.write('\nmasking, on a server\n');

    const mysqlUrl = process.env.EVAL_MYSQL_URL;
    if (!mysqlUrl) process.stdout.write('  skip set EVAL_MYSQL_URL to run these against MySQL or MariaDB\n');
    else {
        const mysql = await import('mysql2/promise');
        const conn = await mysql.createConnection({ uri: mysqlUrl, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, jsonStrings: true });
        const run = async (sql: string) => {
            const [rows, fields] = await conn.query({ sql, rowsAsArray: true });
            return { rows: Array.isArray(rows) ? asTheAppReads(rows as unknown[][], fields ?? []) : [], columns: Array.isArray(rows) ? (fields ?? []).map((f) => f.name) : [] };
        };
        const drop = async () => { for (const s of [OWN, SECOND]) await run(`DROP DATABASE IF EXISTS ${s}`); };
        const { MySqlClient } = await import('./mysqlClient');
        class Live extends MySqlClient {
            async run(statements: string[], _options: RunOptions = {}): Promise<RunResponse> {
                const r = await run(statements[0]);
                return answered(r.rows, r.columns);
            }
        }
        try {
            await drop();
            for (const s of [OWN, SECOND]) await run(`CREATE DATABASE ${s} CHARACTER SET utf8mb4`);
            for (const sql of fixtureSql('mysql')) await run(sql);
            await run(`USE ${OWN}`);
            const client = new Live('mask-mysql', 'mask-mysql');
            await client.init();
            await exercise(check, client.mariadb ? 'MariaDB' : 'MySQL', client, async (sql) => (await run(sql)).rows);
        } catch (error) {
            check('MySQL: the masking checks ran to the end', false, String(error));
        } finally {
            await drop().catch(() => undefined);
            await conn.end();
        }
    }

    const pgUrl = process.env.EVAL_POSTGRES_URL;
    if (!pgUrl) process.stdout.write('  skip set EVAL_POSTGRES_URL to run these against Postgres\n');
    else {
        const pg = await import('pg');
        const conn = new pg.default.Client({ connectionString: pgUrl });
        await conn.connect();
        const run = async (sql: string) => {
            const r = await conn.query({ text: sql, rowMode: 'array' });
            return { rows: (r.rows ?? []) as unknown[][], columns: (r.fields ?? []).map((f) => f.name) };
        };
        const drop = async () => { for (const s of [OWN, SECOND]) await run(`DROP SCHEMA IF EXISTS ${s} CASCADE`); };
        const { PgClient } = await import('./pgClient');
        class Live extends PgClient {
            async run(statements: string[], _options: RunOptions = {}): Promise<RunResponse> {
                const r = await run(statements[0]);
                return answered(r.rows, r.columns);
            }
        }
        try {
            await drop();
            for (const s of [OWN, SECOND]) await run(`CREATE SCHEMA ${s}`);
            for (const sql of fixtureSql('postgres')) await run(sql);
            await run(`SET search_path TO ${OWN}`);
            const client = new Live('mask-pg', 'mask-pg');
            await client.init();
            await exercise(check, 'Postgres', client, async (sql) => (await run(sql)).rows);
        } catch (error) {
            check('Postgres: the masking checks ran to the end', false, String(error));
        } finally {
            await drop().catch(() => undefined);
            await conn.end();
        }
    }
}
