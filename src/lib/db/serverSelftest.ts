// SQL Server and Oracle, on the servers themselves: the grid and structure
// editor, Undo, agents and masking. Apart from the other self-tests because
// they take minutes and need a server each:
//
//   EVAL_MSSQL_URL=mssql://sa:pw@127.0.0.1:1433/master npm run test:servers
//   EVAL_ORACLE_URL=oracle://me:pw@127.0.0.1:1521/FREEPDB1 npm run test:servers
//
// SQL Server runs them in a database they make. In Oracle a second schema is a
// second user, which takes an administrator: EVAL_ORACLE_SYSTEM_URL.
// `npm run test:servers -- undo agents` runs only those parts.

import { DIALECT_NAMES } from '../sqlDialect';
import { exercise, fixtureSql } from './privacyServerChecks';
import { agentChecks } from './serverAgentChecks';
import { dropScriptTables, scriptServerChecks } from './scriptServerChecks';
import { clientOver, gridChecks, OTHER_SCHEMA, ORACLE_OTHER } from './serverClientChecks';
import { openMsSqlForTests, openOracleForTests, type TestServer } from './serverTestDriver';
import { undoChecks, undoEdges } from './serverUndoChecks';

type Dialect = 'mssql' | 'oracle';

const DATABASE = 'litedb_checks';
const PARTS = ['grid', 'masking', 'agents', 'undo', 'edges', 'scripts'] as const;

const failed: string[] = [];
function check(name: string, condition: boolean, detail = ''): void {
    if (!condition) failed.push(name);
    process.stdout.write(condition ? `  ok   ${name}\n` : `  FAIL ${name}${detail ? `\n         ${detail.slice(0, 2000)}` : ''}\n`);
}

async function open(dialect: Dialect, url: string): Promise<TestServer> {
    if (dialect === 'oracle') return openOracleForTests(url);
    const master = await openMsSqlForTests(url, 'master');
    await master.run([`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`]);
    await master.close();
    return openMsSqlForTests(url, DATABASE);
}

/** The people the masking checks look for, in the connection's own schema and in a second one, which the agents see too. */
async function twoSchemas(server: TestServer, dialect: Dialect): Promise<{ home: string; other: string } | null> {
    const other = OTHER_SCHEMA[dialect];
    const home = dialect === 'oracle' ? String((await server.rows("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM dual"))[0][0]) : 'dbo';
    const tables = ['customers', 'staff', 'members', 'clients', dialect === 'oracle' ? 'Key Contacts' : 'key contacts'];
    const clear = async () => {
        for (const schema of [home, other]) {
            for (const table of tables) await server.run([dialect === 'mssql' ? `DROP TABLE IF EXISTS ${schema}.[${table}]` : `DROP TABLE ${schema}.${table.includes(' ') ? `"${table}"` : table} PURGE`]);
        }
    };
    if (dialect === 'oracle') {
        const url = process.env.EVAL_ORACLE_SYSTEM_URL;
        if (!url) return null;
        const system = await openOracleForTests(url);
        const { username, password } = ORACLE_OTHER;
        await system.run([`CREATE USER ${username} IDENTIFIED BY "${password}" QUOTA UNLIMITED ON users`]);
        await system.rows(`GRANT CREATE SESSION, CREATE TABLE, CREATE TRIGGER TO ${username}`);
        // The second user makes its own tables and lets the first one use them.
        const theirs = await openOracleForTests(url, ORACLE_OTHER);
        await clear();
        for (const table of tables.slice(3).concat(tables[0])) await theirs.run([`DROP TABLE ${table.includes(' ') ? `"${table}"` : table} PURGE`]);
        const [own, second] = [true, false].map((mine) => fixtureSql('oracle', home, other).filter((sql) => sql.includes(` ${home}.`) === mine));
        for (const sql of own) await server.rows(sql);
        for (const sql of second) await theirs.rows(sql);
        for (const table of ['customers', 'clients', '"Key Contacts"']) await theirs.rows(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${home}`);
        // Its code is for its owner's eyes.
        await theirs.rows('CREATE TRIGGER clients_log AFTER UPDATE ON clients BEGIN UPDATE customers SET id = id; END;');
        await theirs.close();
        await system.close();
        return { home, other };
    }
    await server.run([`CREATE SCHEMA ${other}`]);
    await clear();
    for (const sql of fixtureSql('mssql', home, other)) await server.rows(sql);
    await server.rows(`CREATE TRIGGER ${other}.clients_log ON ${other}.clients WITH ENCRYPTION AFTER UPDATE AS UPDATE ${other}.customers SET id = id`);
    return { home, other };
}

async function all(dialect: Dialect, url: string, parts: readonly string[]): Promise<void> {
    const name = DIALECT_NAMES[dialect];
    const server = await open(dialect, url);
    const part = async (which: (typeof PARTS)[number], title: string, work: () => Promise<void>) => {
        if (!parts.includes(which)) return;
        const started = Date.now();
        process.stdout.write(`\n${name}: ${title}\n`);
        await work().catch((error: unknown) => check(`${name}: ${title} ran to the end`, false, error instanceof Error ? (error.stack ?? error.message) : String(error)));
        process.stdout.write(`  ${Math.round((Date.now() - started) / 1000)} s\n`);
    };
    try {
        await dropScriptTables(server, dialect);
        await part('grid', 'the grid and the structure editor', () => gridChecks(check, server, dialect));
        const schemas = parts.includes('masking') || parts.includes('agents') ? await twoSchemas(server, dialect) : null;
        await part('masking', 'masking', async () => {
            if (!schemas) return void process.stdout.write('  skip set EVAL_ORACLE_SYSTEM_URL to run these: they need a second user\n');
            const client = clientOver(server, dialect);
            await client.init();
            await exercise(check, name, client, (sql) => server.rows(sql), schemas.home, schemas.other);
        });
        await part('agents', 'agents', () => agentChecks(check, server, dialect, schemas !== null));
        await part('undo', 'Undo', () => undoChecks(check, server, dialect));
        await part('edges', 'Undo, the awkward cases', () => undoEdges(check, server, dialect));
        await part('scripts', 'scripts', () => scriptServerChecks(check, dialect, () => open(dialect, url)));
    } finally {
        await server.close();
    }
}

const asked = process.argv.slice(2);
const parts = asked.length ? asked : PARTS;
const servers = ([['mssql', process.env.EVAL_MSSQL_URL], ['oracle', process.env.EVAL_ORACLE_URL]] as const).flatMap(([dialect, url]) => (url ? [{ dialect, url }] : []));
if (!servers.length) {
    process.stdout.write('Set EVAL_MSSQL_URL or EVAL_ORACLE_URL to run these against a server.\n');
    process.exit(1);
}
void (async () => {
    for (const { dialect, url } of servers) await all(dialect, url, parts);
})()
    .catch((error: unknown) => check('the server could be reached', false, String(error)))
    .then(() => {
        process.stdout.write(failed.length ? `\nserver tests FAILED (${failed.length})\n${failed.map((f) => `  ${f}\n`).join('')}` : '\nserver tests passed\n');
        process.exit(failed.length ? 1 : 0);
    });
