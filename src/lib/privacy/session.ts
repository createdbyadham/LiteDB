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
import { tokenize, type SqlToken } from '../sqlTokenizer';
import { columnKind, concealed, type ColumnLevel } from './columns';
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
}

/** `<email_1>`, `<Name_2>`, `< phone_3 >`: models change the case and spacing now and then. */
const STAND_IN = /<\s*([a-z]+)_(\d+)\s*>/gi;

export class MaskSession {
    private byPlain = new Map<string, Entry>();
    private byStandIn = new Map<string, Entry>();
    private counters = new Map<SensitiveKind, number>();

    /** The stand-in for a value, the same one every time it is asked for. */
    standIn(plain: string, kind: SensitiveKind, extra: Pick<Entry, 'raw' | 'numeric'> = {}): string {
        const known = this.byPlain.get(plain);
        if (known) {
            if (extra.raw && !known.raw) known.raw = extra.raw;
            return known.standIn;
        }
        const n = (this.counters.get(kind) ?? 0) + 1;
        this.counters.set(kind, n);
        const entry: Entry = { standIn: `<${kind}_${n}>`, kind, plain, ...extra };
        this.byPlain.set(plain, entry);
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
        for (const e of this.byPlain.values()) {
            if (e.plain.length < 3) continue;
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
            out += text.slice(at, span.start) + this.standIn(text.slice(span.start, span.end), span.kind);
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
        const matches = [...sql.matchAll(STAND_IN)];
        if (!matches.length) return sql;
        const tokens = tokenize(sql, dialect);
        let out = sql;
        for (const m of matches.reverse()) {
            const entry = this.lookup(m[1], m[2]);
            if (!entry) continue;
            const start = m.index ?? 0;
            const end = start + m[0].length;
            const token = tokens.find((t) => t.start <= start && start < t.end);
            let value: string;
            if (token?.kind === 'string' && isQuoted(token.value)) {
                const quote = token.value[0];
                const prev = tokens[tokens.indexOf(token) - 1];
                const backslash = dialect === 'mysql' || (prev?.kind === 'word' && prev.value === 'E' && prev.end === token.start);
                value = entry.raw && entry.raw.quote === quote ? entry.raw.text : escapeIn(entry.plain, quote, backslash);
            } else if (token?.kind === 'string') {
                value = entry.plain; // dollar-quoted: nothing to escape
            } else if (token) {
                value = entry.numeric ? entry.plain : `'${escapeIn(entry.plain, "'", dialect === 'mysql')}'`;
            } else {
                value = entry.plain.replace(/\*\//g, '* /');
            }
            out = out.slice(0, start) + value + out.slice(end);
        }
        return out;
    }

    /** Stand-ins in `text` this session never gave out: the model made them up. */
    unknownIn(text: string): string[] {
        const made = [...text.matchAll(STAND_IN)].filter((m) => !this.lookup(m[1], m[2])).map((m) => m[0]);
        return [...new Set(made)];
    }

    /** What to tell the model when anything was masked. */
    note(): string | null {
        if (!this.size) return null;
        return [
            'Some values in this request were replaced with placeholders such as <email_1> or <name_2>, to keep personal data private.',
            'Each placeholder always stands for the same real value.',
            'Use a placeholder exactly as written wherever its value belongs (inside quotes in SQL), and never guess the real value.',
        ].join(' ');
    }

    private lookup(kind: string, n: string): Entry | undefined {
        return this.byStandIn.get(`<${kind.toLowerCase()}_${n}>`);
    }
}

function isQuoted(raw: string): boolean {
    return raw[0] === "'" || raw[0] === '"';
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
    findNames?: (texts: string[]) => Promise<Detection[][]>;
    patterns?: PatternOptions;
}

/** Patterns, names and values already masked in `text`, resolved together. */
async function detectIn(texts: string[], session: MaskSession, ctx: MaskContext, withNames: boolean[]): Promise<Detection[][]> {
    const askNames = texts.map((t, i) => (withNames[i] && ctx.findNames ? t : null));
    const named = ctx.findNames ? await ctx.findNames(askNames.filter((t): t is string => t !== null)) : [];
    let next = 0;
    return texts.map((text, i) => {
        const names = askNames[i] !== null ? (named[next++] ?? []).map((d) => widenToWords(text, d)) : [];
        return mergeDetections([...findPatterns(text, ctx.patterns), ...names, ...session.knownIn(text)]);
    });
}

/** A question, an error message, a plan: anything that is not SQL. */
export async function maskProse(text: string, session: MaskSession, ctx: MaskContext): Promise<string> {
    if (!text) return text;
    const [spans] = await detectIn([text], session, ctx, [true]);
    return session.replace(text, spans);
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
    const literals: Literal[] = [];
    tokens.forEach((token, index) => {
        if (token.kind === 'number') {
            literals.push({
                token, index, contentStart: token.start, contentEnd: token.end, raw: token.value, plain: token.value, quote: null,
                column: insertColumns.get(index) ?? columnBefore(tokens, index),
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
                column: insertColumns.get(index) ?? columnBefore(tokens, index),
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
        let j = i + 1;
        let name: SqlToken | undefined = tokens[j];
        // schema.table: the table is the last part.
        while (tokens[j + 1]?.value === '.' && tokens[j + 2]) {
            j += 2;
            name = tokens[j];
        }
        if (name && (name.kind === 'word' || name.kind === 'ident')) out.add(identName(name));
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
function insertTargets(tokens: SqlToken[]): Map<number, string> {
    const out = new Map<number, string>();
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
            j++;
            while (j < tokens.length && !(tokens[j].value === ')' && tokens[j].depth === depth)) {
                if (tokens[j].value === ',' && tokens[j].depth === depth + 1) position++;
                else if ((tokens[j].kind === 'string' || tokens[j].kind === 'number') && columns[position]) out.set(j, columns[position]);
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
        if (names.length || findPatterns(v, ctx.patterns).length) flagged.add(v);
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
