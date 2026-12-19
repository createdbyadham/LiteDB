// Postgres columns whose type has a word like "int" in its name and holds
// something else: an enum called maintenance_status, an array, a range. Each is
// edited on a real server, from the text typed into the cell to the row read
// back. Needs EVAL_POSTGRES_URL.

import { parseCellText } from './cellParse';
import type { RunOptions, RunResponse } from './native';
import { runEach, type Exec } from './structureChecks';
import type { RowData } from '../types';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Equal = (name: string, actual: unknown, expected: unknown) => void;

const SCHEMA = 'litedb_pgtypes';
const TABLE = `${SCHEMA}.jobs`;

/** Column, its type, what it starts as, and what is typed over it. */
const COLUMNS: [name: string, type: string, before: string, typed: string][] = [
    ['state', `${SCHEMA}.maintenance_status`, 'open', 'done'],
    ['channel', `${SCHEMA}."Print Int"`, 'web', "it's print"],
    ['cycle', `${SCHEMA}.sprint`, 'one', 'two'],
    ['home', `${SCHEMA}.real_estate`, 'flat', 'house'],
    ['answer', `${SCHEMA}.boolean_like`, 'sure', 'nope'],
    ['amount', `${SCHEMA}.positive_int`, '1', '7'],
    ['sizes', 'integer[]', '{1,2}', '{1,2,3}'],
    ['prices', 'numeric(10,2)[]', '{1.50}', '{2.50,3.00}'],
    ['flags', 'boolean[]', '{t}', '{t,f}'],
    ['docs', 'jsonb[]', '{}', '{"{\\"a\\": 1}"}'],
    ['span', 'int8range', '[1,5)', '[2,9)'],
    ['plain', 'integer', '4', '5'],
    ['price', 'numeric(10,2)', '1.25', '2.75'],
    ['done', 'boolean', 'f', 'true'],
];

/**
 * Booleans and plain numbers as values, the rest as the server's own text, as
 * `cell` in src-tauri/src/db/postgres.rs has them. node-postgres would parse
 * an array too.
 */
function asTheAppReads(oid: number): (value: string) => unknown {
    if (oid === 16) return (value) => value === 't';
    if ([20, 21, 23, 700, 701].includes(oid)) return Number;
    return (value) => value;
}

export async function pgTypeChecks(check: Check, equal: Equal): Promise<void> {
    const url = process.env.EVAL_POSTGRES_URL;
    process.stdout.write('\nPostgres types named like a number\n');
    if (!url) {
        process.stdout.write('  skip set EVAL_POSTGRES_URL to run these against a server\n');
        return;
    }
    const pg = await import('pg');
    const conn = new pg.default.Client({ connectionString: url, types: { getTypeParser: (oid: number) => asTheAppReads(oid) } });
    await conn.connect();
    // One query at a time, as the app's own connection runs them.
    let queue: Promise<unknown> = Promise.resolve();
    const exec: Exec = async (sql) => {
        const turn = queue.then(() => conn.query({ text: sql, rowMode: 'array' }));
        queue = turn.catch(() => undefined);
        const result = await turn;
        return { columns: (result.fields ?? []).map((f) => f.name), rows: (result.rows ?? []) as unknown[][], affected: Number(result.rowCount ?? 0) };
    };
    const { PgClient } = await import('./pgClient');
    class Live extends PgClient {
        run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
            return runEach(statements, options, exec);
        }
    }
    const text = (value: string) => `'${value.replace(/'/g, "''")}'`;
    try {
        await exec(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await exec(`CREATE SCHEMA ${SCHEMA}`);
        for (const [name, values] of [['maintenance_status', "'open', 'done'"], ['"Print Int"', "'web', 'it''s print'"], ['sprint', "'one', 'two'"], ['real_estate', "'flat', 'house'"], ['boolean_like', "'sure', 'nope'"]]) {
            await exec(`CREATE TYPE ${SCHEMA}.${name} AS ENUM (${values})`);
        }
        await exec(`CREATE DOMAIN ${SCHEMA}.positive_int AS integer CHECK (VALUE > 0)`);
        await exec(`CREATE TABLE ${TABLE} (id integer PRIMARY KEY, ${COLUMNS.map(([name, type]) => `${name} ${type}`).join(', ')})`);
        await exec(`INSERT INTO ${TABLE} VALUES (1, ${COLUMNS.map(([, , before]) => text(before)).join(', ')})`);

        const client = new Live('pg-types', 'pg-types');
        await client.init();
        await client.refreshTables();
        const info = new Map((await client.getColumns(TABLE)).map((c) => [c.name, c]));
        const read = async (): Promise<RowData> => (await client.queryTable(TABLE, { limit: 10, offset: 0 })).rows[0];
        const refused: string[] = [];
        for (const [name, , , typed] of COLUMNS) {
            const row = await read();
            const parsed = parseCellText(info.get(name)!, typed);
            if (!parsed.ok) refused.push(parsed.error);
            else await client.updateRow(TABLE, row, { ...row, [name]: parsed.value }).catch((e: unknown) => refused.push(`${name}: ${e instanceof Error ? e.message : String(e)}`));
        }
        equal('an enum, a domain, an array and a range each take what is typed', refused, []);
        const after = await read();
        equal('...and the row holds it', COLUMNS.map(([name]) => String(after[name])), COLUMNS.map(([, , , typed]) => typed));
        check('a whole number column still refuses letters', !parseCellText(info.get('plain')!, '4x').ok);
    } catch (error) {
        check('the Postgres type checks ran to the end', false, error instanceof Error ? error.stack : String(error));
    } finally {
        await exec(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
        await conn.end();
    }
}
