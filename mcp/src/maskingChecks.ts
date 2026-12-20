// Personal data masked for agents, through the tools themselves: an MCP client
// on one end, a real SQLite file on the other, and between them everything an
// agent's call goes through. What is checked is what left: none of the values
// in SECRETS may be in anything the client got back.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseLog } from '../../src/lib/auditLog';
import type { ColumnChoice } from '../../src/lib/privacy/columns';
import type { Detection } from '../../src/lib/privacy/detect';
import type { NameFinderState } from '../../src/lib/privacy/names';
import { MaskSession } from '../../src/lib/privacy/session';
import { MASKED_POLICY, parseHandoff, serializeHandoff, type McpHandoff } from '../../src/lib/mcpHandoff';
import { installFileAudit } from './auditFile';
import { ConfigError, loadConfig, type ServerConfig } from './config';
import { openDatabase } from './db';
import { AgentMask, AgentMasks, type Masking, type NameFinder } from './masking';
import { nodeToolContext } from './session';
import { registerTools } from './tools/register';

type Check = (name: string, condition: boolean, detail?: string) => void;

const SCHEMA = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT UNIQUE, first_name TEXT, notes TEXT, plan TEXT DEFAULT 'free');
CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), status TEXT, total REAL, comment TEXT);
CREATE TABLE staff (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, pin TEXT DEFAULT 'pin-5521');
CREATE VIEW paying AS SELECT id, notes, plan FROM customers WHERE plan <> 'free';
INSERT INTO customers VALUES
    (1, 'ada@quillmark.io', 'Adelheid', 'owes 400, do not extend credit', 'team'),
    (2, 'grace@quillmark.io', 'Grazyna', 'VIP, divorced in May', 'team'),
    (3, 'alan@quillmark.io', 'Alaric', 'asked about refunds', 'free');
INSERT INTO orders VALUES
    (1, 1, 'shipped', 20, 'Call Adelheid on +44 20 7946 0958 before noon'),
    (2, 1, 'pending', 5, 'Left with Bertrand Okafor at the desk'),
    (3, 2, 'shipped', 42.5, 'no comment'),
    (4, 3, 'cancelled', 0, NULL);
