// Stand-ins for personal data, and the way back.
//
// The model never needs real values to write SQL: the database does the
// looking. It needs a value only to refer to it, and for that a stand-in that
// never changes works as well: `<email_1>` is the same address every time it
// appears in one request, so the model can still tell that two values match.
// What comes back has the real values put in again here, on this machine:
// inside string literals, quoted the way the dialect needs.
//
// Pure, with the name model passed in: the self-test runs the same code with
// a stand-in for it.

import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { textLiteral } from '../sqlDialect';
import { tokenize, type SqlToken } from '../sqlTokenizer';
import { columnKind, concealed, type ColumnLevel } from './columns';
import { withoutEveryday, type LookupResult, type Person } from './lookup';
import {
    findPatterns,
    mayHoldNames,
    mergeDetections,
    widenToWords,
    type Detection,
    type PatternOptions,
    type SensitiveKind,
} from './detect';

interface Entry {
    standIn: string;
    kind: SensitiveKind;
    /** The value as it reads. */
    plain: string;
    /** As it was written inside a string literal, escapes and all, with its quote. */
    raw?: { quote: string; text: string };
    /** Written as a bare number, and put back as one. */
    numeric?: boolean;
    /** Only some words of the value in the database: a first name. */
    part?: boolean;
    /** The columns a question's value was found in, as table.column. */
    places?: string[];
}

/** `<email_1>`, `<Name_2>`, `< phone_3 >`: models change the case and spacing now and then. */
const STAND_IN = /<\s*([a-z]+)_(\d+)\s*>/gi;

/**
 * A statement that has `[hidden]` for a value: a model that was shown a row
 * and writes all of it back would put the word where the value was.
 */
export function usesHidden(sql: string, dialect: SqlDialect): boolean {
    return sql.includes(HIDDEN) && tokenize(sql, dialect).some((t) => t.kind === 'string' && t.value.includes(HIDDEN));
}

export class MaskSession {
    private byPlain = new Map<string, Entry>();
    /** Values of three characters and more by their first word, to find them in a text without trying each. */
    private byFirstWord = new Map<string, Entry[]>();
    private byStandIn = new Map<string, Entry>();
    private counters = new Map<SensitiveKind, number>();
    /** False when the last question could not be compared with every private column in time. */
    valuesChecked = true;

    /** People asked about, and the tables where one row has both their names. */
    private people = new Map<string, { names: [string, string]; in: Person['in'] }>();

    /** Remembers where a person is, by stand-in: the model is told, so it looks in the right table. */
    notePerson(p: Person): void {
        const names: [string, string] = [this.standIn(p.names[0], 'name'), this.standIn(p.names[1], 'name')];
        this.people.set(names.join(' '), { names, in: p.in });
    }

    /** The stand-in for a value, the same one every time it is asked for. */
    standIn(plain: string, kind: SensitiveKind, extra: Pick<Entry, 'raw' | 'numeric' | 'part' | 'places'> = {}): string {
        const known = this.byPlain.get(plain);
        if (known) {
            if (extra.raw && !known.raw) known.raw = extra.raw;
            if (extra.part) known.part = true;
            if (extra.places) known.places = extra.places;
            return known.standIn;
        }
        const n = (this.counters.get(kind) ?? 0) + 1;
        this.counters.set(kind, n);
        const entry: Entry = { standIn: `<${kind}_${n}>`, kind, plain, ...extra };
        this.byPlain.set(plain, entry);
        const word = plain.length >= 3 ? (/[\p{L}\p{N}]+/u.exec(plain)?.[0] ?? '') : null;
        if (word !== null) {
            const same = this.byFirstWord.get(word);
            if (same) same.push(entry);
            else this.byFirstWord.set(word, [entry]);
        }
        this.byStandIn.set(entry.standIn, entry);
        return entry.standIn;
    }

    /** How many distinct values were masked. */
    get size(): number {
        return this.byPlain.size;
    }

    /** Distinct values masked, by kind: { email: 2, name: 1 }. */
    counts(): Partial<Record<SensitiveKind, number>> {
        const out: Partial<Record<SensitiveKind, number>> = {};
        for (const e of this.byPlain.values()) out[e.kind] = (out[e.kind] ?? 0) + 1;
        return out;
    }

