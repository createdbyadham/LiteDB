// Self-test for Ask Star: where a result's columns come from, how rows are
// masked, and the question loop end to end with a scripted model and a
// pretend database. Run from src/lib/db/selftest.ts (npm run test:unit).
//
// The leak checks here are the promise the privacy page makes: with masking
// on, no personal value from the database or the question reaches the model.

import OpenAI from 'openai';
import { streamedResponse, type ProxyEvent } from '../aiFetch';
import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import type { Detection } from '../privacy/detect';
import { columnLevel, stricter, type ColumnChoice, type ColumnLevel } from '../privacy/columns';
import { resultColumns } from '../privacy/resultColumns';
import { HIDDEN, MaskSession, maskRows, type MaskContext } from '../privacy/session';
import type { Masker } from '../privacy/requests';
import { MAX_QUERIES, readTextReply, resultText } from './prompt';
import { ask, ToolsUnsupportedError, type AskDatabase, type AskModel, type AskProgress, type AskStep, type ModelMessage, type ModelTurn, type ReadResult } from './loop';
import { checkAgain, numberCheck, statedNumbers, unsupportedNumbers } from './grounding';
import { closesAfter, draftOf } from './draft';
import { refusedStreaming, StreamedReply } from './wire';
import { suggestQuestions } from './suggestions';
import { chartFor, chartOf, lineTicks, ticksFor, titleOf, type Chart } from './chart';
import type { AuditEntry } from '../auditLog';
import { changeNewsText, codeBlocks, countsRows, isChange, leftOut, whyReadOnly, withoutOwnTransaction, type ChangeNews } from './changes';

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

/** A model that writes each reply a character at a time, which cuts it everywhere the network could. */
const written = (model: AskModel): AskModel => ({
    async turn(messages, tools, signal, onText) {
        const reply = await model.turn(messages, tools, signal);
        for (let i = 1; i <= reply.text.length; i++) onText?.(reply.text.slice(0, i));
        return reply;
    },
});
/** What was on screen, in order, one entry for each time it changed. */
const drafts = (progress: AskProgress[]) => progress.flatMap((p) => (p.phase === 'writing' ? [p.text] : []));

type Delta = Record<string, unknown>;
const chunk = (delta: Delta, finish: string | null = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] }) as unknown as OpenAI.Chat.Completions.ChatCompletionChunk;
const assembled = (...deltas: Delta[]) => {
    const reply = new StreamedReply();
    for (const d of deltas) reply.add(chunk(d));
    return reply.turn();
};
const piece = (index: number | undefined, id: string | undefined, name: string | undefined, args: string) => ({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] });