INSERT INTO staff VALUES (1, 'agrimm', 'argon2id-7f3c9b', 'pin-9047'), (2, 'bokafor', 'argon2id-11ad40', 'pin-3310');
`;
/** Values no agent may see with masking on and `notes` hidden. */
const SECRETS = [
    'ada@quillmark.io', 'grace@quillmark.io', 'alan@quillmark.io', 'Adelheid', 'Grazyna', 'Alaric', 'owes 400', 'VIP', 'divorced',
    'asked about refunds', '7946', 'Bertrand', 'Okafor', 'agrimm', 'bokafor', 'argon2id',
];

/** Finds the names above wherever they are, as the model would. */
const STUB_NAMES = /Adelheid|Grazyna|Alaric|Bertrand Okafor/g;
const finder = (state: NameFinderState = { state: 'ready' }): NameFinder => ({
    find: async (texts) =>
        texts.map((t): Detection[] => [...t.matchAll(STUB_NAMES)].map((m) => ({ start: m.index, end: m.index + m[0].length, kind: 'name' }))),
    status: () => state,
});

const masking = (columns: Record<string, ColumnChoice> = { 'customers.notes': 'hide' }, auto = true): Masking => ({ auto, names: true, columns });

/** An agent connected to a fixture of its own. `set` changes the connection under it, as the app's settings do. */
async function connect(rules: Masking | null, names: NameFinder = finder()) {
    const dir = mkdtempSync(join(tmpdir(), 'litedb-mask-test-'));
    const path = join(dir, 'fixture.sqlite');
    const auditPath = join(dir, 'audit', 'sql-audit.jsonl');
    const writer = new DatabaseSync(path);
    writer.exec(SCHEMA);
    writer.close();
    const config: ServerConfig = {
        dialect: 'sqlite', target: path, connectionId: `sqlite:${path}`, label: 'sqlite:fixture.sqlite', policy: 'guarded', maxRows: 50,
        auditPath, embeddingModelId: 'minilm', modelCachePath: join(dir, 'models'), source: 'env', masking: rules,
    };
    installFileAudit(auditPath);
    const db = await openDatabase(config);
    const masks = new AgentMasks(names);
    const context = async () => nodeToolContext(db, config, 'test', masks);
    const server = new McpServer({ name: 'litedb', version: '0' });
    registerTools(server, { run: async (work) => work(await context()), context });
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const said: string[] = [];
    return {
        said,
        config,
        call: async (name: string, args: Record<string, unknown> = {}) => {
            const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
            said.push(result.content[0].text);
            return { text: result.content[0].text, isError: result.isError ?? false };
        },
        schema: async () => {
            const { contents } = await client.readResource({ uri: 'litedb://schema' });
            const { text } = contents[0] as { text: string };
            said.push(text);
            return text;
        },
        rows: (sql: string) => {
            const handle = new DatabaseSync(path, { readOnly: true });
            try {
                return handle.prepare(sql).all().map((r) => Object.values(r as object));
            } finally {
                handle.close();
            }
        },
        log: () => parseLog(readFileSync(auditPath, 'utf8')),
        close: async () => {
            await client.close();
            await db.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

const tokenIn = (text: string) => /token: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
const leaked = (said: string[]) => SECRETS.filter((s) => said.some((text) => text.includes(s)));

export async function maskingChecks(check: Check): Promise<void> {
    process.stdout.write('\npersonal data, masked for agents\n');

    const open = await connect(null);
    const bare = await open.call('query', { sql: 'SELECT email, notes FROM customers WHERE id = 1' });
    check('with masking off, values go as they are', bare.text.includes('ada@quillmark.io') && bare.text.includes('owes 400') && !bare.text.includes('placeholder'));
    await open.close();

    const agent = await connect(masking());
    try {
        // ---- Reading ----
        const first = await agent.call('query', { sql: 'SELECT id, email, first_name, notes, plan FROM customers ORDER BY id' });
        check('an address is a placeholder, a hidden note is gone, the rest stays', /1\s+<email_1>\s+<name_1>\s+\[hidden\]\s+team/.test(first.text), first.text);
        check('it says what a placeholder is, and what [hidden] is', first.text.includes('such as <email_1>') && first.text.includes('keeps from agents'));
        const text = await agent.call('query', { sql: 'SELECT comment FROM orders ORDER BY id' });
        check('free text keeps its words, with names and numbers masked', /Call <name_1> on <phone_1> before noon/.test(text.text) && text.text.includes('no comment'), text.text);
        const plain = await agent.call('query', { sql: 'SELECT status, count(*) AS n, sum(total) AS spent FROM orders GROUP BY status ORDER BY 1' });
        check('totals are untouched, and nothing is explained', /shipped\s+2\s+62.5/.test(plain.text) && !plain.text.includes('placeholder'), plain.text);

        const back = await agent.call('query', { sql: "SELECT id, plan FROM customers WHERE email = '<email_2>'" });
        check('a placeholder written back finds the row', /2\s+team/.test(back.text), back.text);
        const made = await agent.call('query', { sql: "SELECT id FROM customers WHERE email = '<email_9>'" });
        check('one it was never given is refused', made.isError && made.text.includes('<email_9> is not a placeholder'), made.text);

        for (const sql of [
            'WITH x AS (SELECT notes AS n, email AS e FROM customers) SELECT n, e FROM x',
            'SELECT n FROM (SELECT notes AS n FROM customers) s',
            'SELECT (SELECT notes FROM customers c WHERE c.id = o.customer_id) AS n FROM orders o',
            'SELECT *, upper(notes), lower(email) FROM customers',
            'SELECT * FROM main.customers',
            'SELECT * FROM paying',
            'SELECT group_concat(notes) FROM customers',
            "SELECT json_object('n', notes, 'e', email) AS j FROM customers",
            'SELECT substr(password_hash, 1, 12) AS h, username FROM staff',
            'SELECT pin AS code, username AS u FROM staff',
            "SELECT email FROM customers WHERE email = '<email_1>'; SELECT notes FROM customers",
            "EXPLAIN QUERY PLAN SELECT id FROM customers WHERE email = '<email_1>'",
            "SELECT id FROM nowhere WHERE email = '<email_1>'",
            "SELECT '<email_1>' AS e, json('<name_1>')",
            'SELECT sql, name FROM sqlite_master',
        ]) {
            const before = agent.said.length;
            await agent.call('query', { sql });
            check(sql, leaked(agent.said.slice(before)).length === 0, agent.said.at(-1));
        }

        // ---- The schema ----
        const described = await agent.call('describe_table', { table: 'customers' });
        check('a private column loses its sample values and says so', /notes TEXT {2}\[private: values come back as \[hidden\]\]/.test(described.text) && /email TEXT {2}\[private: values come back as placeholders\]/.test(described.text), described.text);
        check('a status column keeps its own', /status TEXT {2}\[values: .*shipped/.test((await agent.call('describe_table', { table: 'orders' })).text));
        await agent.call('describe_table', { table: 'staff' });
        await agent.schema();
        await agent.call('list_tables');

        // ---- Writing ----
        const preview = await agent.call('query', { sql: "UPDATE orders SET comment = 'sent to <email_1>' WHERE customer_id = (SELECT id FROM customers WHERE email = '<email_1>') RETURNING comment" });
        check('a preview repeats the statement as the agent wrote it', preview.text.includes("comment = 'sent to <email_1>'") && preview.text.startsWith('APPROVAL REQUIRED'), preview.text);
        const ran = await agent.call('execute_approved', { token: tokenIn(preview.text) });
        check('the rows it returns are masked', ran.text.startsWith('Executed.') && ran.text.includes('sent to <email_1>'), ran.text);
        check('the real value is what was written', agent.rows("SELECT count(*) FROM orders WHERE comment = 'sent to ada@quillmark.io'")[0][0] === 2);
        check('and the log has the statement that ran', agent.log().some((e) => e.decision === 'approved' && e.sql.includes('ada@quillmark.io')));
        const clash = await agent.call('query', { sql: "INSERT INTO customers (id, email) VALUES (9, '<email_1>')" });
        const failed = await agent.call('execute_approved', { token: tokenIn(clash.text) });
        check('a failed write says why', failed.isError && failed.text.includes('UNIQUE constraint failed'), failed.text);
        const marker = await agent.call('query', { sql: "UPDATE customers SET notes = '[hidden]', plan = 'team' WHERE id = 3" });
        check('the word that stands for a hidden value cannot be written over it', marker.isError && marker.text.includes('Leave that column out'), marker.text);
        check('a column named hidden is not that word', !(await agent.call('query', { sql: 'SELECT 1 AS [hidden]' })).isError);

        // ---- The log ----
        const log = await agent.call('audit_log', { limit: 100 });
        check('the log shows its own statements as the agent knows them', log.text.includes("WHERE email = '<email_1>'"), log.text.slice(0, 400));

        check('none of the values reached the agent', leaked(agent.said).length === 0, leaked(agent.said).join(', '));

        // ---- The settings move under it ----
        agent.config.masking = { auto: false, names: true, columns: {} };
        const after = await agent.call('query', { sql: "SELECT plan, email FROM customers WHERE email = '<email_1>'" });
        check('turned off, the placeholders it holds still work', after.text.includes('ada@quillmark.io'), after.text);
    } finally {
        await agent.close();
    }

    // ---- Only the columns the user chose ----
    const chosen = await connect(masking({ 'customers.notes': 'hide', 'customers.email': 'mask' }, false));
    try {
        const read = await chosen.call('query', { sql: 'SELECT email, notes, first_name FROM customers WHERE id = 1' });
        check('with the switch off, chosen columns are still kept back', /<email_1>\s+\[hidden\]\s+Adelheid/.test(read.text), read.text);
        const others = await chosen.call('query', { sql: 'SELECT comment FROM orders WHERE id = 1' });
        check('...and nothing else is looked at', others.text.includes('+44 20 7946 0958'), others.text);
        const view = await chosen.call('query', { sql: 'SELECT notes FROM paying' });
        check('...through a view too', !view.text.includes('owes') && view.text.includes('[hidden]'), view.text);
        const mentioned = await chosen.call('query', { sql: "SELECT 'write to ' || email AS line FROM customers WHERE id = 1" });
        check('...and in what is built from them', !mentioned.text.includes('quillmark'), mentioned.text);
    } finally {
        await chosen.close();
    }

    // ---- Another database's entries ----
    const one = await connect(null);
    const other = await connect(null);
    await other.call('query', { sql: "SELECT 'from the other database'" });
    installFileAudit(one.config.auditPath);
    await one.call('query', { sql: "SELECT 'from this one'" });
    other.config.auditPath = one.config.auditPath;
    await other.call('query', { sql: "SELECT 'a second one from there'" });
    const mine = await one.call('audit_log');
    check('the log leaves out what ran on other databases', mine.text.includes('from this one') && !mine.text.includes('from there'), mine.text);
    await one.close();
    await other.close();

    // ---- Names, when the model is slow, loading or missing ----
    const missing = await connect(masking(), finder({ state: 'failed', error: 'offline' }));
    const noNames = await missing.call('query', { sql: 'SELECT comment FROM orders' });
    check('a name model that did not load is said', noNames.text.includes('Names in free text were not looked for') && noNames.text.includes('offline'));
    await missing.close();

    const db = await openDatabase(open.config.target ? { ...open.config, target: ':memory:' } : open.config);
    const slow = async (state: NameFinderState) => {
        let now = 0;
        const names: NameFinder = { find: (texts) => ((now += 10_000), finder().find(texts)), status: () => state };
        const mask = new AgentMask(db, masking(), new MaskSession(), names, {}, () => now);
        const rows = await mask.rows('SELECT comment FROM orders', { columns: ['comment'], rows: Array.from({ length: 100 }, (_, i) => [`Seen by Adelheid, visit ${i}`]), rowsAffected: 0 }, 200);
        return { rows: rows.map((r) => String(r[0])), note: mask.note() ?? '' };
    };
    const late = await slow({ state: 'ready' });
    check('texts there was time for are read', late.rows[0] === 'Seen by <name_1>, visit 0', late.rows[0]);
    check('the rest are replaced whole, never sent unread', late.rows.slice(64).every((r) => /^<value_\d+>$/.test(r)) && !late.rows.join().includes('Adelheid'), late.rows.at(-1));
    check('...and the agent is told', late.note.includes('36 texts were replaced whole') && late.note.includes('no time'), late.note);
    check('...or that the model is still loading', (await slow({ state: 'loading' })).note.includes('still being loaded'));
    await db.close();

    // ---- The file the app writes for this server ----
    const handoff: McpHandoff = {
        version: 1, updatedAt: '2026-12-20T00:00:00.000Z', connectionId: 'sqlite:/x.db', label: 'sqlite:x.db', dialect: 'sqlite',
        policy: 'guarded', sqlitePath: '/x.db', masking: masking(),
    };
    const written = JSON.parse(serializeHandoff(handoff)) as Record<string, unknown>;
    check('an older litedb-mcp stops at the policy, and repeats what to do', written.policy === MASKED_POLICY && MASKED_POLICY.includes('0.4.0'));
    const read = parseHandoff(serializeHandoff(handoff));
    check('this one reads the policy and what to mask', read.policy === 'guarded' && JSON.stringify(read.masking) === JSON.stringify(masking()));
    const { masking: _, ...unmasked } = handoff;
    check('with nothing to mask, the file is as it was', (JSON.parse(serializeHandoff(unmasked)) as { policy: string }).policy === 'guarded');
    const refuses = (change: Record<string, unknown>) => {
        try {
            parseHandoff(JSON.stringify({ ...written, ...change }));
            return false;
        } catch {
            return true;
        }
    };
    check(
        'a file that does not say what to mask is refused, not followed',
        refuses({ masking: undefined }) && refuses({ masking: { auto: true, columns: { 'a.b': 'sometimes' } } }) && refuses({ maskedPolicy: undefined }),
    );
    check('LITEDB_MASK=on masks a database given by path', loadConfig({ LITEDB_SQLITE_PATH: '/x.db', LITEDB_MASK: 'on' }).masking?.auto === true);
    check('...and the extension passes true', loadConfig({ LITEDB_SQLITE_PATH: '/x.db', LITEDB_MASK: 'true' }).masking?.auto === true);
    check('without it nothing is masked there', loadConfig({ LITEDB_SQLITE_PATH: '/x.db' }).masking === null);
    let wrong: unknown;
    try {
        loadConfig({ LITEDB_SQLITE_PATH: '/x.db', LITEDB_MASK: 'yes please' });
    } catch (error) {
        wrong = error;
    }
    check('anything else is an error, not off', wrong instanceof ConfigError);
}
