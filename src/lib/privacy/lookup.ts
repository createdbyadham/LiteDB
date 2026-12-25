// People and private values named in a question, found by asking the database.
//
// The name model (names.ts) guesses from how a question reads, and on "How
// many orders has Grace Okoro placed?" it can guess wrong. The database does
// not have to guess: if a customer is called Grace Okoro, the question names
// a customer. So before a question leaves, its words are compared with the
// values in every column that is masked or hidden, on the user's own
// connection. The model is never involved, and what it finds is certain.
//
// What stays with the name model: people who are not in the database.
//
// A whole value always counts. One word of a longer name counts too ("what
// did Grace buy?"), but many words are also names: in a table of a hundred
// thousand customers there is a Price, a Long and a May. Those count only
// where they read as a name; see `standsAlone`.
//
// Pure, with the query runner passed in: the app, the self-test and the eval
// harness run the same code.

import { quoteIdent, tableSql } from '../types';
import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { castToText, firstRows, textLiteral } from '../sqlDialect';
import { columnKind, concealed, type ColumnLevel } from './columns';
import type { Detection, SensitiveKind } from './detect';

/** Runs one read-only query, and gives up when the signal says so. */
export type LookupReader = (sql: string, maxRows: number, signal: AbortSignal) => Promise<unknown[][]>;

/** A first and a last name asked about together, and the tables where one row has both. */
export interface Person {
    /** As the database spells them. */
    names: [string, string];
    in: { table: string; columns: [string, string]; several: boolean }[];
}

export interface LookupResult {
    spans: Detection[];
    people: Person[];
    /** False when the time ran out or a column could not be read: some values were not compared. */
    complete: boolean;
}

export interface LookupOptions {
    schema: DatabaseSchema;
    levelOf: (column: string, tables: string[]) => ColumnLevel;
    read: LookupReader;
    /** For all of it. A scan of a very large table stops here, and the result says so. */
    budgetMs?: number;
}

const BUDGET_MS = 3000;
/** Distinct values read per query. When more match, the words found are dropped and the rest asked for again. */
const ROWS = 200;
/** Words looked at in one question. */
const MAX_WORDS = 80;
/** Words in the longest value looked for whole. */
const MAX_PHRASE = 5;
/** Queries spent on finding which table has a first and a last name in one row. */
const MAX_PEOPLE_QUERIES = 12;

/** Found by their shape in any text (detect.ts), so not worth a query; a password is never asked about. */
const BY_SHAPE = new Set<SensitiveKind>(['email', 'phone', 'card', 'iban', 'ip', 'token', 'password', 'birthdate']);
/** Kinds whose values are made of words that name someone by themselves. */
const IN_PARTS = new Set<SensitiveKind>(['name']);

const TEXTUAL = /char|text|string|clob|name/i;

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** Never a name by themselves: only beside one, as in "Paris Hilton" or "An Nguyen". */
const BESIDE_A_NAME = words(`
    a an and any are as at be been but by can could did do does for from had has have he her here him his how i if in into is it
    its me my no not of off on one or our out per she so some than that the their them then there these they this those to too
    two three four five six seven eight nine ten up us was we were what when where which who whom whose why with would you your
    january february march april may june july august september october november december
    monday tuesday wednesday thursday friday saturday sunday jan feb mar apr jun jul aug sep sept oct nov dec
    africa america asia europe england scotland wales ireland britain france germany spain italy portugal holland netherlands
    belgium austria switzerland poland greece turkey russia china japan korea india pakistan israel jordan lebanon egypt sudan
    ghana nigeria kenya mali chad niger congo angola cuba peru chile brazil mexico canada australia georgia virginia carolina
    dakota indiana montana nevada texas florida washington london paris berlin rome milan madrid lisbon vienna florence
    venice sydney melbourne adelaide york boston austin dallas houston denver phoenix chicago lincoln jackson madison
    dubai doha cairo lagos nairobi delhi tokyo seoul
    sweden norway denmark finland iceland hungary romania bulgaria croatia serbia slovakia slovenia ukraine czechia estonia
    latvia lithuania argentina colombia ecuador uruguay morocco tunisia algeria libya iraq iran syria yemen oman qatar kuwait
    bahrain emirates uae uk usa vietnam thailand indonesia malaysia singapore philippines taiwan nepal bangladesh
`);

