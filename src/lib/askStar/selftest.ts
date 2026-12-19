// Self-test for Ask Star: where a result's columns come from, how rows are
// masked, and the question loop end to end with a scripted model and a
// pretend database. Run from src/lib/db/selftest.ts (npm run test:unit).
//
// The leak checks here are the promise the privacy page makes: with masking
// on, no personal value from the database or the question reaches the model.

import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import type { Detection } from '../privacy/detect';
import { columnLevel, stricter, type ColumnChoice, type ColumnLevel } from '../privacy/columns';
import { resultColumns } from '../privacy/resultColumns';
import { HIDDEN, MaskSession, maskRows, type MaskContext } from '../privacy/session';
import type { Masker } from '../privacy/requests';
import { MAX_QUERIES, readTextReply, resultText } from './prompt';
import { ask, ToolsUnsupportedError, type AskDatabase, type AskModel, type AskProgress, type ModelMessage, type ModelTurn, type ReadResult } from './loop';
import { checkAgain, statedNumbers, unsupportedNumbers } from './grounding';
import { suggestQuestions } from './suggestions';

type Check = (name: string, condition: boolean, detail?: string) => void;
type Equal = (name: string, actual: unknown, expected: unknown) => void;

const SCHEMA: DatabaseSchema = {
    dialect: 'sqlite',
    tables: [
        { name: 'customers', columns: ['id', 'name', 'email', 'country'].map((name) => ({ name, type: 'TEXT' })) },
        { name: 'orders', columns: ['id', 'customer_id', 'total', 'note'].map((name) => ({ name, type: 'TEXT' })) },
        { name: 'users', columns: ['id', 'username', 'password_hash'].map((name) => ({ name, type: 'TEXT' })) },
        { name: 'products', columns: ['id', 'name'].map((name) => ({ name, type: 'TEXT' })) },
    ],
};

/** As levelFor in privacy/index.ts: the user's choice in any table named, then the strictest rule. */
function levelIn(choices: Record<string, ColumnChoice> = {}) {
    return (column: string, tables: string[]): ColumnLevel => {
        for (const t of tables) if (choices[`${t}.${column}`]) return choices[`${t}.${column}`];
        let level: ColumnLevel = 'auto';
        for (const t of tables.length ? tables : [undefined]) level = stricter(level, columnLevel(column, t, undefined));
        return level;
    };
}

function stubNames(names: string[]): (texts: string[]) => Promise<Detection[][]> {
    return async (texts) =>
        texts.map((text) => names.flatMap((name) => {
            const at = text.indexOf(name);
            return at === -1 ? [] : [{ start: at, end: at + name.length, kind: 'name' as const }];
        }));
}

const PEOPLE = ['Amina Farouk', 'Bilal Haddad', 'Sara Ali', "Dara O'Brien"];
const EMAILS = ['amina@example.com', 'bilal@example.com'];

function ctx(dialect: SqlDialect = 'sqlite', choices: Record<string, ColumnChoice> = {}): MaskContext {
    return { dialect, levelOf: levelIn(choices), findNames: stubNames(PEOPLE), patterns: { defaultCountry: 'GB' } };
}