    /** Values already masked that appear in `text`, as spans. Short ones are left: "3" is not a value worth chasing. */
    knownIn(text: string): Detection[] {
        const spans: Detection[] = [];
        if (!this.byFirstWord.size) return spans;
        // A value has to start at the start of a word, so the words of the text say which can be in it: an agent's
        // session holds every value it has been shown, tens of thousands of them.
        const words = new Set(text.match(/[\p{L}\p{N}]+/gu));
        const candidates = [...(this.byFirstWord.get('') ?? []), ...[...words].flatMap((w) => this.byFirstWord.get(w) ?? [])];
        for (const e of candidates) {
            let at = text.indexOf(e.plain);
            while (at !== -1) {
                const before = text[at - 1];
                const after = text[at + e.plain.length];
                const bounded = !(before && /[\p{L}\p{N}]/u.test(before)) && !(after && /[\p{L}\p{N}]/u.test(after));
                if (bounded) spans.push({ start: at, end: at + e.plain.length, kind: e.kind });
                at = text.indexOf(e.plain, at + 1);
            }
        }
        return spans;
    }

    /** Replace spans of `text` with stand-ins. */
    replace(text: string, spans: Detection[]): string {
        let out = '';
        let at = 0;
        for (const span of mergeDetections(spans)) {
            out += text.slice(at, span.start) + this.standIn(span.as ?? text.slice(span.start, span.end), span.kind, { ...(span.part ? { part: true } : {}), ...(span.places ? { places: span.places } : {}) });
            at = span.end;
        }
        return out + text.slice(at);
    }

    /** Real values in place of stand-ins, for text shown on this machine. */
    unmaskText(text: string): string {
        return text.replace(STAND_IN, (match, kind: string, n: string) => this.lookup(kind, n)?.plain ?? match);
    }