/**
 * How people talk to a chat, and how they ask for reports. The name model has
 * learned from documents: "undo that" and "in usd" look like names to it.
 */
const NOT_A_NAME = words(`
    undo undone undoing redo revert reverted reverting rollback retry retrying rerun pls plz please thx thanks thank ty cheers ok
    okay kk yes yep yeah yup yea nah nope nvm nevermind mind lol lmao wtf omg hmm hm huh oops wow cool nice awesome perfect hey
    hi hello bye ahead continue cancel wait star litedb sql csv json excel xlsx pdf chart charts graph plot histogram avg
    ytd mtd qtd yoy mrr arr arpu aov ltv cac gmv churn churned kpi kpis vat usd eur gbp aed euro euros dollar dollars pounds
    cents desc asc sku skus uuid uuids url urls null nulls query queries rename renamed archive archived upgrade upgraded
    downgrade downgraded summarize summarise bestseller bestsellers export exported import imported
`);

/**
 * Everyday words, and the ones people use to ask about data. Among enough
 * customers someone is called each of them, so here they are a name only when
 * written with a capital inside a sentence.
 */
const MAYBE_A_NAME = words(`
    about above account accounts across active actual actually add added address after again against age ages ago all along
    alongside alphabetical alphabetically already also although always among amount another anyone anything appear appears
    around arrive arrived art ascending ask available average averages away back bad baker bank banks based because become
    before begin being bell belong below berry beside besides best better between beyond big biggest bill billed bills bird
    bishop black blue bond book books borrow both bottom bought branch brand break bright bring brown buck build burns bush
    business butler buy buyer buyers calculate call called canceled cancelled card carpenter carter case cases cash
    categories category chance change changed changes charge charged charges chase cheap cheaper cheapest check choose
    church city clay client clients close closed code column combine combined come comes comment common compare compared
    complete completed condition contain contains cook cooper copy correct cost costs count country create created cross
    current currently customer customers cut daily data database date dates dawn day days decrease delete deleted deliver
    delivered department descending describe detail details differ difference different discount discounts display distinct
    distribution divide done down duplicate duplicates during each earlier earliest early earn earned east either else email
    employee employees empty end ended english enough entire equal equals even ever every everyone everything exactly except
    exclude excluding exist existing exists expensive explain extra fall far farmer fast fastest few fewer fewest field
    figure filter finally find fine first fish fisher flowers follow following ford forest form former foster found fox free
    french frequent frequently full further get gets getting gift give given gives glass go goes going gold golden gone good
    got grand grant gray great greater greatest green grew grey gross group grouped grow growth guest half hall hand happen
    happened happy hardly hardy harmony having head heath help hidden high highest hill history hold holiday home hourly
    hours house hunt hunter id identify ids inactive include included includes including increase individual information
    inside instead inventory invoice invoices item items itself join joined judge just keep kept key keys kind king knight
    know known lamb land large largest last lasted late later latest law lead least leave lee left less let letter level
    light like limit line list listed little live loan location locations lock long longer longest look lord lost love low
    lowest made main major make makes man manager managers many mark marks mason match max maximum maybe mean means measure
    media median member members mention met method middle mill miller min minimum minus missing modified money month monthly
    months moon moore more most move moved much multiple must name names near nearly need needs neither net never new newer
    newest next night noble nobody none nor north notes nothing now null number numbers oak occur often old oldest olive
    once ones ongoing only open opened opposite order ordered ordering orders other others otherwise outside over overall
    overdue owe owed own owned page paid pair park parks particular past pay paying payment payments peace pearl pending
    people percent percentage perhaps period person phone pick piece place placed plan plans please plus point pond poor pop
    popular porter position positive possible post power pray present previous previously price priced prices primary prince
    pro probably produce product products profile profit project projects provide purchase purchased purchases put
    quantities quantity quarter queen question quick rank ranked ranking rate rather rating ratings ratio ray reach reached
    read real really reason receive received recent recently record records red refund refunded refunds region register
    registered related remaining remember remote remove rent repeat repeated report reports request requests respectively
    rest result results return returned returns revenue review reviewed reviews rice rich right ring river rivers rob rock
    rose rough round row rows ruby running runs sage sale sales same savage save say schedule school score second see seen
    select sell seller selling send sent separate separately set several sharp ship shipment shipments shipped shipping shop
    short should show shown shows side sierra sign signed signup signups silver similar simple since single size sky slow
    small smaller smallest smart sold someone something sometimes son soon sort sorted south specific spend spending spends
    spent split spring staff star stars start started starting state status still stock stone stop store storm street strong
    such sum summer sunny supplier suppliers support supposed sure swan table tables tag take tax taylor team tell temple
    text thing things think third though through throughout ticket tickets tier till time times title today together
    tomorrow took top total totals toward town trade transaction transactions tree trends true try turn twice type typical
    typically under unique unit units unless unpaid until upcoming update updated upon use user users usually value values
    various versus very via view violet visit visits walker wall want wants ward warehouse waters way week weekly weeks
    weight well wells went west whether while white whoever whole wide will win winter wise within without wolf wood woods
    word work worked works worse worth write written wrong year yearly years yesterday yet young zero
    american british chinese dutch european german indian italian japanese spanish swedish
`);