export async function askStarChecks(check: Check, equal: Equal): Promise<void> {
    process.stdout.write('\nask star\n');

    // ---- numbers in an answer that no query returned ----
    equal('numbers are read however they are written', statedNumbers('£16,359.80, 1 234 and 12,5 % of 3 000'), [16359.8, 1234, 12.5, 3000]);
    equal('a year before a count is not part of it', statedNumbers('In 2024 120 orders, in 2023 1 170'), [2024, 120, 2023, 1170]);
    equal('dates, times, quarters, ids, stand-ins and list markers are not numbers', statedNumbers('1. On 19 March 2024 at 10:30 and 2024-06-11, <name_2> (P-168, M432344) in Q2, see March 4th'), []);
    const shifts = [{ rows: [[159, 1170]], sql: 'SELECT COUNT(*), SUM(ends - starts) / 3600.0 FROM shifts' }];
    equal('a number copied wrong is caught', unsupportedNumbers('Bristol had **1,590 hours** in May 2024, over 159 shifts.', shifts, []), [1590]);
    {
        const answer = '1. On 19 March, <name_2> had 1,170 hours;\n2. then `€1 590`, and 1,590 more over 159.';
        equal('...and where it stands is known, whatever comes before it', numberCheck(shifts, [])(answer).map((n) => [n.value, answer.slice(n.at, n.at + 5)]), [[1590, '1 590'], [1590, '1,590']]);
    }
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
    const dated = [{ rows: [['2026-02-14', 90, 'SKU-7']] }];
    equal('digits inside a date or a code can be repeated, not added to a count', [unsupportedNumbers('There are 92 orders.', dated, []), unsupportedNumbers('There are 90 orders, 14 of them for item 7.', dated, [])], [[92], []]);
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
    equal('a column of a CTE is followed to the table it came from', levels('WITH t AS (SELECT email AS e FROM customers) SELECT e FROM t', ['e']), ['mask']);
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
        check('the model is told it only reads, and where the change went', /^Not run: you only read\. The statement is shown to the user under your answer/.test(model.requests[1].messages.find((x) => x.role === 'tool')?.content ?? ''));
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

        const copied = scripted([() => call("UPDATE customers SET name = 'X', note = '[hidden]' WHERE id = 1"), () => say('Done.')]);
        const kept = await ask({ question: 'Rename customer 1 to X', history: [], model: copied, db, masker: masker(), protocol: 'tools' });
        check('[hidden] is never written back', kept.steps[0].status === 'refused' && /Leave that column out/.test(kept.steps[0].error ?? ''), kept.steps[0].error);
    }

    // ---- a chart of what a query found ----
    {
        const GROUP = 'SELECT a, COUNT(*) FROM t GROUP BY a';
        const shape = (c: Chart | null) => c && [c.kind, c.by, c.measures.join(), c.first, c.points.map((p) => p.label).join('|')];
        const of = (columns: string[], rows: unknown[][], sql = GROUP) => shape(chartOf(columns, rows, sql));
        equal(
            'dates are a line, in the order of time, however they are written',
            [
                of(['month', 'revenue'], [['2024-03', '12.50'], ['2024-01', '10'], ['2024-02', '0.75']]),
                of(['day', 'n'], [['2024-01-01', 1], ['2024-01-02', 2], ['2024-01-05', 3]]),
                of(['m', 'n'], [['2024-01-01 00:00:00+00', 1], ['2024-02-01 00:00:00+00', 2], ['2024-03-01 00:00:00+00', 3]]),
                of(['y', 'm', 'n'], [[2023, 11, 4], [2023, 12, 5], [2024, 1, 6]]),
                of(['year', 'n'], [[2022, 4], [2023, 5], [2024, 6]]),
                of(['hour', 'n'], [['09', 4], ['10', 5], ['23', 6]]),
                of(['month', 'n'], [['01', 4], ['02', 5], ['12', 6]]),
                of(['week', 'n'], [['2024-05', 4], ['2024-06', 5], ['2024-07', 6]]),
                of(['quarter', 'n'], [['2024-Q1', 4], ['2024-Q2', 5], ['2024-Q3', 6]]),
            ],
            [
                ['line', 'month', 'revenue', 0, 'Jan 2024|Feb 2024|Mar 2024'],
                ['line', 'day', 'n', 0, 'Jan 1, 2024|Jan 2, 2024|Jan 5, 2024'],
                ['line', 'm', 'n', 0, 'Jan 2024|Feb 2024|Mar 2024'],
                ['line', 'month', 'n', 0, 'Nov 2023|Dec 2023|Jan 2024'],
                ['line', 'year', 'n', 0, '2022|2023|2024'],
                ['line', 'hour', 'n', 0, '9|10|23'],
                ['line', 'month', 'n', 0, 'Jan|Feb|Dec'],
                ['line', 'week', 'n', 0, '2024-05|2024-06|2024-07'],
                ['line', 'quarter', 'n', 0, 'Q1 2024|Q2 2024|Q3 2024'],
            ],
        );
        equal("a decimal that came as text is a number", chartOf(['month', 'revenue'], [['2024-01', '10'], ['2024-02', '0.75'], ['2024-03', '12.50']], GROUP)?.points.map((p) => p.values[0]), [10, 0.75, 12.5]);
        equal(
            'a name on each row is bars, opening on what they are ranked by; ids and parts of the calendar measure nothing',
            [
                of(['country', 'n'], [['DE', 4], [null, 9], ['FR', 6]]),
                of(['id', 'name', 'orders', 'revenue'], [[7, 'Ada', 2, 90], [3, 'Bo', 5, 80], [9, 'Cy', 1, 20]]),
                of(['first_name', 'last_name', 'n'], [['Ada', 'Lin', 4], ['Ada', 'Moss', 3], ['Cy', 'Lin', 2]]),
                of(['rating', 'n'], [[5, 40], [4, 22], [1, 30]]),
                of(['team', 'orders_per_day'], [['a', 3], ['b', 2], ['c', 1]]),
                of(['name', 'email', 'n'], [['Ada', 'a@x.io', 3], ['Bo', 'b@x.io', 2], ['Cy', 'c@x.io', 1]]),
                of(['name', 'country', 'n'], [['Ada', 'DE', 3], ['Bo', 'FR', 2], ['Cy', 'DE', 1]]),
            ],
            [
                ['bar', 'country', 'n', 0, 'DE|NULL|FR'],
                ['bar', 'name', 'orders,revenue', 1, 'Ada|Bo|Cy'],
                ['bar', 'name', 'n', 0, 'Ada Lin|Ada Moss|Cy Lin'],
                ['bar', 'rating', 'n', 0, '5|4|1'],
                ['bar', 'team', 'orders_per_day', 0, 'a|b|c'],
                ['bar', 'name', 'n', 0, 'Ada|Bo|Cy'],
                ['bar', 'name', 'n', 0, 'Ada|Bo|Cy'],
            ],
        );
        const many = Array.from({ length: 13 }, (_, i) => [`c${i}`, i]);
        equal(
            'what a table says better stays one',
            [
                of(['country', 'n'], [['DE', 4], ['FR', 6]]),
                of(['country', 'n'], many),
                of(['country', 'n'], [['DE', 4], ['DE', 6], ['FR', 1]]),
                of(['country', 'n'], [['DE', 1], ['FR', 1], ['UK', 1]]),
                of(['country', 'n'], [['DE', 4], ['FR', null], ['UK', 1]]),
                of(['name', 'customer_id'], [['a', 4], ['b', 6], ['c', 1]]),
                of(['name', 'zip'], [['a', '04109'], ['b', '10115'], ['c', '20095']]),
                of(['name', 'price'], [['a', 4], ['b', 6], ['c', 1]], 'SELECT name, price FROM products LIMIT 3'),
                of(['month', 'country', 'n'], [['2024-01', 'DE', 1], ['2024-01', 'FR', 2], ['2024-02', 'DE', 3]]),
                of(['n'], [[1], [2], [3]]),
                // A code, an id, and the best of each group.
                of(['status_cd', 'n'], [[1, 40], [3, 22], [4, 30]]),
                of(['patient_id', 'n'], [[2495, 7], [25, 3], [569, 3]]),
                of(['site', 'practitioner', 'completed'], [['Lyon', 'Ada', 9], ['Bristol', 'Bo', 6], ['Dublin', 'Cy', 1]]),
            ],
            Array.from({ length: 13 }, () => null),
        );
        equal('a list that was ranked is a chart without a GROUP BY', of(['name', 'price'], [['a', 9], ['b', 6], ['c', 1]], 'SELECT name, price FROM products ORDER BY price DESC LIMIT 3')?.[0], 'bar');

        const step = (columns: string[], rows: unknown[][], more: Partial<AskStep> = {}): AskStep => ({ sql: GROUP, sentSql: GROUP, status: 'ok', columns, rows, ...more });
        const statuses = step(['status', 'n'], [['paid', 40], ['open', 12], ['void', 3]]);
        const total = step(['total'], [[812]]);
        equal(
            'the last query is the one drawn, an earlier one only when the answer is about it',
            [chartFor([total, statuses], 'Here it is.'), chartFor([statuses, total], 'Revenue was 812.'), chartFor([statuses, total], 'Of 812, 40 are paid and 12 are open.'), chartFor([{ ...statuses, truncated: true }], 'x'), chartFor([{ ...statuses, status: 'error' }], 'x')].map((c) => c?.by ?? null),
            ['status', null, 'status', null, null],
        );
        const ratings = step(['rating', 'n'], [[5, 4], [4, 2], [1, 3]]);
        equal(
            'and not because a digit or part of a word is in both',
            [chartFor([ratings, total], '1,450 orders, 5 of them late, since 2014.'), chartFor([statuses, total], 'Unpaid ones are avoided.')],
            [null, null],
        );
        equal('what is counted in ones has no half of one on its axis', [ticksFor(0, 7, true), ticksFor(0, 1, true), ticksFor(0, 2500, true)], [[0, 2, 4, 6, 8], [0, 1], [0, 1000, 2000, 3000]]);
        equal('a line of small counts starts at zero, one far from zero does not', [lineTicks([9, 9, 8, 8]), lineTicks([120, 340, 90]), lineTicks([10120, 10450, 10300]), lineTicks([-2, 3])], [[0, 5, 10], [0, 200, 400], [10100, 10200, 10300, 10400, 10500], [-2, 0, 2, 4]]);
        equal('ticks are round and cover the values', [ticksFor(0, 4210), ticksFor(0, 3), ticksFor(0, 2), ticksFor(-5, 12), ticksFor(4.1, 4.6), ticksFor(7, 7), ticksFor(0, 0)], [[0, 2500, 5000], [0, 1, 2, 3], [0, 1, 2], [-5, 0, 5, 10, 15], [4, 4.2, 4.4, 4.6], [0, 2.5, 5, 7.5], [0, 1]]);
        equal('a column is titled in words', [titleOf('total_revenue'), titleOf('COUNT(*)')], ['Total revenue', 'COUNT(*)']);
    }

    // ---- a change the user reviews ----
    {
        equal(
            'what is a change to offer, and what is not',
            [
                "UPDATE t SET a = 1 WHERE id = 2",
                'BEGIN; DELETE FROM t WHERE id = 1; COMMIT;',
                'CREATE INDEX i ON t(a)',
                'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
                'SELECT 1',
                'BEGIN; COMMIT;',
                'PRAGMA foreign_keys = ON',
                '{"update": "t"}',
                'npm install',
                '',
            ].map((sql) => isChange(sql, 'sqlite')),
            [true, true, true, true, false, false, false, false, false, false],
        );
        equal(
            "a model's own BEGIN and COMMIT come off, and nothing else does",
            [
                withoutOwnTransaction("BEGIN;\nUPDATE t SET a = 'x;y';\nDELETE FROM u WHERE id = 1;\nCOMMIT;", 'postgres'),
                withoutOwnTransaction('START TRANSACTION; DELETE FROM u WHERE id = 1; COMMIT', 'mysql'),
                withoutOwnTransaction('BEGIN TRANSACTION; DELETE FROM u WHERE id = 1; END', 'sqlite'),
                withoutOwnTransaction('DELETE FROM u WHERE id = 1; COMMIT', 'sqlite'),
                withoutOwnTransaction('BEGIN; DELETE FROM u WHERE id = 1; ROLLBACK', 'sqlite'),
            ],
            ["UPDATE t SET a = 'x;y';\nDELETE FROM u WHERE id = 1", 'DELETE FROM u WHERE id = 1', 'DELETE FROM u WHERE id = 1', 'DELETE FROM u WHERE id = 1; COMMIT', 'BEGIN; DELETE FROM u WHERE id = 1; ROLLBACK'],
        );
        equal(
            'rows are counted where rows are what it changes',
            ['UPDATE t SET a = 1', 'DROP TABLE t', 'CREATE TABLE t(a)', 'TRUNCATE t', 'CREATE TABLE t(a); INSERT INTO t VALUES (1)'].map((sql) => countsRows(sql, 'postgres')),
            [true, false, false, false, true],
        );
        const answer = "Two ways:\n```sql\nDELETE FROM t WHERE id = 1;\n```\nor\n```json\n{}\n```\nand ```not a block``` here\n```\nSELECT 1\n```";
        equal('the blocks of an answer, and which are SQL', codeBlocks(answer).map((b) => [b.text, b.sql]), [['DELETE FROM t WHERE id = 1;', true], ['{}', false], ['SELECT 1', true]]);
        equal('one after words on the same line, and one never closed', [codeBlocks('Run ```sql\nDROP TABLE a\n``` now').map((b) => b.text), codeBlocks('```sql\nDROP TABLE b').map((b) => b.text)], [['DROP TABLE a'], ['DROP TABLE b']]);
        check('...with where each one is', codeBlocks(answer).every((b) => answer.slice(b.start, b.end).startsWith('```') && answer.slice(b.start, b.end).endsWith('```')));
        equal('a change tried as a query and not written out is shown once', leftOut(answer, ['DELETE FROM t WHERE id = 1', 'DELETE FROM t WHERE id = 2', 'DELETE FROM t WHERE id = 2;']), ['DELETE FROM t WHERE id = 2']);
        equal('why it cannot run', [whyReadOnly(false, 'guarded'), /read-only copy of a file/.test(whyReadOnly(true, 'guarded') ?? ''), /Switch its mode/.test(whyReadOnly(false, 'read-only') ?? '')], [null, true, true]);

        // The next question tells the model what was decided, masked.
        const m = masker();
        const first = scripted([() => say("```sql\nUPDATE customers SET country = 'IE' WHERE email = '<email_1>'\n```")]);
        const asked = await ask({ question: 'Move amina@example.com to Ireland', history: [], model: first, db: fakeDb(), masker: m, protocol: 'tools' });
        const sql = codeBlocks(asked.answer)[0].text;
        equal('the change on screen has the real value', sql, "UPDATE customers SET country = 'IE' WHERE email = 'amina@example.com'");
        const news: ChangeNews[] = [
            { sql, state: { status: 'done', rows: 1 } },
            { sql: "INSERT INTO customers (email) VALUES ('amina@example.com')", state: { status: 'failed', message: 'duplicate key\nDetail: Key (email)=(amina@example.com) already exists.' } },
            { sql: 'DROP TABLE orders', state: { status: 'declined' } },
            { sql: 'DROP TABLE customers', state: { status: 'expired' } },
        ];
        const second = scripted([() => say('It is done.')]);
        const after = await ask({ question: 'Did it work?', history: [asked.turn], news, model: second, db: fakeDb(), masker: m, protocol: 'tools' });
        const told = lastContent(second.requests[0].messages);
        equal(
            'the next question says what became of each change',
            told,
            [
                '<since_your_last_answer>',
                "The user reviewed this change and ran it. 1 row changed.\n```sql\nUPDATE customers SET country = 'IE' WHERE email = '<email_1>'\n```",
                "The user tried to run this change. It failed and nothing changed: duplicate key\nDetail: Key (email)=(<email_1>) already exists.\n```sql\nINSERT INTO customers (email) VALUES ('<email_1>')\n```",
                'The user reviewed this change and chose not to run it.\n```sql\nDROP TABLE orders\n```',
                '</since_your_last_answer>',
                '',
                'Did it work?',
            ].join('\n'),
        );
        leaks('What became of a change', second.requests);
        const entry = { undo: 'undo-1' } as AuditEntry;
        const undo = async (state: ChangeNews['state']) => (await changeNewsText([{ sql: 'DROP TABLE orders', state }], null)) ?? '';
        check('a change that can be undone says so', (await undo({ status: 'done', rows: 3, entry })).includes('3 rows changed. It can be undone'));
        check('...and one that cannot says nothing of it', !/undo/i.test(await undo({ status: 'done', rows: 3 })));
        check('...and one that was is not taken for a change that failed', (await undo({ status: 'undone' })).includes('took it back with Undo: what it changed was put back.'));
        const third = scripted([() => say('Yes.')]);
        await ask({ question: 'Sure?', history: [asked.turn, after.turn], model: third, db: fakeDb(), masker: m, protocol: 'tools' });
        equal('...and it stays in the conversation, once', third.requests[0].messages.filter((x) => x.content.includes('since_your_last_answer')).map((x) => x.content), [told]);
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

    // ---- an answer on screen while it is written ----
    {
        const isQuery = (reply: string) => {
            const r = readTextReply(reply);
            return r.type === 'query' && (/^select/i.test(r.sql) || !r.preface);
        };
        const at = (raw: string, closesThinking = false) => draftOf(raw, { isQuery, closesThinking });
        const each = (raw: string) => Array.from({ length: raw.length + 1 }, (_, i) => at(raw.slice(0, i)));
        equal('a number is never on screen half written', each('It was 1,170 hours in all.').filter((d) => /\d/.test(d) && !d.includes('1,170')), []);
        equal('...nor a stand-in', each('Ask <name_1> or < email_12 > about it now.').filter((d) => /<[^>]*$/.test(d)), []);
        equal('...with a number right after it either', each('Rows of < name_1 >1 170 now.').filter((d) => /<[^>]*$/.test(d)), []);
        check('a "less than" is still written', at('The ones with x < 5 are ').endsWith('x < 5 are'));
        equal('bold and code show without their marks from the first word', [at('It was **1,170 hours '), at('Look at `orders.total '), at('It was ** ')], ['It was **1,170 hours**', 'Look at `orders.total`', 'It was']);
        equal('a list item waits for its words', [at('Two:\n- '), at('Two:\n- France \n2. ')], ['Two:', 'Two:\n- France']);
        const change = "Here it is:\n```sql\nUPDATE t SET a = 1 WHERE id = 2\n```\nRun it when ready.";
        equal('a statement comes in whole', [...new Set(each(change).map((d) => (d.match(/```/g) ?? []).length))], [0, 2]);
        check('...and none of it before that', each(change).every((d) => !d.includes('UPDATE') || d.includes('id = 2\n```')));
        equal('a query without a fence is not shown, nor a CTE', [at('SELECT name FROM customers '), at('WITH recent AS (SELECT 1 '), at('With recent ')], ['', '', '']);
        equal('...but a sentence that starts with With is', at('With 12 orders, France leads the '), 'With 12 orders, France leads the');
        equal('reasoning is not shown', [at('<think>The user wants '), at('<think>Hm.</think>\nTwo of them '), at('Hm, let me see '), at('Hm, let me see ', true), at('Hm.</think> Two of them ', true)], ['', 'Two of them', 'Hm, let me see', '', 'Two of them']);

        equal('a number written with spaces waits for all of it', each('It was 1 170 hours, or 2\u202f340 in all.').filter((d) => /(^|\s)(1|2|1 17|2\u202f34)$/.test(d)), []);
        equal('...and shows with the word after it', [at('It was 1 170 '), at('It was 1 170 hours, ')], ['It was', 'It was 1 170 hours,']);
        equal('a CTE that names its columns is not shown', [at('WITH t (a, b, c) '), at('WITH t (a, b, '), at('WITH t (a, b, c) AS ')], ['', '', '']);
        equal('...but a bracket after With is, once a word follows it', at('With France (120 orders in all) leading the '), 'With France (120 orders in all) leading the');
        equal('a number up against the end of a statement leaves it whole', [at(`${change.slice(0, -19)}P-168 `), at(`${change.slice(0, -19)}12 `)].map((d) => (d.match(/```/g) ?? []).length), [2, 2]);
        const stops = (raw: string) => draftOf(raw, { isQuery: () => false, looseNumber: (x) => x.indexOf('1,590') });
        equal('what comes before a held number stays as it was', [stops('Row P-168 1,590 hours '), stops('**1,590 hours** '), stops('In all (1,590 of '), stops("```sql\nUPDATE t SET a = 1\n```1,590 rows "), stops('Ask < name_1 >1,590 ')], ['Row P-168', '', 'In all', "```sql\nUPDATE t SET a = 1\n```", 'Ask']);
        {
            const lines = 'It had 159 shifts.\n```sql\nSELECT 777\n```\n\n1. France, 1,170 hours\n2. Spain, on 15 January, 1,590 hours\n';
            const evidence = [{ rows: [[159, 1170]] }];
            const one = numberCheck(evidence, []);
            const wrong = Array.from({ length: lines.length + 1 }, (_, i) => lines.slice(0, i)).filter((d) => JSON.stringify(one(d)) !== JSON.stringify(numberCheck(evidence, [])(d)));
            equal('a check that has read the lines before finds what a new one does', [wrong, one('1,590')], [[], [{ value: 1590, at: 0 }]]);
        }
        const reasoner = scripted([() => say('Hm, let me see. The user wants a list.</think>\nTwo orders came in.')]);
        const reasoned: AskProgress[] = [];
        await ask({ question: 'q', history: [], model: written(reasoner), db: fakeDb(), masker: null, protocol: 'tools', closesThinking: true, onProgress: (p) => reasoned.push(p) });
        check('a model known to close its reasoning without opening it shows none of it', drafts(reasoned).length > 0 && drafts(reasoned).every((d) => 'Two orders came in.'.startsWith(d)), JSON.stringify(drafts(reasoned)));

        {
            const plain = { question: 'q', history: [], masker: null, protocol: 'tools' as const, closesThinking: null };
            const first = async (...replies: ModelTurn[]) => {
                const heard: AskProgress[] = [];
                const result = await ask({ ...plain, db: fakeDb(), model: written(scripted(replies.map((r) => () => r))), onProgress: (p) => heard.push(p) }).then((r) => r.answer, (e: Error) => e.message);
                return { seen: drafts(heard), result };
            };
            const hm = await first(say('Hm, the user wants a list.</think>\nTwo orders came in.'));
            check('the first reply of a model shows none of its reasoning either', hm.seen.length > 0 && hm.seen.every((d) => 'Two orders came in.'.startsWith(d)), JSON.stringify(hm.seen));
            equal('...and one that opens it, or has none, is waited for', [(await first(say('<think>Hm.</think>\nTwo orders.'))).seen.length > 0, await first(say('Two orders came in.'))], [true, { seen: [], result: 'Two orders came in.' }]);
            check('...once: a query without a word before it settles it', (await first(call('SELECT id FROM orders'), say('Two orders came in.'))).seen.includes('Two orders came'));
            const both = await first({ ...call('SELECT id FROM orders'), text: 'Hm, orders.</think>' }, say('Hm, two rows.</think>Two orders came in.'));
            check('...and reasoning before one is remembered for the answer', both.seen.length > 0 && both.seen.every((d) => 'Two orders came in.'.startsWith(d)), JSON.stringify(both.seen));
            const spent = await first({ ...call('SELECT id FROM orders'), text: 'Hm, orders.</think>' }, { text: 'Hm, two rows, and', toolCalls: [], thought: true, cut: true });
            check('reasoning that ran out of room is not an answer', !spent.seen.length && spent.result.includes('spent its whole reply reasoning'), JSON.stringify(spent));
            const after = (text: string, was: boolean | null, cut = false) => closesAfter({ text, cut }, was);
            equal('what a reply says of the ones after it', [after('Hm.</think>Two.', null), after('<think>Hm.</think>Two.', null), after('Two.', null), after('', null), after('Hm', null, true)], [true, false, false, false, null]);
            equal('...and of a model already known', [after('Hm.</think>Two.', false), after('Two.', true), after('', true), after('Hm', true, true)], [true, false, true, true]);
        }

        const session = new MaskSession();
        const masker: Masker = { session, ctx: ctx() };
        const model = scripted([
            () => ({ ...call("SELECT id, name, email, note FROM customers WHERE email = '<email_1>'"), text: 'Let me look up <email_1> first.' }),
            () => say('It is **<name_1>**, at <email_1>.'),
        ]);
        const progress: AskProgress[] = [];
        const result = await ask({ question: 'Who is amina@example.com?', history: [], model: written(model), db: fakeDb(), masker, protocol: 'tools', onProgress: (p) => progress.push(p) });
        const seen = drafts(progress);
        check('the answer is on screen before it is done, with the real values in it', seen.some((d) => d.includes('**Amina Farouk**')) && result.answer.includes('Amina Farouk'), JSON.stringify(seen));
        equal('...and never a stand-in, whole or in part', seen.filter((d) => /<|_\d/.test(d)), []);
        check('each draft is the start of what came of it', seen.every((d) => ['Let me look up amina@example.com first.', result.answer].some((whole) => whole.startsWith(d.replace(/\*\*$/, '')))), JSON.stringify(seen));
        check('what the model is sent is still masked', !/amina@example\.com|Amina/.test(JSON.stringify(model.requests)));

        const textual = scripted([() => say('I will list them.\n```sql\nSELECT id FROM orders\n```'), () => say('Two orders came in.')]);
        const inText: AskProgress[] = [];
        await ask({ question: 'q', history: [], model: written(textual), db: fakeDb(), masker: null, protocol: 'text', onProgress: (p) => inText.push(p) });
        check('without tools, the query Star is about to run is never shown as its answer', drafts(inText).every((d) => !d.includes('SELECT')) && drafts(inText).includes('I will list them.'), JSON.stringify(drafts(inText)));

        const shifts: AskDatabase = { dialect: 'sqlite', schema: SCHEMA, read: async () => ({ columns: ['shifts', 'hours'], rows: [[159, 1170]], truncated: false }) };
        const fixed = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('1,590 hours over 159 shifts.'), () => say('1,170 hours over 159 shifts.')]);
        const again: AskProgress[] = [];
        const q = { question: 'How many hours?', history: [], masker: null, protocol: 'tools' as const };
        await ask({ ...q, model: written(fixed), db: shifts, onProgress: (p) => again.push(p) });
        const checking = (all: AskProgress[]) => all.filter((p) => p.phase === 'thinking' && p.checking);
        const onScreen = (all: AskProgress[]) => all.flatMap((p) => ('text' in p && p.text ? [p.text] : 'note' in p ? [p.note] : []));
        equal('a number no query returned is never on screen before it is checked', onScreen(again).filter((d) => d.includes('590')), []);
        check('...and the new answer is written as a second try', again.slice(again.indexOf(checking(again)[0])).some((p) => p.phase === 'writing' && p.checking === true && p.text.startsWith('1,170')));

        const later = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('All **159 shifts** on 15 January came to **€1,590 in all**, or 10 each.'), () => say('All 159 shifts came to 1,170 hours in all.')]);
        const partly: AskProgress[] = [];
        await ask({ ...q, model: written(later), db: shifts, onProgress: (p) => partly.push(p) });
        equal('what comes before it is, and stays while it is checked', checking(partly).map((p) => (p.phase === 'thinking' ? p.text : '')), ['All **159 shifts** on 15 January came to']);
        check('...with nothing from the number on, its marks included', onScreen(partly).every((d) => !/590|€|10 each/.test(d)), JSON.stringify(onScreen(partly)));
        const insists = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('It was 1,590 hours.')]);
        const held: AskProgress[] = [];
        const kept = await ask({ ...q, model: written(insists), db: shifts, onProgress: (p) => held.push(p) });
        equal('...nor on the second try: it comes with the note that no query returned it', [onScreen(held).filter((d) => d.includes('590')), kept.answer, kept.unsupported], [[], 'It was 1,590 hours.', [1590]]);
        const noted = scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => ({ ...call('SELECT h FROM shifts LIMIT 20'), text: 'That gives 1,590 hours. Let me look at 20 of them.' }), () => say('1,170 hours.')]);
        const notes: AskProgress[] = [];
        await ask({ ...q, model: written(noted), db: shifts, onProgress: (p) => notes.push(p) });
        equal('...nor in what it says before another query, which keeps the rest', [onScreen(notes).filter((d) => d.includes('590')), notes.flatMap((p) => (p.phase === 'querying' ? [p.note] : []))], [[], ['', 'Let me look at 20 of them.']]);
        const free: AskProgress[] = [];
        await ask({ ...q, model: written(scripted([() => say('I know about 40 kinds of question.')])), db: shifts, onProgress: (p) => free.push(p) });
        check('an answer with no query behind it is written as it comes', drafts(free).includes('I know about 40 kinds of'), JSON.stringify(drafts(free)));
        const silent: AskProgress[] = [];
        await ask({ ...q, model: scripted([() => call('SELECT COUNT(*), SUM(h) FROM shifts'), () => say('1,590 hours.'), () => say('1,170 hours.')]), db: shifts, onProgress: (p) => silent.push(p) });
        equal('an answer that came whole is not put on screen to be checked', silent.filter((p) => p.phase === 'writing' || (p.phase === 'thinking' && p.text)), []);
    }

    // ---- a reply that ran out of room ----
    {
        const q = { question: 'Make them gold', history: [], db: fakeDb(), masker: null, protocol: 'tools' as const };
        const half = "```sql\nUPDATE customers SET tier = 'gold'\n";
        const some = await ask({ ...q, model: scripted([() => ({ text: `This does it:\n${half}`, toolCalls: [], cut: true })]) });
        check('half a statement is never offered: an UPDATE may have lost its WHERE', !some.answer.includes('UPDATE') && some.answer.startsWith('This does it:') && some.answer.includes('ran out of room'), some.answer);
        const whole = await ask({ ...q, model: scripted([() => ({ text: `This does it:\n${half}WHERE id = 1\n\`\`\`\nAnd then`, toolCalls: [], cut: true })]) });
        check('...a whole one before the cut still is', whole.answer.includes('WHERE id = 1') && !whole.answer.includes('ran out of room'), whole.answer);
        const open = await ask({ ...q, model: scripted([() => say(`This does it:\n${half}WHERE id = 1`)]) });
        check('...and so is one a finished reply forgot to close', open.answer.includes('WHERE id = 1'), open.answer);
        const none = await ask({ ...q, model: scripted([() => ({ text: half, toolCalls: [], thought: true, cut: true })]) }).then(() => '', (e: Error) => e.message);
        check('...and an answer that was only that says so', none.includes('in the middle of a statement'), none);
        const steps = (await ask({ ...q, model: scripted([() => ({ text: '', toolCalls: [{ id: 'a', name: 'run_query', arguments: "UPDATE customers SET tier = 'gold'" }], cut: true }), () => say('I could not.')]) })).steps;
        equal('...nor is half a call run or offered', steps, []);
    }

    // ---- a reply put together from its pieces ----
    {
        const args = '{"sql":"SELECT 1"}';
        const one = { id: 'a', name: 'run_query', arguments: args };
        equal('words are joined, and a call from its pieces', assembled({ role: 'assistant', content: '' }, { content: 'Let me ' }, { content: 'look.' }, piece(0, 'a', 'run_query', ''), piece(0, undefined, undefined, args.slice(0, 7)), piece(0, undefined, undefined, args.slice(7))), {
            text: 'Let me look.',
            toolCalls: [one],
            thought: false,
        });
        const two = [one, { ...one, id: 'b' }];
        equal('two calls by their numbers', assembled(piece(0, 'a', 'run_query', args), piece(1, 'b', 'run_query', args)).toolCalls, two);
        equal('...both sent as number 0', assembled(piece(0, 'a', 'run_query', args), piece(0, 'b', 'run_query', args)).toolCalls, two);
        equal('...or without numbers', assembled(piece(undefined, 'a', 'run_query', args), piece(undefined, 'b', 'run_query', args)).toolCalls, two);
        equal('...or without numbers, in pieces', assembled(piece(undefined, 'a', 'run_query', args), piece(undefined, 'b', 'run_query', ''), piece(undefined, undefined, undefined, args.slice(0, 7)), piece(undefined, undefined, undefined, args.slice(7))).toolCalls, two);
        equal('...or without ids', assembled(piece(0, undefined, 'run_query', args), piece(0, undefined, 'run_query', args)).toolCalls.length, 2);
        equal('a new id on every piece is still one call', assembled(piece(0, 'a', 'run_query', ''), piece(0, 'b', undefined, args.slice(0, 7)), piece(0, 'c', undefined, args.slice(7))).toolCalls, [one]);
        equal('the name on every piece is still one call', assembled(piece(0, 'a', 'run_query', args.slice(0, 7)), piece(0, 'a', 'run_query', args.slice(7))).toolCalls, [one]);
        const ends = (finish: string | null) => {
            const reply = new StreamedReply();
            reply.add(chunk({ content: 'x' }));
            reply.add(chunk({}, finish));
            return [reply.finished, reply.turn().cut ?? false];
        };
        equal('a reply that never said it was over is not finished, and one out of room is cut', [ends(null), ends('stop'), ends('length')], [[false, false], [true, false], [true, true]]);
        const cut = new StreamedReply();
        cut.add(chunk({ reasoning: 'Hm.' }));
        cut.add({ ...chunk({}), choices: [] });
        equal('reasoning beside the answer is noticed, and an empty piece does no harm', cut.turn(), { text: '', toolCalls: [], thought: true });
        const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
        equal('a refusal to stream is told from another', [refusedStreaming(refusal(400, 'Your organization must be verified to stream this model.')), refusedStreaming(refusal(400, 'llama3 does not support tools')), refusedStreaming(new Error('stream'))], [true, false, false]);
        equal('...an old llama.cpp counts, and a gateway whose upstream failed does not', [refusedStreaming(refusal(500, 'Cannot use tools with stream')), refusedStreaming(refusal(400, 'Upstream request failed'))], [true, false]);
    }

    // ---- the reply on its way from Rust, read by the SDK the app uses ----
    {
        /** The SDK over a request the test answers by hand. */
        const wired = (play: (say: (event: ProxyEvent) => void) => void | Promise<void>) => {
            const log = { cancelled: 0 };
            const client = new OpenAI({
                apiKey: 'k',
                baseURL: 'http://localhost/v1',
                dangerouslyAllowBrowser: true,
                maxRetries: 0,
                fetch: (_url, init) => streamedResponse(async (onEvent) => void (await play(onEvent)), () => log.cancelled++, init?.signal),
            });
            const read = async (signal?: AbortSignal) => {
                const reply = new StreamedReply();
                for await (const c of await client.chat.completions.create({ model: 'm', messages: [], stream: true }, { signal })) reply.add(c);
                return reply;
            };
            return { log, read };
        };
        const head = (status = 200, type = 'text/event-stream'): ProxyEvent => ({ kind: 'head', status, statusText: '', headers: { 'content-type': type } });
        const line = (delta: Delta) => `data: ${JSON.stringify(chunk(delta))}\n\n`;
        const tick = () => new Promise((r) => setTimeout(r, 0));

        const whole = line({ content: 'Caf\u00e9 ' }) + line({ content: '\u2713 done' }) + 'data: [DONE]\n\n';
        const good = wired(async (send) => {
            send(head());
            for (const ch of whole) send({ kind: 'text', text: ch });
            await tick();
            send({ kind: 'end' });
        });
        equal('a reply cut anywhere reads the same', (await good.read()).text, 'Caf\u00e9 \u2713 done');
        await tick();
        equal('...and one that ended is not hung up on', good.log.cancelled, 0);

        const failure = async (work: Promise<unknown>) => work.then(() => 'no error', (e: unknown) => `${(e as { status?: number }).status ?? ''} ${e instanceof Error ? e.message : String(e)}`.trim());
        const broken = wired((send) => {
            send(head());
            send({ kind: 'text', text: line({ content: 'Half' }) });
            send({ kind: 'failed', message: 'error decoding response body' });
        });
        check('a reply that breaks off is an error, not a short answer', (await failure(broken.read())).includes('broke off partway'));
        const refused = wired((send) => {
            send(head(400, 'application/json'));
            send({ kind: 'text', text: '{"error":{"message":"llama3 does not support tools"}}' });
            send({ kind: 'end' });
        });
        equal('a refusal keeps its status and words', await failure(refused.read()), '400 400 llama3 does not support tools');
        const unreachable = wired(() => Promise.reject(new Error('refused')));
        equal('a server that is not there reads as before', await failure(unreachable.read()), 'Connection error.');
        const plain = wired((send) => {
            send(head(200, 'application/json'));
            send({ kind: 'text', text: '{"choices":[{"message":{"content":"Hi"}}]}' });
            send({ kind: 'end' });
        });
        equal('a server that does not stream is noticed, to be asked again', (await plain.read()).begun, false);

        const abort = new AbortController();
        const slow = wired((send) => {
            send(head());
            send({ kind: 'text', text: line({ content: 'One' }) });
            setTimeout(() => abort.abort(), 5);
            return new Promise(() => {});
        });
        const started = Date.now();
        await slow.read(abort.signal);
        check('Stop hangs up at once, without waiting for the rest', slow.log.cancelled === 1 && Date.now() - started < 1000);
        const early = new AbortController();
        const waiting = wired(() => {
            setTimeout(() => early.abort(), 5);
            return new Promise(() => {});
        });
        equal('...and before the first word too', [await failure(waiting.read(early.signal)), waiting.log.cancelled], ['Request was aborted.', 1]);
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