    /**
     * Real values in place of stand-ins in SQL a model wrote. Inside a string
     * literal the value is escaped for that literal; a stand-in the model left
     * unquoted becomes a quoted literal (or the number it was); one in a
     * comment is put back as text.
     */
    unmaskSql(sql: string, dialect: SqlDialect): string {
        if (dialect === 'oracle') sql = withoutOwnQuotes(sql);
        const matches = [...sql.matchAll(STAND_IN)];
        if (!matches.length) return sql;
        const tokens = tokenize(sql, dialect);
        let out = sql;
        /** A SQL Server string that now holds letters its plain strings lose, still to get its N. */
        let widen: number | null = null;
        const widened = () => {
            if (widen !== null) out = `${out.slice(0, widen)}N${out.slice(widen)}`;
            widen = null;
        };
        for (const m of matches.reverse()) {
            const entry = this.lookup(m[1], m[2]);
            if (!entry) continue;
            const start = m.index ?? 0;
            const end = start + m[0].length;
            const token = tokens.find((t) => t.start <= start && start < t.end);
            if (widen !== null && token?.start !== widen) widened();
            let value: string;
            if (token?.kind === 'string' && isQuoted(token.value)) {
                const quote = token.value[0];
                const prev = tokens[tokens.indexOf(token) - 1];
                const backslash = dialect === 'mysql' || (prev?.kind === 'word' && prev.value === 'E' && prev.end === token.start);
                value = entry.raw && entry.raw.quote === quote ? entry.raw.text : escapeIn(entry.plain, quote, backslash);
            } else if (token?.kind === 'string') {
                value = entry.plain; // dollar-quoted: nothing to escape
            } else if (token) {
                value = entry.numeric ? entry.plain : dialect === 'mssql' || dialect === 'oracle' ? textLiteral(entry.plain, dialect) : `'${escapeIn(entry.plain, "'", dialect === 'mysql')}'`;
            } else {
                value = entry.plain.replace(/\*\//g, '* /').replace(/[\r\n]+/g, ' '); // a comment, and it stays one
            }
            out = out.slice(0, start) + value + out.slice(end);
            // eslint-disable-next-line no-control-regex -- anything past ASCII.
            if (dialect === 'mssql' && token?.kind === 'string' && token.value[0] === "'" && /[^\x00-\x7f]/.test(value) && !/N$/i.test(sql.slice(0, token.start))) widen = token.start;
        }
        widened();
        return out;
    }

    /** Stand-ins in `text` this session never gave out: the model made them up. */
    unknownIn(text: string): string[] {
        const made = [...text.matchAll(STAND_IN)].filter((m) => !this.lookup(m[1], m[2])).map((m) => m[0]);
        return [...new Set(made)];
    }

    /**
     * What a model could see in "Grace" and cannot in <name_1>: that it is a
     * first name, so = finds nobody. Null when every stand-in is a whole value.
     */
    partsNote(): string | null {
        const parts = [...this.byPlain.values()].filter((e) => e.part).map((e) => e.standIn);
        if (!parts.length) return null;
        return `${parts.join(', ')} ${parts.length === 1 ? 'is' : 'are'} only part of a longer value in the database, such as a first name: match with LIKE '%${parts[parts.length - 1]}%', not =.`;
    }

    /**
     * Where the names in the question are: without it a model looks for a
     * doctor among the patients, finds nobody, and says so.
     */
    namesNote(): string | null {
        const people = [...this.people.values()].slice(-6);
        const whole = people.map((p) => {
            const where = p.in.slice(0, 4).map((r) => `${r.several ? 'several people' : 'one person'} in ${r.table} (${r.columns[0]} = '${p.names[0]}' AND ${r.columns[1]} = '${p.names[1]}')`);
            const apart = p.in.some((r) => r.several) ? ' Answer for each of them, told apart.' : '';
            return `${p.names.join(' ')} is ${where.join(' and ')}.${apart}`;
        });
        const told = new Set(people.flatMap((p) => p.names));
        const found = [...this.byPlain.values()].filter((e) => e.places?.length && !told.has(e.standIn)).slice(-8);
        const where = found.map((e) => `${e.standIn} is in ${e.places!.slice(0, 6).join(', ')}`);
        return [...whole, where.length ? `${where.join('; ')}.` : null, this.partsNote()].filter(Boolean).join(' ') || null;
    }

    /** What to tell the model when anything was masked. */
    note(): string | null {
        if (!this.size) return null;
        return [
            'Some values in this request were replaced with placeholders such as <email_1> or <name_2>, to keep personal data private.',
            'Each placeholder always stands for the same real value.',
            'Use a placeholder exactly as written wherever its value belongs (inside quotes in SQL), and never guess the real value.',
            this.namesNote(),
        ].filter(Boolean).join(' ');
    }

    private lookup(kind: string, n: string): Entry | undefined {
        return this.byStandIn.get(`<${kind.toLowerCase()}_${n}>`);
    }
}

function isQuoted(raw: string): boolean {
    return raw[0] === "'" || raw[0] === '"';
}

/** The text inside Oracle's `q'[ ... ]'`, a string between quotes of its own choosing, and where it starts. */
function ownQuotes(token: SqlToken): { from: number; text: string } | null {
    const from = /^n?q'./i.exec(token.value)?.[0].length;
    return from ? { from, text: token.value.slice(from, token.unterminated ? undefined : -2) } : null;
}

/**
 * Such strings as ordinary ones, where they hold a stand-in: the value it
 * stands for could have the closing quotes in it, and end the string early.
 */
function withoutOwnQuotes(sql: string): string {
    let out = sql;
    for (const token of tokenize(sql, 'oracle').reverse()) {
        const own = token.kind === 'string' && token.value.search(STAND_IN) >= 0 ? ownQuotes(token) : null;
        if (own) out = `${out.slice(0, token.start)}${/^n/i.test(token.value) ? 'N' : ''}'${own.text.replace(/'/g, "''")}'${out.slice(token.end)}`;
    }
    return out;
}

function escapeIn(value: string, quote: string, backslash: boolean): string {
    let out = backslash ? value.replace(/\\/g, '\\\\') : value;
    out = out.split(quote).join(quote + quote);
    return out;
}

// ---- What to mask ----

export interface MaskContext {
    dialect: SqlDialect;
    /** Rules and the user's choice for a column, given the tables the statement names. */
    levelOf: (column: string, tables: string[]) => ColumnLevel;
    /** The name model: spans per text, in order. Left out, names in free text are not looked for. */
    findNames?: (texts: string[], options?: { question?: boolean }) => Promise<Detection[][]>;
    /** Private values of the open database named in a question (lookup.ts). Left out, they are not looked for. */
    lookUp?: (text: string) => Promise<LookupResult>;
    /** The words table and column names are made of, lower case: none of them is a name in a question. */
    schemaWords?: ReadonlySet<string>;
    /** Null: values are not looked at, only the columns the user chose are masked. */
    patterns?: PatternOptions | null;
}

const patternsIn = (text: string, ctx: MaskContext): Detection[] => (ctx.patterns === null ? [] : findPatterns(text, ctx.patterns));

/** Patterns, names and values already masked in `text`, resolved together. */
async function detectIn(texts: string[], session: MaskSession, ctx: MaskContext, withNames: boolean[]): Promise<Detection[][]> {
    const askNames = texts.map((t, i) => (withNames[i] && ctx.findNames ? t : null));
    const named = ctx.findNames ? await ctx.findNames(askNames.filter((t): t is string => t !== null)) : [];
    let next = 0;
    return texts.map((text, i) => {
        const names = askNames[i] !== null ? (named[next++] ?? []).map((d) => widenToWords(text, d)) : [];
        return mergeDetections([...patternsIn(text, ctx), ...names, ...session.knownIn(text)]);
    });
}

/** A question, an error message, a plan: anything that is not SQL. */
export async function maskProse(text: string, session: MaskSession, ctx: MaskContext): Promise<string> {
    if (!text) return text;
    const [spans] = await detectIn([text], session, ctx, [true]);
    return session.replace(text, spans);
}

/** Where an error quotes the value it could not read: `SELECT notes::int` fails with the note in it. */
const QUOTED_VALUE = [
    /(invalid input (?:syntax|value) for [^:\n]*: )"([\s\S]*?)"(?=\n|$)/g,
    /(value out of range: )"([^"]*)"/g,
    /(value )"([^"]*)"(?= is out of range)/g,
    /(Token )"([^"]*)"(?= is invalid)/g,
    /(ncorrect [\w ]*value: )'([\s\S]*?)'(?= for |$)/g,
];