/** Everyday words that are first names too: with another word after them, as in "rose carter", they are kept as one. */
const FIRST_NAMES = words(`
    adelaide april art august austin bill carolina chad chase dawn florence georgia hunter israel jackson jordan june king lee
    lincoln london madison mark mason may olive paris pearl prince rich rob rose ruby sage summer sunny sydney taylor violet
    virginia will
`);

/** An everyday word in any of its forms: showing, shows and showed are show. */
function everyday(key: string): boolean {
    if (MAYBE_A_NAME.has(key)) return true;
    const base = /^(.{3,}?)(?:s|es|d|ed|ing|ly)$/.exec(key)?.[1];
    if (!base) return false;
    return [key.replace(/(s|d|ly)$/, ''), key.replace(/(es|ed|ing)$/, ''), key.replace(/ing$/, 'e'), key.replace(/ies$/, 'y')].some((k) => k !== key && MAYBE_A_NAME.has(k));
}

interface Word {
    start: number;
    end: number;
    /** Lower case, straight apostrophes, no possessive: how it is compared. */
    key: string;
    capital: boolean;
    /** Written with 's: "Grace's orders". */
    owns: boolean;
    startsSentence: boolean;
    /** Only a space between it and the word before. */
    joined: boolean;
}

const WORD = /[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}_-]|['\u2019.](?=[\p{L}\p{N}]))*/gu;

function keyOf(text: string): string {
    return text.replace(/\u2019/g, "'").toLowerCase();
}

function keysOf(value: string): string[] {
    return [...value.matchAll(WORD)].map((m) => keyOf(m[0]));
}

/** The words of a question. "Grace's" is Grace. */
export function wordsOf(text: string): Word[] {
    // In a question typed in capitals, a capital says nothing.
    const cased = /\p{Ll}/u.test(text);
    const out: Word[] = [];
    for (const m of text.matchAll(WORD)) {
        const start = m.index ?? 0;
        const whole = m[0].replace(/['\u2019]s$/i, '');
        const before = text.slice(0, start).trimEnd();
        const last = out[out.length - 1];
        out.push({
            start,
            end: start + whole.length,
            key: keyOf(whole),
            capital: cased && /^\p{Lu}/u.test(whole),
            owns: whole.length < m[0].length,
            startsSentence: !before || /[.!?:;\n]$/.test(before),
            joined: !!last && /^ +$/.test(text.slice(last.end, start)),
        });
        if (out.length >= MAX_WORDS) break;
    }
    return out;
}

/** `customer_orders` is customer and orders, `createdAt` is created and at. */
export function wordsInSchema(schema: DatabaseSchema): Set<string> {
    const names = schema.tables.flatMap((t) => [t.name, ...t.columns.map((c) => c.name)]);
    return new Set(names.flatMap((n) => n.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length > 2));
}

/**
 * The name model's guesses about a question, without the ones that are only
 * everyday words: it sees a name in "undo", "same for germany" and "delete
 * them". `looked`: the database was asked about every word, so a lower case
 * "rose" that is left is no customer. `schemaWords` are sent with the schema anyway.
 */
export function withoutEveryday(text: string, spans: Detection[], o: { looked: boolean; schemaWords?: ReadonlySet<string> }): Detection[] {
    if (!spans.length) return spans;
    const all = wordsOf(text);
    const plain = (w: Word) => {
        if (NOT_A_NAME.has(w.key)) return true;
        if (w.capital && !w.startsSentence) return o.looked && BESIDE_A_NAME.has(w.key);
        return BESIDE_A_NAME.has(w.key) || !!o.schemaWords?.has(w.key) || (o.looked && everyday(w.key));
    };
    // "april" and "jones", guessed apart, are one name.
    const whole: Detection[] = [];
    for (const span of [...spans].sort((a, b) => a.start - b.start)) {
        const last = whole[whole.length - 1];
        if (last && last.kind === 'name' && span.kind === 'name' && /^ ?$/.test(text.slice(last.end, span.start))) whole[whole.length - 1] = { ...last, end: Math.max(last.end, span.end) };
        else whole.push(span);
    }
    return whole.flatMap((span) => {
        if (span.kind !== 'name') return [span];
        const inside = all.filter((w) => w.start < span.end && w.end > span.start);
        if (!inside.length) return [span];
        const named = inside.some((w, i) => FIRST_NAMES.has(w.key) && inside[i + 1]?.joined && !NOT_A_NAME.has(inside[i + 1].key) && !BESIDE_A_NAME.has(inside[i + 1].key));
        if (!named && inside.every(plain)) return [];
        // "undo bruno" is one guess: the name is the rest of it. Other words stay, "Will Smith" is whole.
        let [first, last] = [0, inside.length - 1];
        while (NOT_A_NAME.has(inside[first].key)) first++;
        while (NOT_A_NAME.has(inside[last].key)) last--;
        return [{ ...span, start: first ? inside[first].start : span.start, end: last < inside.length - 1 ? inside[last].end : span.end }];
    });
}

interface Column {
    table: string;
    /** The table as SQL names it, when that is more than its name in quotes (TableSchema.sqlName). */
    sqlName?: string;
    name: string;
    type?: string;
    kind: SensitiveKind;
}

const from = (c: Pick<Column, 'table' | 'sqlName'>, dialect: SqlDialect) => tableSql({ name: c.table, sqlName: c.sqlName }, dialect);

/** Every text column whose values are private, by the rules or the user's choice. */
export function privateColumns(schema: DatabaseSchema, levelOf: LookupOptions['levelOf']): Column[] {
    const out: Column[] = [];
    for (const table of schema.tables) {
        for (const column of table.columns) {
            if (!concealed(levelOf(column.name, [table.name]))) continue;
            const kind = columnKind(column.name, table.name) ?? 'value';
            if (BY_SHAPE.has(kind)) continue;
            // SQLite allows a column with no type at all.
            if (column.type && !TEXTUAL.test(column.type)) continue;
            out.push({ table: table.name, sqlName: table.sqlName, name: column.name, type: column.type, kind });
        }
    }
    return out;
}

const literal = textLiteral;

/** A column of text as text. Oracle's need no cast, and one would lose what the database's character set has no letter for. */
const textOf = (column: string, dialect: SqlDialect) => {
    const name = quoteIdent(column, 'column', dialect);
    return dialect === 'oracle' ? name : castToText(name, dialect);
};

/**
 * How a key may look after the database's own lower(). SQLite's only knows
 * ASCII: it leaves the capital in "Élodie", so that spelling is asked for too.
 */
function spellings(key: string): string[] {
    const capitals = key.replace(/(^|[ -])(\p{L})/gu, (_, gap: string, c: string) => gap + c.toUpperCase());
    const ascii = capitals.replace(/[A-Z]/g, (c) => c.toLowerCase());
    return ascii === key ? [key] : [key, ascii];
}

/** Values of one column that are one of `whole`, or hold one of `parts` as a word. */
export function lookupSql(column: Column, whole: string[], parts: string[], dialect: SqlDialect): string {
    // A CLOB can be neither listed once each nor compared with a list.
    const text = dialect === 'oracle' && /CLOB/i.test(column.type ?? '') ? `DBMS_LOB.SUBSTR(${textOf(column.name, dialect)}, 1000, 1)` : textOf(column.name, dialect);
    const value = `LOWER(${text})`;
    // SQLite's LIKE ignores case by itself; a LOWER for every pattern and row made a large table twice as slow.
    const like = dialect === 'sqlite' ? text : value;
    const tests: string[] = [];
    const all = [...new Set([...whole, ...parts].flatMap(spellings))];
    tests.push(`${value} IN (${all.map((k) => literal(k, dialect)).join(', ')})`);
    for (const part of parts.flatMap(spellings)) {
        // % and _ would match anything, and SQL Server reads [ as a set of letters. None belongs in a name.
        if (/[%_\\[]/.test(part)) continue;
        tests.push(...[`${part} %`, `% ${part}`, `% ${part} %`].map((p) => `${like} LIKE ${literal(p, dialect)}`));
    }
    return firstRows({ distinct: true, columns: text, from: `FROM ${from(column, dialect)} WHERE ${tests.join(' OR ')}` }, ROWS, dialect);
}

/** A row for each person called that, up to two: more than one is worth knowing, how many is not. */
export function personSql(table: Pick<Column, 'table' | 'sqlName'>, columns: [string, string], names: [string, string], dialect: SqlDialect): string {
    const is = (column: string, key: string) =>
        `LOWER(${textOf(column, dialect)}) IN (${spellings(key).map((k) => literal(k, dialect)).join(', ')})`;
    return firstRows({ columns: '1', from: `FROM ${from(table, dialect)} WHERE ${is(columns[0], names[0])} AND ${is(columns[1], names[1])}` }, 2, dialect);
}

/** A question waits for the time allowed and no longer, even when the database is slow to stop a query. */
function inTime<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const stop = () => reject(new Error('Out of time.'));
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}

/** Where `part` sits in `all`, as consecutive words; -1 when it does not. */
function indexOfRun(all: string[], part: string[]): number {
    for (let i = 0; i + part.length <= all.length; i++) if (part.every((p, j) => all[i + j] === p)) return i;
    return -1;
}

interface Found {
    kind: SensitiveKind;
    /** As the database writes it; null when it writes it more than one way. */
    as: string | null;
    /** Every value it was found in is longer than it. */
    part: boolean;
    /** The columns it was found in, by table.column. */
    places: Map<string, Column>;
}

function note(into: Map<string, Found>, key: string, column: Column, as: string, part: boolean): void {
    const known = into.get(key);
    const place = `${column.table}.${column.name}`;
    if (!known) {
        into.set(key, { kind: column.kind, as, part, places: new Map([[place, column]]) });
        return;
    }
    known.places.set(place, column);
    if (known.as !== as) known.as = null;
    if (!part) known.part = false;
}

/** Words in the names of tables and columns: "orders" in a question is the table, though someone may be called that. */
function schemaWords(schema: DatabaseSchema): Set<string> {
    const out = new Set<string>();
    for (const table of schema.tables) {
        for (const name of [table.name, ...table.columns.map((c) => c.name)]) {
            for (const part of name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
                if (part.length < 2) continue;
                out.add(part).add(`${part}s`);
                if (part.endsWith('s')) out.add(part.slice(0, -1));
                if (part.endsWith('y')) out.add(`${part.slice(0, -1)}ies`);
            }
        }
    }
    return out;
}

/** The private values a question names. */
export async function lookUpValues(text: string, o: LookupOptions): Promise<LookupResult> {
    const { schema } = o;
    const columns = privateColumns(schema, o.levelOf);
    const all = wordsOf(text);
    if (!columns.length || !all.length) return { spans: [], people: [], complete: true };

    const inSchema = schemaWords(schema);
    const ordinary = (key: string) => everyday(key) || inSchema.has(key);
    const askable = (w: Word) => w.key.length > 1 && /\p{L}/u.test(w.key);
    // Only words that could count by themselves or beside a name are worth asking about: not the What of "What is the total?".
    const plain = (w: Word | undefined) => !w || BESIDE_A_NAME.has(w.key) || ordinary(w.key);
    const singles = [
        ...new Set(
            all
                .filter((w, i) => askable(w) && (!plain(w) || (w.capital && (!w.startsSentence || w.owns || (all[i + 1]?.joined && !plain(all[i + 1]))))))
                .map((w) => w.key),
        ),
    ];
    const phrases: { from: number; to: number; keys: string[] }[] = [];
    for (let i = 0; i < all.length; i++) {
        for (let n = 2; n <= MAX_PHRASE && i + n <= all.length && all[i + n - 1].joined; n++) {
            const run = all.slice(i, i + n);
            if (run.every((w) => BESIDE_A_NAME.has(w.key) || !askable(w))) continue;
            phrases.push({ from: i, to: i + n - 1, keys: run.map((w) => w.key) });
        }
    }

    const wholes = new Map<string, Found>();
    const parts = new Map<string, Found>();
    // Not AbortSignal.timeout: its timer does not keep Node running, so a stuck query ended the evals and the self-test in silence.
    const stop = new AbortController();
    const deadline = stop.signal;
    const timer = setTimeout(() => stop.abort(), o.budgetMs ?? BUDGET_MS);
    let complete = true;

    const take = (value: string, column: Column) => {
        const keys = keysOf(value);
        const inParts = IN_PARTS.has(column.kind);
        for (const p of phrases) {
            const at = indexOfRun(keys, p.keys);
            if (at === -1 || (!inParts && keys.length !== p.keys.length)) continue;
            // The value itself, or the words of it the question used, as the database spells them.
            const spelled = [...value.matchAll(WORD)];
            const first = spelled[at];
            const last = spelled[at + p.keys.length - 1];
            note(wholes, p.keys.join(' '), column, value.slice(first.index ?? 0, (last.index ?? 0) + last[0].length), keys.length > p.keys.length);
        }
        for (const m of value.matchAll(WORD)) {
            const key = keyOf(m[0]);
            if (inParts || keys.length === 1) note(parts, key, column, m[0], keys.length > 1);
        }
    };

    try {
        await readColumns();
        const spans = spansFound();
        return { spans, people: await peopleIn(spans), complete };
    } finally {
        clearTimeout(timer);
    }

    /**
     * Which table a person asked about is in. Their first name alone is in
     * every table with people, and so is the last, which says nothing: what
     * counts is a row with both.
     */
    async function peopleIn(spans: Detection[]): Promise<Person[]> {
        const named = all.map((w) => ({ w, span: spans.findIndex((s) => s.kind === 'name' && s.start <= w.start && w.end <= s.end) })).filter((x) => x.span !== -1);
        const out: Person[] = [];
        let queries = 0;
        for (let i = 0; i + 1 < named.length; i++) {
            const [a, b] = [named[i], named[i + 1]];
            // "Grace Okoro", found as two values or as one; not the end of one name and the start of the next.
            if (!b.w.joined || a.w.owns) continue;
            if (a.span === b.span && spans[a.span].end !== b.w.end) continue;
            const [first, last] = [parts.get(a.w.key), parts.get(b.w.key)];
            if (!first || !last) continue;
            const person: Person = { names: [first.as ?? text.slice(a.w.start, a.w.end), last.as ?? text.slice(b.w.start, b.w.end)], in: [] };
            for (const x of first.places.values()) {
                for (const y of last.places.values()) {
                    if (x.table !== y.table || x.name === y.name) continue;
                    if (deadline.aborted || ++queries > MAX_PEOPLE_QUERIES) return out;
                    try {
                        const rows = await inTime(o.read(personSql(x, [x.name, y.name], [a.w.key, b.w.key], schema.dialect), 2, deadline), deadline);
                        if (rows.length) person.in.push({ table: x.table, columns: [x.name, y.name], several: rows.length > 1 });
                    } catch {
                        // It only helps the model look in the right place; the names are masked either way.
                        return out;
                    }
                }
            }
            if (person.in.length) out.push(person);
        }
        return out;
    }

    async function readColumns(): Promise<void> {
        for (const column of columns) {
            let ask = singles;
            let whole = [...new Set([...singles, ...phrases.map((p) => p.keys.join(' '))])];
            while (whole.length) {
                if (deadline.aborted) {
                    complete = false;
                    return;
                }
                let rows: unknown[][];
                try {
                    rows = await inTime(o.read(lookupSql(column, whole, IN_PARTS.has(column.kind) ? ask : [], schema.dialect), ROWS, deadline), deadline);
                } catch {
                    // Too slow, or a column this user may not read. The caller says the check was partial.
                    complete = false;
                    break;
                }
                const seen = new Set<string>();
                for (const [value] of rows) {
                    if (typeof value !== 'string') continue;
                    take(value, column);
                    const keys = keysOf(value);
                    for (const k of keys) seen.add(k);
                    seen.add(keys.join(' '));
                }
                // A full page may have left some out: "John" alone can fill it. Ask again for what is still missing.
                const left = whole.filter((k) => !seen.has(k));
                if (rows.length < ROWS) break;
                if (left.length === whole.length) {
                    complete = false;
                    break;
                }
                whole = left;
                ask = ask.filter((k) => !seen.has(k));
            }
        }
    }

    function spansFound(): Detection[] {
        const spans: Detection[] = [];
        const used = new Set<number>();
        const add = (from: number, to: number, found: Found) => {
            for (let i = from; i <= to; i++) used.add(i);
            const span: Detection = { start: all[from].start, end: all[to].end, kind: found.kind };
            if (found.as !== null && found.as !== text.slice(span.start, span.end)) span.as = found.as;
            if (found.part) span.part = true;
            span.places = [...found.places.keys()];
            spans.push(span);
        };
        // The longest first: Grace Okoro before Grace.
        for (const p of [...phrases].sort((a, b) => b.to - b.from - (a.to - a.from))) {
            const found = wholes.get(p.keys.join(' '));
            if (!found) continue;
            let free = true;
            for (let i = p.from; i <= p.to; i++) if (used.has(i)) free = false;
            if (free) add(p.from, p.to, found);
        }
        const certain = new Set(all.map((_, i) => i).filter((i) => !used.has(i) && parts.has(all[i].key) && standsAlone(all, i, ordinary)));
        all.forEach((w, i) => {
            const found = parts.get(w.key);
            if (!found || used.has(i)) return;
            // "Will Adeyemi": beside a name, with a capital, an ordinary word is part of it.
            const beside = w.capital && ((w.joined && certain.has(i - 1)) || (all[i + 1]?.joined && certain.has(i + 1)));
            if (certain.has(i) || beside) add(i, i, found);
        });
        return spans.sort((a, b) => a.start - b.start);
    }
}

/** Whether a word that is also part of someone's name means that person here. */
function standsAlone(all: Word[], i: number, ordinary: (key: string) => boolean): boolean {
    const w = all[i];
    if (w.key.length < 2 || BESIDE_A_NAME.has(w.key)) return false;
    // "customers in Chester" is a place, whoever else is called that; "in Chester's order" is a person.
    if (w.joined && all[i - 1]?.key === 'in' && !w.owns) return false;
    if (ordinary(w.key)) return w.capital && (w.owns || !w.startsSentence);
    return true;
}