/** A database that answers a few known queries and remembers every one it was sent. */
function fakeDb(): AskDatabase & { ran: string[] } {
    const ran: string[] = [];
    return {
        dialect: 'sqlite',
        schema: SCHEMA,
        ran,
        async read(sql: string, maxRows: number): Promise<ReadResult> {
            ran.push(sql);
            if (/^SELECT COUNT\(\*\) FROM \(/.test(sql)) return { columns: ['COUNT(*)'], rows: [[120]], truncated: false };
            if (/email = 'amina@example\.com'/.test(sql)) {
                return { columns: ['id', 'name', 'email', 'note'], rows: [[1, 'Amina Farouk', 'amina@example.com', 'Ask Bilal Haddad, bilal@example.com']], truncated: false };
            }
            if (/^SELECT name, email FROM customers$/.test(sql)) {
                const rows = Array.from({ length: maxRows }, (_, i) => [`Person ${i}`, `p${i}@example.com`]);
                return { columns: ['name', 'email'], rows, truncated: true };
            }
            if (/^SELECT id FROM orders$/.test(sql)) return { columns: ['id'], rows: [[1], [2]], truncated: false };
            throw new Error("no such column: emails near 'amina@example.com'");
        },
    };
}

/** A model that plays its replies in order, and keeps every request it got. */
function scripted(replies: ((messages: ModelMessage[], tools: unknown) => ModelTurn)[]): AskModel & { requests: { messages: ModelMessage[]; tools: unknown }[] } {
    const requests: { messages: ModelMessage[]; tools: unknown }[] = [];
    return {
        requests,
        async turn(messages, tools) {
            requests.push({ messages, tools });
            const next = replies[Math.min(requests.length - 1, replies.length - 1)];
            return next(messages, tools);
        },
    };
}

const call = (sql: string, id = 'c1'): ModelTurn => ({ text: '', toolCalls: [{ id, name: 'run_query', arguments: JSON.stringify({ sql }) }] });
const say = (text: string): ModelTurn => ({ text, toolCalls: [] });
const lastContent = (messages: ModelMessage[]) => messages[messages.length - 1].content;

export async function askStarChecks(check: Check, equal: Equal): Promise<void> {
    process.stdout.write('\nask star\n');

    // ---- numbers in an answer that no query returned ----
    equal('numbers are read however they are written', statedNumbers('£16,359.80, 1 234 and 12,5 % of 3 000'), [16359.8, 1234, 12.5, 3000]);
    equal('dates, times, quarters, ids, stand-ins and list markers are not numbers', statedNumbers('1. On 19 March 2024 at 10:30 and 2024-06-11, <name_2> (P-168, M432344) in Q2, see March 4th'), []);
    const shifts = [{ rows: [[159, 1170]], sql: 'SELECT COUNT(*), SUM(ends - starts) / 3600.0 FROM shifts' }];
    equal('a number copied wrong is caught', unsupportedNumbers('Bristol had **1,590 hours** in May 2024, over 159 shifts.', shifts, []), [1590]);
    equal('...and the right one is not', unsupportedNumbers('Bristol had 1,170 hours in May 2024, over 159 shifts.', shifts, []), []);
    equal(
        'cents as euros, a rounded value, a total and a row count are fine',
        unsupportedNumbers('€24,933.80 over 282 invoices, 8.84 on average, 2,100 in all; 3 sites.', [{ rows: [[2493380, 282], [8.8415, null], [1, 2]], total: 2100 }], []),
        [],
    );
    equal('a change in percent, a share and a difference of two numbers are fine', unsupportedNumbers('Up 19.4% from 955 to 1,140, 185 more.', [{ rows: [[955, 1140]] }], []), []);
    equal('...and of two queries with one row each', unsupportedNumbers('Paid 14138.94, less 596.96 in refunds: 13,541.98.', [{ rows: [[1413894]] }, { rows: [[4, -59696]] }], []), []);
    equal('a column of a whole result may be added up, a cut one may not', [
        unsupportedNumbers('60 in all.', [{ rows: [['a', 10], ['b', 20], ['c', 30]] }], []),
        unsupportedNumbers('60 in all.', [{ rows: [['a', 10], ['b', 20], ['c', 30]], total: 900 }], []),
    ], [[], [60]]);
    const many = [{ rows: Array.from({ length: 40 }, (_, i) => [i * 37 + 5]) }];
    equal('many rows do not support whatever two of them add up to', unsupportedNumbers('That is 1,453.', many, []), [1453]);
    equal('"about 1,500" for 1,497 is rounding', unsupportedNumbers('About 1,500.', [{ rows: [[1497]] }], []), []);
    equal('numbers from the question, SQL in the answer and decimals sent as text are fine', unsupportedNumbers('Over 250 euros: 12.50.\n```sql\nUPDATE t SET a = 777\n```', [{ rows: [['12.50']] }], ['Anything over 250?']), []);
    check('the model is asked to look again, with the number', checkAgain([1590], true).includes('the number 1,590 is not in any query result') && !/run a query/.test(checkAgain([1590], false)));

    // ---- where a result's columns come from ----
    const levels = (sql: string, columns: string[], choices: Record<string, ColumnChoice> = {}) =>
        resultColumns(sql, 'sqlite', columns, levelIn(choices), SCHEMA).map((c) => c.level);
    equal('an alias is followed back to its column', levels('SELECT email AS contact, country FROM customers', ['contact', 'country']), ['mask', 'auto']);
    equal('...and an alias without AS', levels('SELECT email contact FROM customers', ['contact']), ['mask']);
    equal('a table alias is followed to its table', levels('SELECT c.name, o.total FROM customers c JOIN orders o ON o.customer_id = c.id', ['name', 'total']), ['mask', 'auto']);
    equal('* takes each column by name', levels('SELECT * FROM customers', ['id', 'name', 'email', 'country']), ['auto', 'mask', 'mask', 'auto']);
    equal('a count is a total, a MAX is a row\'s value', levels('SELECT COUNT(DISTINCT email) AS n, MAX(email) AS last FROM customers', ['n', 'last']), ['auto', 'mask']);
    equal('names joined together are still names', levels("SELECT first_name || ' ' || last_name AS full FROM people", ['full']), ['mask']);
    equal('a password hash is hidden, a username masked', levels('SELECT username, password_hash FROM users', ['username', 'password_hash']), ['mask', 'hide']);
    equal('a UNION takes the strictest branch', levels('SELECT name FROM products UNION SELECT name FROM customers', ['name']), ['mask']);
    equal('a rounded average is a total', levels('SELECT ROUND(AVG(total), 2) AS avg_total, country FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY country', ['avg_total', 'country']), ['auto', 'auto']);
    equal('a type in a cast is not a column', levels('SELECT CAST(email AS TEXT) AS e FROM customers', ['e']), ['mask']);
    equal('a column of a CTE falls back to its values', levels('WITH t AS (SELECT email AS e FROM customers) SELECT e FROM t', ['e']), ['auto']);
    equal('what the database calls a column still counts', levels('SELECT COUNT(*) AS email FROM orders', ['email']), ['mask']);
    equal('a row number is not a value of the window', levels('SELECT ROW_NUMBER() OVER (PARTITION BY email ORDER BY id) AS n FROM customers', ['n']), ['auto']);
    equal(
        "the user's choice for a column wins",
        levels('SELECT email, country FROM customers', ['email', 'country'], { 'customers.email': 'show', 'customers.country': 'hide' }),
        ['show', 'hide'],
    );
    equal('a statement it cannot read falls back to the names', levels('PRAGMA nonsense', ['email', 'x']), ['mask', 'auto']);

    // ---- rows as the model sees them ----
    const session = new MaskSession();
    const rows = await maskRows(
        [
            [1, 'Amina Farouk', 'amina@example.com', 'EG', 'Called Sara Ali about it', 'secret', null],
            [2, 'Bilal Haddad', 'bilal@example.com', 'AE', 'write to amina@example.com', 'hunter2', 'x'.repeat(600)],
        ],
        [
            { level: 'auto', kind: null },
            { level: 'mask', kind: 'name' },
            { level: 'mask', kind: 'email' },
            { level: 'auto', kind: null },
            { level: 'auto', kind: null },
            { level: 'hide', kind: 'password' },
            { level: 'show', kind: null },
        ],
        session,
        ctx(),
    );
    equal(
        'rows leave masked, checked or hidden, by column',
        rows.map((r) => r.slice(0, 6)),
        [
            [1, '<name_1>', '<email_1>', 'EG', 'Called <name_2> about it', HIDDEN],
            [2, '<name_3>', '<email_2>', 'AE', 'write to <email_1>', HIDDEN],
        ],
    );
    equal(
        'a value masked in one column is masked where it turns up in another',
        await maskRows([['reset by amina_f', 'amina_f']], [{ level: 'auto', kind: null }, { level: 'mask', kind: 'username' }], new MaskSession(), ctx()),
        [['reset by <username_1>', '<username_1>']],
    );
    check('a null stays null and a long value is cut', rows[0][6] === null && typeof rows[1][6] === 'string' && (rows[1][6] as string).length <= 241 && (rows[1][6] as string).endsWith('…'));
    equal(
        'a result reads as a count, then the rows',
        resultText(['a', 'b'], [[1, null], ['x | y', 'two\nlines']], 2, false),
        '2 rows.\na | b\n1 | NULL\nx \\| y | two lines',
    );
    equal('a cut result says how many there are', resultText(['a'], [[1], [2]], 120, true).split('\n')[0], '120 rows in all; the first 2 are shown.');

    // ---- the questions an empty panel offers ----
    const shop: DatabaseSchema = {
        dialect: 'sqlite',
        tables: [
            { name: 'customers', columns: [{ name: 'id', type: 'INTEGER', isPrimaryKey: true }, { name: 'email', type: 'TEXT', sampleValues: ['a@x.io', 'b@x.io'] }, { name: 'country', type: 'TEXT', sampleValues: ['DE', 'FR'] }] },
            { name: 'orders', columns: [{ name: 'id', type: 'INTEGER', isPrimaryKey: true }, { name: 'customer_id', type: 'INTEGER' }, { name: 'ordered_at', type: 'TEXT' }] },
            { name: 'products', columns: [{ name: 'id', type: 'INTEGER', isPrimaryKey: true }, { name: 'unit_price', type: 'REAL' }] },
        ],
    };
    equal(
        'suggestions come from the schema, one per table, never by a personal column',
        suggestQuestions(shop, ['customers', 'orders', 'products']),
        ['How many customers are there for each country?', 'How many new orders were there each month?', 'Which products have the highest unit price?'],
    );
    equal(
        "an enum is no date or amount to ask about, whatever its values say",
        suggestQuestions({ tables: [{ name: 'jobs', columns: [{ name: 'state', type: "enum('updated','new')" }, { name: 'cost_type', type: "enum('print','web')" }, { name: 'upkeep', type: 'update_status' }, { name: 'price_level', type: 'maintenance_status' }] }] } as unknown as Parameters<typeof suggestQuestions>[0], ['jobs']),
        ['How many rows are in jobs?'],
    );
    equal('with no schema yet, suggestions fall back to the table names', suggestQuestions(null, ['a', 'b']), ['How many rows are in a?', 'Which table has the most rows?']);

    // ---- replies without tools ----
    equal('a sentence starting with "With" is an answer', readTextReply('With 5 customers in Germany, the total is 12.').type, 'answer');
    equal('a bare query is a query', readTextReply('SELECT * FROM customers;'), { type: 'query', sql: 'SELECT * FROM customers', preface: '' });
    equal('a fenced query is a query', readTextReply('Let me look.\n```sql\nSELECT 1 FROM t\n```'), { type: 'query', sql: 'SELECT 1 FROM t', preface: 'Let me look.' });
    equal('reasoning is not part of the reply', readTextReply('<think>hmm</think>There are 3.'), { type: 'answer', text: 'There are 3.' });

    // ---- the loop, masked, with tools ----
    const masker = (): Masker => ({ session: new MaskSession(), ctx: ctx() });
    const leaks = (name: string, sent: unknown) => {
        const text = JSON.stringify(sent);
        const found = [...PEOPLE, ...EMAILS].filter((v) => text.includes(v));
        check(`${name}: no personal value reaches the model`, found.length === 0, `found ${found.join(', ')}`);
    };
    {
        const db = fakeDb();
        const model = scripted([
            () => ({ ...call("SELECT id, name, email, note FROM customers WHERE email = '<email_1>'"), text: 'Looking up <email_1>.' }),
            () => say('<name_1> (<email_1>) is customer 1, and the note names <name_2>.'),
        ]);
        const m = masker();
        const progress: AskProgress[] = [];
        const result = await ask({ question: 'Who is amina@example.com?', history: [], model, db, masker: m, protocol: 'tools', onProgress: (p) => progress.push(p) });
        equal(
            'the panel hears each phase, the query and its note with the real values',
            progress,
            [
                { phase: 'masking' },
                { phase: 'thinking', queries: 0 },
                { phase: 'querying', sql: "SELECT id, name, email, note FROM customers WHERE email = 'amina@example.com'", note: 'Looking up amina@example.com.', queries: 1 },
                { phase: 'thinking', queries: 1 },
            ],
        );
        equal('the question leaves masked', lastContent(model.requests[0].messages), 'Who is <email_1>?');
        equal('the query runs with the real value', db.ran[0], "SELECT id, name, email, note FROM customers WHERE email = 'amina@example.com'");
        const toolResult = model.requests[1].messages.find((x) => x.role === 'tool');
        equal('its rows go back masked', toolResult?.content, '1 row.\nid | name | email | note\n1 | <name_1> | <email_1> | Ask <name_2>, <email_2>');
        equal('the answer comes back with the real values', result.answer, 'Amina Farouk (amina@example.com) is customer 1, and the note names Bilal Haddad.');
        equal('the step keeps the real rows for the panel', result.steps[0].rows, [[1, 'Amina Farouk', 'amina@example.com', 'Ask Bilal Haddad, bilal@example.com']]);
        check('the model was offered run_query', Array.isArray(model.requests[0].tools) && (model.requests[0].tools as { name: string }[])[0]?.name === 'run_query');
        leaks('A question with tools', model.requests);

        // A follow-up carries the conversation, without the old rows.
        const next = scripted([() => say('Yes.')]);
        await ask({ question: 'Is that Amina Farouk?', history: [result.turn], model: next, db, masker: m, protocol: 'tools' });
        const msgs = next.requests[0].messages;
        equal('a follow-up sends the earlier question and answer', msgs.slice(1).map((x) => x.content), ['Who is <email_1>?', result.turn.answer, 'Is that <name_1>?']);
        leaks('A follow-up', next.requests);
    }

    // ---- without tools: a query in a block, a cut result and its count ----
    {
        const db = fakeDb();
        const model = scripted([() => say('```sql\nSELECT name, email FROM customers\n```'), () => say('There are 120 customers.')]);
        const result = await ask({ question: 'List the customers', history: [], model, db, masker: masker(), protocol: 'text' });
        check('without tools, no tools are offered', model.requests.every((r) => r.tools === null));
        equal('a cut result is counted', db.ran, ['SELECT name, email FROM customers', 'SELECT COUNT(*) FROM (\nSELECT name, email FROM customers\n) AS litedb_rows']);
        check('the model reads the total and only 50 rows', /^Result of that query:\n120 rows in all; the first 50 are shown\./.test(lastContent(model.requests[1].messages)) && lastContent(model.requests[1].messages).split('\n').length === 53);
        equal('the step knows the total', [result.steps[0].total, result.steps[0].rows?.length], [120, 50]);
        equal('the answer is the reply', result.answer, 'There are 120 customers.');
    }

    // ---- what is never run ----
    {
        const db = fakeDb();
        const model = scripted([() => call('DELETE FROM customers WHERE id = 1'), () => call("SELECT * FROM customers WHERE email = '<email_9>'", 'c2'), () => call('SELECT 1; SELECT 2', 'c3'), () => say('Done.')]);
        const result = await ask({ question: 'Delete customer 1', history: [], model, db, masker: masker(), protocol: 'tools' });
        equal('a change, a made-up placeholder and two statements are not run', db.ran, []);
        equal('...and each says why', result.steps.map((s) => s.status), ['write', 'refused', 'refused']);
        check('the model is told the chat only reads', /^Not run: this chat only reads/.test(model.requests[1].messages.find((x) => x.role === 'tool')?.content ?? ''));
        const textModel = scripted([() => say('Here is the change for you to review:\n```sql\nUPDATE customers SET country = \'DE\' WHERE id = 1\n```')]);
        const suggested = await ask({ question: 'Move customer 1 to Germany', history: [], model: textModel, db, masker: null, protocol: 'text' });
        check('a change with words around it is an answer, not a query to try', suggested.steps.length === 0 && suggested.answer.includes('UPDATE customers'));
        const quoting = scripted([() => say("This would do it:\n```sql\nUPDATE customers SET country = 'IE' WHERE name = '<name_1>'\n```\nOpen it in the editor to run it, <name_1>.")]);
        const quoted = await ask({ question: "Move Dara O'Brien to Ireland", history: [], model: quoting, db, masker: masker(), protocol: 'tools' });
        equal(
            "a suggested change gets its values back quoted as SQL, the prose as text",
            quoted.answer,
            "This would do it:\n```sql\nUPDATE customers SET country = 'IE' WHERE name = 'Dara O''Brien'\n```\nOpen it in the editor to run it, Dara O'Brien.",
        );
        leaks('A suggested change', quoting.requests);
    }

    // ---- an error goes back masked, and the cap holds ----
    {
        const db = fakeDb();
        const model = scripted([() => call('SELECT emails FROM customers'), () => say('Sorry.')]);
        await ask({ question: 'q', history: [], model, db, masker: masker(), protocol: 'tools' });
        const error = model.requests[1].messages.find((x) => x.role === 'tool')?.content ?? '';
        check('an engine error goes back masked', error.startsWith('Error: ') && error.includes('<email_1>') && !error.includes('amina@'), error);

        const loop = scripted([...Array.from({ length: MAX_QUERIES }, () => () => call('SELECT id FROM orders')), () => say('Two orders.')]);
        const capped = await ask({ question: 'q', history: [], model: loop, db: fakeDb(), masker: null, protocol: 'tools' });
        equal(`at most ${MAX_QUERIES} queries, then an answer without tools`, [capped.steps.length, loop.requests[MAX_QUERIES].tools, /last query/.test(lastContent(loop.requests[MAX_QUERIES].messages))], [MAX_QUERIES, null, true]);
    }

    // ---- an answer with a number no query returned ----
    {
        const shifts = (): AskDatabase => ({ dialect: 'sqlite', schema: SCHEMA, read: async () => ({ columns: ['shifts', 'hours'], rows: [[159, 1170]], truncated: false }) });
        const q = { question: 'How many hours in May 2024?', history: [], masker: null, protocol: 'tools' as const };
        const fixed = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('1,590 hours over 159 shifts.'), () => say('1,170 hours over 159 shifts.')]);
        const progress: AskProgress[] = [];
        const result = await ask({ ...q, model: fixed, db: shifts(), onProgress: (p) => progress.push(p) });
        equal('a miscopied number goes back to the model, and the corrected answer is the one shown', [result.answer, result.unsupported, result.rechecked], ['1,170 hours over 159 shifts.', [], true]);
        equal('...with the answer it gave, what is wrong, and the tools still there', [fixed.requests[2].messages.slice(-2).map((m) => m.role), /the number 1,590 is not in any query result/.test(lastContent(fixed.requests[2].messages)), Array.isArray(fixed.requests[2].tools)], [['assistant', 'user'], true, true]);
        check('the panel hears that it is being checked', progress.some((p) => p.phase === 'thinking' && p.checking === true));
        const next = scripted([() => say('Yes.')]);
        await ask({ ...q, question: 'Sure?', history: [result.turn], model: next, db: shifts() });
        equal('a follow-up carries the corrected answer only', next.requests[0].messages.slice(1).map((m) => m.content), ['How many hours in May 2024?', '1,170 hours over 159 shifts.', 'Sure?']);

        const stubborn = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('1,590 hours.')]);
        const kept = await ask({ ...q, model: stubborn, db: shifts() });
        equal('it is asked once, and what it will not explain is reported', [stubborn.requests.length, kept.answer, kept.unsupported], [3, '1,590 hours.', [1590]]);
        const right = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('1,170 hours.')]);
        equal('a right answer is not sent back', [(await ask({ ...q, model: right, db: shifts() })).rechecked, right.requests.length], [false, 2]);
        const chat = scripted([() => say('I can answer about 40 kinds of question.')]);
        equal('an answer with no query behind it has nothing to be checked against', (await ask({ ...q, model: chat, db: shifts() })).unsupported, []);
        const textual = scripted([() => say('```sql\nSELECT COUNT(*), SUM(h) FROM shifts\n```'), () => say('1,590 hours.'), () => say('1,170 hours.')]);
        const inText = await ask({ ...q, protocol: 'text', model: textual, db: shifts() });
        equal('the same without tools', [inText.answer, inText.rechecked], ['1,170 hours.', true]);
        const spent = scripted([...Array.from({ length: MAX_QUERIES }, () => () => call('SELECT COUNT(*), SUM(h) FROM shifts')), () => say('1,590 hours.'), () => say('1,170 hours.')]);
        const done = await ask({ ...q, model: spent, db: shifts() });
        equal('with no queries left it is told to check or leave it out', [done.answer, /check the arithmetic/.test(lastContent(spent.requests[MAX_QUERIES + 1].messages))], ['1,170 hours.', true]);
    }

    // ---- a model without tool calling ----
    {
        let first = true;
        const model: AskModel & { tools: unknown[] } = {
            tools: [],
            async turn(_messages, tools) {
                this.tools.push(tools);
                if (first) {
                    first = false;
                    throw new ToolsUnsupportedError('does not support tools');
                }
                return say('Three.');
            },
        };
        const result = await ask({ question: 'q', history: [], model, db: fakeDb(), masker: null, protocol: 'tools' });
        equal('a provider that refuses tools gets the question again without them', [model.tools.length, model.tools[1], result.protocol, result.answer], [2, null, 'text', 'Three.']);
    }

    // ---- masking off ----
    {
        const model = scripted([() => call("SELECT id, name, email, note FROM customers WHERE email = 'amina@example.com'"), () => say('Found her.')]);
        await ask({ question: 'Who is amina@example.com?', history: [], model, db: fakeDb(), masker: null, protocol: 'tools' });
        check('with masking off, values leave as they are', JSON.stringify(model.requests[1].messages).includes('Amina Farouk'));
    }
}