/**
 * A database's error about `statement`. What it says around a value is prose,
 * but Postgres also quotes rows: `Key (email)=(sara@acme.com) already exists`,
 * and all of one after `Failing row contains`. A quoted value the statement
 * does not have came out of a table, and nothing says which column.
 */
export async function maskError(text: string, session: MaskSession, ctx: MaskContext, statement = ''): Promise<string> {
    const tables = statementTables(tokenize(statement, ctx.dialect));
    let known = text
        .replace(/Failing row contains \([\s\S]*\)/, `Failing row contains ${HIDDEN}`)
        .replace(/(Duplicate entry )'([\s\S]*)'( for key )/, (_, before: string, value: string, after: string) => `${before}'${session.standIn(value, 'value')}'${after}`)
        .replace(/Key \(([^()]*)\)=\(([\s\S]*?)\)(?= (?:already|is not|is still|conflicts))/g, (whole, names: string, value: string) => {
            const columns = names.split(', ').map((n) => n.replace(/^"|"$/g, ''));
            const levels = columns.map((c) => ctx.levelOf(c, tables));
            if (!levels.some(concealed)) return whole;
            if (columns.length > 1 || levels[0] === 'hide') return `Key (${names})=(${HIDDEN})`;
            return `Key (${names})=(${session.standIn(value, columnKind(columns[0], tables[0]) ?? 'value')})`;
        });
    for (const quoted of QUOTED_VALUE) {
        known = known.replace(quoted, (whole, before: string, value: string) => (statement.includes(value) ? whole : `${before}${HIDDEN}`));
    }
    return maskProse(known, session, ctx);
}

/**
 * What the user asked, in their own words. Names come up here more than
 * anywhere, and nothing about a question says which word is one, so it is
 * also compared with the private values in the database. Where both find the
 * same person the database decides: it knows where the name ends, how it is
 * spelled, and whether it is one value or a first and a last name.
 */
export async function maskQuestion(text: string, session: MaskSession, ctx: MaskContext): Promise<string> {
    if (!text) return text;
    const looked = ctx.lookUp ? await ctx.lookUp(text) : { spans: [], people: [], complete: true };
    session.valuesChecked = looked.complete;
    const [named] = ctx.findNames ? await ctx.findNames([text], { question: true }) : [[]];
    const left = outside(text, named.map((d) => withoutPossessive(text, widenToWords(text, d))), looked.spans);
    const guessed = withoutEveryday(text, left, { looked: !!ctx.lookUp && looked.complete, schemaWords: ctx.schemaWords });
    const known = outside(text, session.knownIn(text), looked.spans);
    const masked = session.replace(text, mergeDetections([...patternsIn(text, ctx), ...looked.spans, ...guessed, ...known]));
    for (const person of looked.people) session.notePerson(person);
    return masked;
}

/** "Grace's plan" names Grace: the 's belongs to the sentence. */
function withoutPossessive(text: string, span: Detection): Detection {
    return /[^\s]['\u2019]s$/i.test(text.slice(span.start, span.end)) ? { ...span, end: span.end - 2 } : span;
}

/** The pieces of `spans` that `taken` does not cover, when they still hold a word. */
function outside(text: string, spans: Detection[], taken: Detection[]): Detection[] {
    let left = spans;
    for (const t of taken) {
        left = left.flatMap((s) => {
            if (t.end <= s.start || t.start >= s.end) return [s];
            return [{ ...s, end: t.start }, { ...s, start: t.end }].filter((p) => p.end > p.start);
        });
    }
    return left
        .map((s) => {
            const piece = text.slice(s.start, s.end);
            const start = s.start + (piece.length - piece.trimStart().length);
            return { ...s, start, end: Math.max(start, s.end - (piece.length - piece.trimEnd().length)) };
        })
        .filter((s) => /[\p{L}\p{N}]/u.test(text.slice(s.start, s.end)) && !/^['\u2019]s$/i.test(text.slice(s.start, s.end)));
}

interface Literal {
    token: SqlToken;
    index: number;
    /** Where the value sits inside the token, and the value itself. */
    contentStart: number;
    contentEnd: number;
    raw: string;
    plain: string;
    quote: string | null;
    column: string | null;
}

/** SQL: string literals and numbers, by the column they meet, then by what they look like; comments as prose. */
export async function maskSql(sql: string, session: MaskSession, ctx: MaskContext): Promise<string> {
    if (!sql.trim()) return sql;
    const tokens = tokenize(sql, ctx.dialect);
    const tables = statementTables(tokens);
    const insertColumns = insertTargets(tokens);
    const columnOf = (index: number): string | null => {
        const target = insertColumns.get(index);
        if (!target) return columnBefore(tokens, index);
        // Inside a subquery a value belongs to what it is compared with: `(SELECT email FROM t WHERE id = 1)`.
        return target.inSubquery ? columnBefore(tokens, index) ?? target.column : target.column;
    };
    const literals: Literal[] = [];
    tokens.forEach((token, index) => {
        if (token.kind === 'number') {
            literals.push({
                token, index, contentStart: token.start, contentEnd: token.end, raw: token.value, plain: token.value, quote: null,
                column: columnOf(index),
            });
            return;
        }
        if (token.kind !== 'string') return;
        const prev = tokens[index - 1];
        if (prev?.kind === 'word' && (prev.value === 'X' || prev.value === 'B') && prev.end === token.start) return;
        const raw = token.value;
        if (isQuoted(raw)) {
            const closed = !token.unterminated;
            const inner = raw.slice(1, closed ? -1 : undefined);
            const quote = raw[0];
            const backslash = ctx.dialect === 'mysql' || (prev?.kind === 'word' && prev.value === 'E' && prev.end === token.start);
            let plain = inner.split(quote + quote).join(quote);
            if (backslash) plain = plain.replace(/\\(.)/g, '$1');
            literals.push({
                token, index, contentStart: token.start + 1, contentEnd: token.start + 1 + inner.length, raw: inner, plain, quote,
                column: columnOf(index),
            });
        } else if (raw[0] === '$') {
            const tag = /^\$[^$]*\$/.exec(raw)?.[0];
            if (!tag) return;
            const closes = !token.unterminated && raw.length >= tag.length * 2;
            const inner = raw.slice(tag.length, closes ? raw.length - tag.length : undefined);
            literals.push({
                token, index, contentStart: token.start + tag.length, contentEnd: token.start + tag.length + inner.length,
                raw: inner, plain: inner, quote: null, column: null,
            });
        }
        const own = ctx.dialect === 'oracle' ? ownQuotes(token) : null;
        if (own) {
            literals.push({
                token, index, contentStart: token.start + own.from, contentEnd: token.start + own.from + own.text.length,
                raw: own.text, plain: own.text, quote: null, column: columnOf(index),
            });
        }
        // Anything else is a SQLite parameter (:name), which stands for a value it does not show.
    });

    const replacements: [number, number, string][] = [];
    const toDetect: { at: number; text: string; names: boolean; apply: (spans: Detection[]) => void }[] = [];

    for (const lit of literals) {
        const level = lit.column ? ctx.levelOf(lit.column, tables) : 'auto';
        if (level === 'show') continue;
        // A literal compared with a hidden column still has to work in the query: it leaves as a stand-in.
        if (concealed(level)) {
            if (!lit.plain) continue;
            const kind = (lit.column && (columnKind(lit.column, tables.find((t) => columnKind(lit.column!, t)) ?? tables[0]))) || 'value';
            const standIn = session.standIn(lit.plain, kind, lit.quote ? { raw: { quote: lit.quote, text: lit.raw } } : { numeric: true });
            replacements.push([lit.contentStart, lit.contentEnd, standIn]);
            continue;
        }
        const isNumber = lit.token.kind === 'number';
        toDetect.push({
            at: lit.contentStart,
            text: lit.plain,
            names: !isNumber && mayHoldNames(lit.plain),
            apply: (spans) => {
                if (!spans.length) return;
                const whole = spans.length === 1 && spans[0].start === 0 && spans[0].end === lit.plain.length;
                if (isNumber || whole || lit.raw !== lit.plain) {
                    // An escaped literal is masked whole: its offsets differ from the value's.
                    const standIn = session.standIn(lit.plain, spans[0].kind, lit.quote ? { raw: { quote: lit.quote, text: lit.raw } } : { numeric: true });
                    replacements.push([lit.contentStart, lit.contentEnd, standIn]);
                } else {
                    replacements.push([lit.contentStart, lit.contentEnd, session.replace(lit.plain, spans)]);
                }
            },
        });
    }

    // Comments: whatever lies between tokens that is not space.
    let at = 0;
    for (const token of [...tokens, { start: sql.length, end: sql.length } as SqlToken]) {
        const gap = sql.slice(at, token.start);
        if (gap.trim()) {
            const gapStart = at;
            toDetect.push({
                at: gapStart,
                text: gap,
                names: true,
                apply: (spans) => {
                    if (spans.length) replacements.push([gapStart, gapStart + gap.length, session.replace(gap, spans)]);
                },
            });
        }
        at = token.end;
    }

    // In reading order, so stand-ins are numbered the way the statement reads.
    toDetect.sort((a, b) => a.at - b.at);
    const found = await detectIn(toDetect.map((d) => d.text), session, ctx, toDetect.map((d) => d.names));
    toDetect.forEach((d, i) => d.apply(found[i]));

    let out = sql;
    for (const [start, end, text] of replacements.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + text + out.slice(end);
    return out;
}

/** Tables a statement names after FROM, JOIN, UPDATE or INTO, for `name` in a table of people and for the user's choices. */
function statementTables(tokens: SqlToken[]): string[] {
    const out = new Set<string>();
    tokens.forEach((t, i) => {
        if (t.kind !== 'word' || !/^(FROM|JOIN|UPDATE|INTO|TABLE)$/.test(t.value)) return;
        const isName = (k: number) => tokens[k]?.kind === 'word' || tokens[k]?.kind === 'ident';
        let j = i + 1;
        while (isName(j)) {
            const path = [identName(tokens[j])];
            while (tokens[j + 1]?.value === '.' && isName(j + 2)) {
                j += 2;
                path.push(identName(tokens[j]));
            }
            // schema.table, and not the database some servers allow before them.
            out.add(path.slice(-2).join('.'));
            // The next one of FROM orders o, customers AS c.
            j++;
            if (tokens[j]?.kind === 'word' && tokens[j].value === 'AS') j++;
            if (isName(j)) j++;
            if (t.value !== 'FROM' || tokens[j]?.value !== ',') return;
            j++;
        }
    });
    return [...out];
}

function identName(token: SqlToken): string {
    return token.kind === 'word' ? token.value.toLowerCase() : token.value;
}

/** The column a literal is compared with: `col = 'x'`, `t.col LIKE 'x'`, `lower(col) = 'x'`, `col IN ('a', 'b')`, `col::text = 'x'`. */
function columnBefore(tokens: SqlToken[], i: number): string | null {
    let j = i - 1;
    if (tokens[j]?.value === ',' || tokens[j]?.value === '(') {
        let k = j;
        while (k >= 0 && (tokens[k].value === ',' || tokens[k].kind === 'string' || tokens[k].kind === 'number')) k--;
        if (tokens[k]?.value !== '(' || tokens[k - 1]?.value !== 'IN') return null;
        j = k - 2;
        if (tokens[j]?.value === 'NOT') j--;
        return columnAt(tokens, j);
    }
    let sawOperator = false;
    while (
        j >= 0 &&
        ((tokens[j].kind === 'punct' && /^[=<>!]$/.test(tokens[j].value)) ||
            (tokens[j].kind === 'word' && /^(LIKE|ILIKE|NOT|IS|GLOB|REGEXP|SIMILAR|TO|DISTINCT|FROM)$/.test(tokens[j].value)))
    ) {
        sawOperator = true;
        j--;
    }
    return sawOperator ? columnAt(tokens, j) : null;
}

function columnAt(tokens: SqlToken[], j: number): string | null {
    let t = tokens[j];
    if (!t) return null;
    // col::text
    if (t.kind === 'word' && tokens[j - 1]?.value === ':' && tokens[j - 2]?.value === ':') {
        j -= 3;
        t = tokens[j];
        if (!t) return null;
    }
    // lower(col): the last name inside the parentheses.
    if (t.value === ')') {
        for (let k = j - 1; k >= 0 && tokens[k].depth > t.depth; k--) {
            if (tokens[k].kind === 'ident' || (tokens[k].kind === 'word' && tokens[k + 1]?.value !== '(')) return identName(tokens[k]);
        }
        return null;
    }
    return t.kind === 'word' || t.kind === 'ident' ? identName(t) : null;
}

/** For INSERT INTO t (a, b) VALUES (...), (...): the column each value token goes into, by token index. */
function insertTargets(tokens: SqlToken[]): Map<number, { column: string; inSubquery: boolean }> {
    const out = new Map<number, { column: string; inSubquery: boolean }>();
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].value !== 'INSERT') continue;
        let j = i + 1;
        while (j < tokens.length && tokens[j].value !== '(' && tokens[j].value !== 'VALUES' && tokens[j].value !== ';') j++;
        if (tokens[j]?.value !== '(') continue;
        const depth = tokens[j].depth;
        const columns: string[] = [];
        j++;
        while (j < tokens.length && !(tokens[j].value === ')' && tokens[j].depth === depth)) {
            if (tokens[j].depth === depth + 1 && (tokens[j].kind === 'word' || tokens[j].kind === 'ident')) columns.push(identName(tokens[j]));
            j++;
        }
        if (tokens[j + 1]?.value !== 'VALUES') continue;
        j += 2;
        while (j < tokens.length && tokens[j].value === '(' && tokens[j].depth === depth) {
            let position = 0;
            let subquery: number | null = null;
            j++;
            while (j < tokens.length && !(tokens[j].value === ')' && tokens[j].depth === depth)) {
                if (subquery !== null && tokens[j].depth < subquery) subquery = null;
                if (subquery === null && tokens[j].kind === 'word' && tokens[j].value === 'SELECT') subquery = tokens[j].depth;
                if (tokens[j].value === ',' && tokens[j].depth === depth + 1) position++;
                else if ((tokens[j].kind === 'string' || tokens[j].kind === 'number') && columns[position]) {
                    out.set(j, { column: columns[position], inSubquery: subquery !== null });
                }
                j++;
            }
            j++;
            if (tokens[j]?.value === ',') j++;
        }
        i = j;
    }
    return out;
}

// ---- Query results ----

/** A cell as it goes to the model. */
export type SentCell = string | number | boolean | null;

/** What a hidden column's value becomes. Never a stand-in: one for a password hash tells the model nothing. */
export const HIDDEN = '[hidden]';

/** Longest text sent per cell. Past it the model gets the start and an ellipsis. */
const CELL_CHARS = 240;

function clip(text: string): string {
    if (text.length <= CELL_CHARS) return text;
    let cut = text.slice(0, CELL_CHARS);
    // Never half a stand-in.
    const open = cut.lastIndexOf('<');
    if (open > cut.lastIndexOf('>')) cut = cut.slice(0, open);
    return `${cut}…`;
}

function asText(value: unknown): string {
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

/**
 * Rows from a query, as the model may see them, each column by its level
 * (resultColumns.ts): a hidden column's values never leave, a masked one's
 * leave as stand-ins, and every other text value is checked for what it
 * looks like. A number in a checked column leaves as it is: a count, a price
 * or an id is the point of asking. `text` turns a value that is not text, a
 * number or a boolean (a blob, a JSON object) into text.
 */
export async function maskRows(
    rows: unknown[][],
    columns: { level: ColumnLevel; kind: SensitiveKind | null }[],
    session: MaskSession,
    ctx: MaskContext,
    text: (value: unknown) => string = asText,
): Promise<SentCell[][]> {
    // Values are looked at first, then given stand-ins in reading order, so <name_1> is the first name in the rows.
    const cells: (() => SentCell)[][] = [];
    const checked: string[] = [];
    let found: Detection[][] = [];
    // This result's masked values, so one that turns up in a checked text (a username in a note) is masked there too.
    const masked = new MaskSession();
    rows.forEach((row, r) => {
        cells[r] = columns.map((col, c): (() => SentCell) => {
            const v = row[c];
            if (v === null || v === undefined) return () => null;
            if (col.level === 'hide') return () => HIDDEN;
            if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
                if (col.level === 'mask') {
                    masked.standIn(String(v), col.kind ?? 'value');
                    return () => session.standIn(String(v), col.kind ?? 'value', { numeric: true });
                }
                return () => (typeof v === 'bigint' ? String(v) : v);
            }
            const s = typeof v === 'string' ? v : text(v);
            if (col.level === 'mask') {
                if (s !== '') masked.standIn(s, col.kind ?? 'value');
                return () => (s === '' ? '' : session.standIn(s, col.kind ?? 'value'));
            }
            if (col.level === 'show') return () => clip(s);
            const i = checked.push(s.length > 2 * CELL_CHARS ? s.slice(0, 2 * CELL_CHARS) : s) - 1;
            return () => clip(session.replace(checked[i], found[i]));
        });
    });
    if (checked.length) {
        found = await detectIn(checked, session, ctx, checked.map(mayHoldNames));
        if (masked.size) found = found.map((spans, i) => mergeDetections([...spans, ...masked.knownIn(checked[i])]));
    }
    return cells.map((row) => row.map((cell) => cell()));
}

// ---- Requests ----

/** Add the stand-in note to a request's system message, when anything was masked. */
export function withMaskNote<M extends { role: string; content: string }>(messages: M[], session: MaskSession): M[] {
    const note = session.note();
    if (!note) return messages;
    if (messages[0]?.role === 'system') return [{ ...messages[0], content: `${messages[0].content}\n\n${note}` }, ...messages.slice(1)];
    return [{ role: 'system', content: note } as M, ...messages];
}

/**
 * The schema with sample values only where none of them looks personal:
 * a column the rules or the user mask loses its samples, and so does one where
 * any sample is an email, a card number or a name. Twelve staff names in an
 * `assigned_to` column are low cardinality, and must still not be sent.
 */
export async function maskSchemaSamples(schema: DatabaseSchema, ctx: MaskContext): Promise<DatabaseSchema> {
    const columns = schema.tables.flatMap((t) => t.columns.filter((c) => c.sampleValues?.length).map((c) => ({ t, c })));
    if (!columns.length) return schema;
    const values = columns.flatMap(({ c }) => c.sampleValues ?? []);
    const named = ctx.findNames ? await ctx.findNames(values.filter(mayHoldNames)) : [];
    const flagged = new Set<string>();
    let next = 0;
    for (const v of values) {
        const names = mayHoldNames(v) ? (named[next++] ?? []) : [];
        if (names.length || patternsIn(v, ctx).length) flagged.add(v);
    }
    const drop = new Set(
        columns
            .filter(({ t, c }) => concealed(ctx.levelOf(c.name, [t.name])) || (c.sampleValues ?? []).some((v) => flagged.has(v)))
            .map(({ c }) => c),
    );
    if (!drop.size) return schema;
    return {
        ...schema,
        tables: schema.tables.map((t) => ({
            ...t,
            columns: t.columns.map((c) => (drop.has(c) ? { ...c, sampleValues: undefined } : c)),
        })),
    };
}
