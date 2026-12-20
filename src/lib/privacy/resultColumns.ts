// Where each column of a query's result comes from, so its values can be
// masked by the column that holds them: `SELECT email AS contact` still
// returns email addresses, and `first_name || ' ' || last_name` names.
//
// A small reader of SELECT lists and FROM, not a parser of SQL. It follows a
// column through aliases, `*` and `t.*`, CTEs, subqueries in FROM and in the
// list, every branch of a UNION, and the RETURNING of a write. A total
// (COUNT, SUM, AVG, a rank) comes from no column: totals over many rows are
// what the chat is for. Where it cannot tell which column a value is from, it
// takes the strictest of those it may be from, and every value is checked for
// what it looks like anyway (maskRows in session.ts).
//
// It is not a lock. Someone set on reading a hidden column can ask about it a
// bit at a time (WHERE notes LIKE 'a%'), and no reading of the result shows it.
//
// Pure: shared with the self-test.

import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { tokenize, type SqlToken } from '../sqlTokenizer';
import { columnKind, concealed, stricter, type ColumnLevel } from './columns';
import type { SensitiveKind } from './detect';
import { tablesNamed } from './tables';

/** What masking does with one column of a result, and the kind of value it holds when it says. */
export interface ResultColumn {
    level: ColumnLevel;
    kind: SensitiveKind | null;
}

/** One entry of a SELECT list: a value, or a star and what it stands for. */
type Item = { name: string | null; column: ResultColumn } | { star: Source[] };

/** What a SELECT reads from. */
type Source =
    | { type: 'table'; table: string }
    | { type: 'query'; output: Output }
    /** A function in FROM, such as unnest(tags): any column of it may hold what its arguments do. */
    | { type: 'function'; column: ResultColumn };

/** What a query returns: the list of each branch of its UNION, and the names `x(a, b)` gave the columns. */
interface Output {
    branches: Item[][];
    names: string[] | null;
}

/** Sources by the name or alias the statement uses for each. */
type Scope = Map<string, Source>;

interface Env {
    ctes: Map<string, Output>;
    /** The scopes around a subquery, nearest first: it may name their columns. */
    outer: Scope[];
}

type LevelOf = (column: string, tables: string[]) => ColumnLevel;

const LIST_END = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FETCH', 'INTO', 'FOR', 'RETURNING']);
const FROM_END = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FETCH', 'FOR', 'RETURNING', 'SET']);
const SET_OPERATION = new Set(['UNION', 'INTERSECT', 'EXCEPT']);
const QUERY_START = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE']);
/** Functions whose result is a count, a sum or a position, never a row's value. */
const TOTALS = new Set([
    'COUNT', 'SUM', 'AVG', 'TOTAL', 'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'PERCENT_RANK', 'CUME_DIST',
    'LENGTH', 'CHAR_LENGTH', 'CHARACTER_LENGTH', 'OCTET_LENGTH', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP',
    'VARIANCE', 'VAR_POP', 'VAR_SAMP',
]);
/** Functions that say where something is in a value, which tells as much as comparing it does. */
const POSITIONS = new Set(['INSTR', 'STRPOS', 'LOCATE', 'POSITION', 'CHARINDEX']);
/** Words in an expression that are not columns. */
const KEYWORDS = new Set([
    'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'ILIKE', 'GLOB', 'REGEXP',
    'BETWEEN', 'AS', 'DISTINCT', 'TRUE', 'FALSE', 'CAST', 'OVER', 'PARTITION', 'BY', 'ORDER', 'ASC', 'DESC', 'FILTER',
    'WHERE', 'INTERVAL', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'CURRENT_TIME', 'LOCALTIME', 'LOCALTIMESTAMP', 'COLLATE',
    'ESCAPE', 'EXISTS', 'SELECT', 'FROM', 'ALL', 'ANY', 'SOME', 'NULLS', 'FIRST', 'LAST', 'ROWS', 'RANGE', 'GROUPS',
    'UNBOUNDED', 'PRECEDING', 'FOLLOWING', 'CURRENT', 'ROW', 'AT', 'TIME', 'ZONE', 'DATE', 'TIMESTAMP', 'SIMILAR', 'TO',
    'SEPARATOR', 'USING', 'WITHIN', 'GROUP',
]);
const JOIN_WORDS = new Set(['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'LATERAL', 'STRAIGHT_JOIN']);

const NOTHING: ResultColumn = { level: 'auto', kind: null };

const nameOf = (t: SqlToken) => (t.kind === 'word' ? t.value.toLowerCase() : t.value);
const isName = (t: SqlToken | undefined): boolean => !!t && (t.kind === 'ident' || (t.kind === 'word' && !KEYWORDS.has(t.value)));
const isWord = (t: SqlToken | undefined, ...words: string[]): boolean => t?.kind === 'word' && words.includes(t.value);
const sameName = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

function strictest(a: ResultColumn, b: ResultColumn): ResultColumn {
    if (a.level === b.level) return { level: a.level, kind: a.kind ?? b.kind };
    return stricter(a.level, b.level) === a.level ? a : b;
}
/** A column built from several: the strictest of them, or nothing when there are none. */
const together = (columns: ResultColumn[]): ResultColumn => (columns.length ? columns.reduce(strictest) : NOTHING);

/** The index after the parenthesis group that opens at `i`. */
function afterGroup(tokens: SqlToken[], i: number): number {
    const depth = tokens[i].depth;
    for (let j = i + 1; j < tokens.length; j++) if (tokens[j].value === ')' && tokens[j].depth === depth) return j + 1;
    return tokens.length;
}

/** The index after the THEN of the CASE or WHEN at `i`. */
function afterCondition(tokens: SqlToken[], i: number): number {
    let open = 0;
    for (let j = i + 1; j < tokens.length; j++) {
        if (isWord(tokens[j], 'CASE')) open++;
        else if (isWord(tokens[j], 'END') && open) open--;
        else if (isWord(tokens[j], 'THEN') && !open) return j + 1;
    }
    // No THEN: not a CASE as it is known here, so everything in it counts.
    return i + 1;
}

/**
 * Whether an expression is a comparison, and so true or false: `email = name`,
 * `email LIKE 'a%'`, `email IS NULL`. Only what stands outside parentheses and
 * CASE counts, and only an operator that is nothing else: `data->>'email'`
 * and `@x := email` are values.
 */
function isComparison(expr: SqlToken[]): boolean {
    const base = expr[0]?.depth ?? 0;
    if (expr.some((t) => t.depth === base && t.value === ',')) return false; // several: a function's arguments
    const sign = (t: SqlToken | undefined) => !!t && t.kind === 'punct' && '=<>!'.includes(t.value);
    /** Another operator's character right beside it, as in `->` and `:=`. */
    const stuck = (a: SqlToken | undefined, b: SqlToken | undefined, other: SqlToken | undefined) =>
        !!a && !!b && a.end === b.start && other!.kind === 'punct' && !'()'.includes(other!.value);
    let cases = 0;
    for (let i = 0; i < expr.length; i++) {
        const t = expr[i];
        if (isWord(t, 'CASE')) cases++;
        else if (isWord(t, 'END') && cases) cases--;
        if (cases || t.depth !== base || i === 0) continue;
        if (isWord(t, 'LIKE', 'ILIKE', 'GLOB', 'REGEXP', 'IN', 'IS', 'BETWEEN')) return true;
        if (!sign(t)) continue;
        let end = i;
        while (sign(expr[end + 1]) && expr[end].end === expr[end + 1].start) end++;
        const operator = expr.slice(i, end + 1).map((x) => x.value).join('');
        if (
            ['<', '>', '=', '<=', '>=', '<>', '!=', '==', '<=>'].includes(operator) &&
            !stuck(expr[i - 1], t, expr[i - 1]) &&
            !stuck(expr[end], expr[end + 1], expr[end + 1])
        ) return true;
        i = end;
    }
    return false;
}

/** `tokens` cut at the commas that stand at `depth`. */
function splitAtCommas(tokens: SqlToken[], depth: number): SqlToken[][] {
    const out: SqlToken[][] = [];
    let start = 0;
    tokens.forEach((t, i) => {
        if (t.value !== ',' || t.depth !== depth) return;
        out.push(tokens.slice(start, i));
        start = i + 1;
    });
    out.push(tokens.slice(start));
    return out.filter((part) => part.length);
}

class Reader {
    /** Every table the statement reads, however deep. */
    readonly tables = new Set<string>();
    private readonly known = new Map<string, string[]>();

    constructor(
        private readonly levelOf: LevelOf,
        private readonly schema: DatabaseSchema | null | undefined,
    ) {
        for (const t of schema?.tables ?? []) this.known.set(t.name.toLowerCase(), t.columns.map((c) => c.name.toLowerCase()));
    }

    /** A column by its name alone, in the tables it may belong to. */
    judge(column: string, tables: string[]): ResultColumn {
        const level = this.levelOf(column, tables);
        const kind = (tables.length ? tables : [undefined]).map((t) => columnKind(column, t)).find((k) => k) ?? null;
        return { level, kind };
    }

    /** The columns of a table as written; null when the schema does not have it. */
    private columnsOf(table: string): string[] | null {
        const found = tablesNamed(table, this.schema).map((name) => this.known.get(name.toLowerCase())).filter((c): c is string[] => !!c);
        return found.length ? [...new Set(found.flat())] : null;
    }

    // ---- Looking a column up ----

    /** `name` in a source: what it is, and whether the source surely has it. Null when it surely does not. */
    private inSource(source: Source, name: string): { column: ResultColumn; sure: boolean } | null {
        if (source.type === 'function') return { column: source.column, sure: false };
        if (source.type === 'table') {
            const columns = this.columnsOf(source.table);
            if (columns && !columns.includes(name.toLowerCase())) return null;
            return { column: this.judge(name, [source.table]), sure: !!columns };
        }
        return this.inOutput(source.output, name);
    }

    /** The strictest of everything a source holds. */
    private worst(source: Source): ResultColumn {
        if (source.type === 'function') return source.column;
        if (source.type === 'table') return together((this.columnsOf(source.table) ?? []).map((c) => this.judge(c, [source.table])));
        return together(source.output.branches.map((b) => this.worstOf(b)));
    }
    private worstOf(items: Item[]): ResultColumn {
        return together(items.flatMap((i) => ('star' in i ? i.star.map((s) => this.worst(s)) : [i.column])));
    }

    /** `name` among the columns of one SELECT list. */
    private inItems(items: Item[], name: string): { column: ResultColumn; sure: boolean } | null {
        const named = items.filter((i): i is Exclude<Item, { star: Source[] }> => !('star' in i) && sameName(i.name, name));
        if (named.length) return { column: together(named.map((i) => i.column)), sure: true };
        const held = this.among(items.flatMap((i) => ('star' in i ? i.star : [])), name);
        if (held?.sure) return held;
        // `max(notes)` is called max, MAX(notes) or ?column?, by the database: a name nothing has may be one of those.
        const unnamed = items.filter((i): i is Exclude<Item, { star: Source[] }> => !('star' in i) && i.name === null);
        if (!unnamed.length) return held;
        return { column: together([...unnamed.map((i) => i.column), ...(held ? [held.column] : [])]), sure: false };
    }

    /** `name` in any of several sources. Sources that surely have it decide over ones that only may. */
    private among(sources: Source[], name: string): { column: ResultColumn; sure: boolean } | null {
        const hits = sources.map((s) => this.inSource(s, name)).filter((h): h is NonNullable<typeof h> => !!h);
        if (!hits.length) return null;
        const sure = hits.filter((h) => h.sure);
        return { column: together((sure.length ? sure : hits).map((h) => h.column)), sure: sure.length > 0 };
    }

    private inOutput(output: Output, name: string): { column: ResultColumn; sure: boolean } | null {
        const [first, ...rest] = output.branches;
        if (!first) return null;
        if (output.names) {
            const at = output.names.findIndex((n) => sameName(n, name));
            return at === -1 ? null : { column: together(output.branches.map((b) => this.atPosition(b, at))), sure: true };
        }
        const found = this.inItems(first, name);
        if (!found || !rest.length) return found;
        const at = first.findIndex((i) => !('star' in i) && sameName(i.name, name));
        const counted = at !== -1 && !first.slice(0, at).some((i) => 'star' in i);
        // A UNION names its columns after the first branch and lines the rest up by position.
        const others = rest.map((b) => {
            if (counted) return this.atPosition(b, at);
            // SELECT * UNION ALL SELECT *, a table and its archive: the same names in the same places.
            const star = b.length === 1 && 'star' in b[0] && first.length === 1 ? this.inItems(b, name) : null;
            return star?.column ?? this.worstOf(b);
        });
        return { column: together([found.column, ...others]), sure: found.sure };
    }

    /** The column at a position of one SELECT list. After a star there is no telling, so it is the strictest of them. */
    private atPosition(items: Item[], at: number): ResultColumn {
        const upTo = items.slice(0, at + 1);
        const item = items[at];
        if (item && !('star' in item) && !upTo.some((i) => 'star' in i)) return item.column;
        return this.worstOf(items);
    }

    private resolve(name: string, qualifier: string | null, scope: Scope, env: Env): ResultColumn {
        const scopes = [scope, ...env.outer];
        if (qualifier !== null) {
            for (const s of scopes) {
                const source = s.get(qualifier.toLowerCase());
                if (source) return this.inSource(source, name)?.column ?? this.judge(name, source.type === 'table' ? [source.table] : []);
            }
            return this.judge(name, [qualifier]);
        }
        let maybe: ResultColumn | null = null;
        for (const s of scopes) {
            const hit = this.among([...new Set(s.values())], name);
            if (hit?.sure) return maybe ? strictest(maybe, hit.column) : hit.column;
            // row_to_json(c): the whole row, by its table's name.
            const row = s.get(name.toLowerCase());
            if (row) return together([this.worst(row), ...(maybe ? [maybe] : []), ...(hit ? [hit.column] : [])]);
            if (hit) maybe = maybe ? strictest(maybe, hit.column) : hit.column;
        }
        if (maybe) return maybe;
        // In no table the schema knows: by its name, in all of them.
        return this.judge(name, [...new Set([...scope.values()].flatMap((s) => (s.type === 'table' ? [s.table] : [])))]);
    }

    // ---- Reading ----

    /** What an expression's value is built from. */
    private expression(expr: SqlToken[], scope: Scope, env: Env): ResultColumn {
        // (email = 'a')
        while (expr.length > 2 && expr[0].value === '(' && afterGroup(expr, 0) === expr.length && !(expr[1].kind === 'word' && QUERY_START.has(expr[1].value))) {
            expr = expr.slice(1, -1);
        }
        // True or false, not the value. Of a hidden column even that is kept: enough of them spell it out.
        const told = (part: SqlToken[]): ResultColumn[] => {
            const of = part.length ? this.valueOf(part, scope, env) : NOTHING;
            return of.level === 'hide' ? [of] : [];
        };
        return isComparison(expr) ? together(told(expr)) : this.valueOf(expr, scope, env, told);
    }

    private valueOf(expr: SqlToken[], scope: Scope, env: Env, told?: (part: SqlToken[]) => ResultColumn[]): ResultColumn {
        const base = expr[0]?.depth ?? 0;
        const parts: ResultColumn[] = [];
        // Inside a total's parentheses, or a window's OVER (...): nothing there is a value of the result.
        let next = 0;
        for (let i = 0; i < expr.length; i = next) {
            next = i + 1;
            const t = expr[i];
            if (t.value === '(' && t.kind === 'punct') {
                const inside = expr[i + 1];
                if (!inside || inside.kind !== 'word' || !QUERY_START.has(inside.value)) continue;
                next = afterGroup(expr, i);
                if (isWord(expr[i - 1], 'EXISTS')) continue;
                const output = this.query(expr.slice(i + 1, next - 1), { ctes: env.ctes, outer: [scope, ...env.outer] });
                parts.push(...output.branches.map((b) => this.worstOf(b)));
                continue;
            }
            const after = expr[i + 1];
            // CASE WHEN email LIKE '%@acme.com' THEN 'ours' ELSE 'other' END is one of its THENs: what it looked at is not in it.
            if (told && isWord(t, 'CASE', 'WHEN')) {
                next = afterCondition(expr, i);
                parts.push(...told(expr.slice(i + 1, next)));
                continue;
            }
            if (told && t.kind === 'word' && POSITIONS.has(t.value) && after?.value === '(') {
                next = afterGroup(expr, i + 1);
                parts.push(...told(expr.slice(i + 2, next - 1)));
                continue;
            }
            if (t.kind === 'word' && after?.value === '(') {
                if (TOTALS.has(t.value) || t.value === 'OVER' || t.value === 'FILTER' || t.value === 'WITHIN') next = afterGroup(expr, i + 1);
                continue; // a function's name
            }
            if (t.kind === 'word' && t.value === 'OVER' && isName(after)) {
                next = i + 2; // OVER w, a named window
                continue;
            }
            const prev = expr[i - 1];
            if (t.value === '*' && prev?.value === '.' && isName(expr[i - 2])) {
                const row = [scope, ...env.outer].map((s) => s.get(nameOf(expr[i - 2]).toLowerCase())).find((s) => s); // to_jsonb(c.*)
                if (row) parts.push(this.worst(row));
                continue;
            }
            if (!isName(t)) continue;
            // A type: CAST(x AS text), x::text.
            if (prev?.value === ':' || (isWord(prev, 'AS') && t.depth > base)) continue;
            // The middle of a.b.c: only the last part is the column.
            if (after?.value === '.') continue;
            // (c).email names a column of whatever is in the parentheses: looked for everywhere.
            parts.push(this.resolve(nameOf(t), prev?.value === '.' && isName(expr[i - 2]) ? nameOf(expr[i - 2]) : null, scope, env));
        }
        return together(parts);
    }

    private item(tokens: SqlToken[], scope: Scope, env: Env): Item {
        const last = tokens[tokens.length - 1];
        if (last.value === '*' && (tokens.length === 1 || tokens[tokens.length - 2].value === '.')) {
            if (tokens.length === 1) return { star: [...new Set(scope.values())] };
            const qualifier = nameOf(tokens[tokens.length - 3]);
            const source = [scope, ...env.outer].map((s) => s.get(qualifier.toLowerCase())).find((s) => s);
            return { star: [source ?? { type: 'table', table: qualifier }] };
        }
        let name: string | null = null;
        let expr = tokens;
        const before = tokens[tokens.length - 2];
        if (isWord(before, 'AS') && (last.kind === 'ident' || last.kind === 'word' || last.kind === 'string')) {
            name = last.kind === 'string' ? last.value.replace(/^['"`]|['"`]$/g, '') : nameOf(last);
            expr = tokens.slice(0, -2);
        } else if (before && isName(last) && before.value !== '.' && (isName(before) || before.value === ')' || before.kind === 'number' || before.kind === 'string' || isWord(before, 'END'))) {
            // `email contact`, `count(*) n`: an alias without AS.
            name = nameOf(last);
            expr = tokens.slice(0, -1);
        } else if (isName(last) && tokens.every((t, i) => (i % 2 === 0 ? isName(t) : t.value === '.'))) {
            name = nameOf(last); // `email`, `c.email`
        }
        return { name, column: this.expression(expr, scope, env) };
    }

    private list(tokens: SqlToken[], scope: Scope, env: Env): Item[] {
        return tokens.length ? splitAtCommas(tokens, tokens[0].depth).map((part) => this.item(part, scope, env)) : [];
    }

    /** The names in `(a, b)` at `i`; null when that is not there. */
    private columnNames(tokens: SqlToken[], i: number): string[] | null {
        if (tokens[i]?.value !== '(') return null;
        const inside = tokens.slice(i + 1, afterGroup(tokens, i) - 1);
        return splitAtCommas(inside, tokens[i].depth + 1).map((part) => nameOf(part[0]));
    }

    /** What follows FROM, JOIN, UPDATE or INTO, up to `FROM_END`. Starts at the first table. */
    private from(tokens: SqlToken[], env: Env): Scope {
        const scope: Scope = new Map();
        const depth = tokens[0]?.depth ?? 0;
        const add = (name: string, source: Source) => {
            const key = name.toLowerCase();
            const there = scope.get(key);
            // Two tables of one name, from two schemas: both count.
            if (there && there !== source) scope.set(`${key}\u0000${scope.size}`, there);
            scope.set(key, source);
        };
        let i = 0;
        let expected = true;
        while (i < tokens.length) {
            const t = tokens[i];
            if (!expected) {
                if (t.depth === depth && (t.value === ',' || isWord(t, 'JOIN', 'STRAIGHT_JOIN'))) expected = true;
                i++;
                continue;
            }
            expected = false;
            if (isWord(t, 'LATERAL', 'ONLY')) {
                expected = true;
                i++;
                continue;
            }
            let source: Source | null = null;
            let name = '';
            if (t.value === '(') {
                const end = afterGroup(tokens, i);
                const inside = tokens.slice(i + 1, end - 1);
                if (inside[0]?.kind === 'word' && QUERY_START.has(inside[0].value) || inside[0]?.value === '(') {
                    // Passed the tables before it, which LATERAL lets it name.
                    source = { type: 'query', output: this.query(inside, { ctes: env.ctes, outer: [scope, ...env.outer] }) };
                    name = `\u0000${scope.size}`;
                } else {
                    for (const [key, inner] of this.from(inside, env)) add(key, inner); // (a JOIN b ON ...)
                }
                i = end;
            } else if (isName(t)) {
                const path = [nameOf(t)];
                while (tokens[i + 1]?.value === '.' && tokens[i + 2]) {
                    i += 2;
                    path.push(nameOf(tokens[i]));
                }
                i++;
                name = path[path.length - 1];
                const cte = path.length === 1 ? env.ctes.get(name.toLowerCase()) : undefined;
                if (tokens[i]?.value === '(') {
                    const end = afterGroup(tokens, i);
                    source = { type: 'function', column: this.expression(tokens.slice(i + 1, end - 1), scope, env) };
                    i = end;
                } else if (cte) {
                    source = { type: 'query', output: cte };
                } else {
                    // schema.table, and not the database some servers allow before them.
                    const table = path.slice(-2).join('.');
                    this.tables.add(table);
                    source = { type: 'table', table };
                }
            } else {
                i++;
                continue;
            }
            if (isWord(tokens[i], 'AS')) i++;
            const alias = tokens[i];
            if (isName(alias) && alias.depth === depth && !(alias.kind === 'word' && (JOIN_WORDS.has(alias.value) || FROM_END.has(alias.value) || alias.value === 'VALUES' || alias.value === 'DEFAULT'))) {
                name = nameOf(alias);
                i++;
                const names = this.columnNames(tokens, i);
                if (names) {
                    i = afterGroup(tokens, i);
                    if (source?.type === 'query') source = { type: 'query', output: { branches: source.output.branches, names } };
                    else if (source?.type === 'table') source = { type: 'query', output: { branches: [[{ star: [source] }]], names } };
                }
            }
            if (source) add(name, source);
        }
        return scope;
    }

    /** One query, with its WITH and every branch of its UNION, or a write with RETURNING. */
    query(tokens: SqlToken[], env: Env, self?: string): Output {
        const output: Output = { branches: [], names: null };
        if (!tokens.length) return output;
        const depth = tokens[0].depth;
        const find = (from: number, words: Set<string>) => {
            let j = from;
            while (j < tokens.length && !(tokens[j].depth === depth && tokens[j].kind === 'word' && words.has(tokens[j].value))) j++;
            return j;
        };
        let i = 0;
        if (isWord(tokens[0], 'WITH')) {
            env = { ...env, ctes: new Map(env.ctes) };
            i = isWord(tokens[1], 'RECURSIVE') ? 2 : 1;
            while (isName(tokens[i])) {
                const name = nameOf(tokens[i]).toLowerCase();
                const names = this.columnNames(tokens, i + 1);
                let open = names ? afterGroup(tokens, i + 1) : i + 1;
                while (open < tokens.length && tokens[open].value !== '(') open++; // AS [NOT] MATERIALIZED
                if (open >= tokens.length) return output;
                const end = afterGroup(tokens, open);
                env.ctes.delete(name);
                const body = this.query(tokens.slice(open + 1, end - 1), env, name);
                env.ctes.set(name, { branches: body.branches, names: names ?? body.names });
                i = end;
                if (tokens[i]?.value !== ',') break;
                i++;
            }
        }
        while (i < tokens.length) {
            const t = tokens[i];
            let end = find(i, SET_OPERATION);
            if (t.value === '(') {
                const inner = this.query(tokens.slice(i + 1, afterGroup(tokens, i) - 1), env);
                output.branches.push(...inner.branches);
            } else if (isWord(t, 'SELECT')) {
                let start = i + 1;
                if (isWord(tokens[start], 'DISTINCT', 'ALL')) {
                    start++;
                    if (isWord(tokens[start], 'ON') && tokens[start + 1]?.value === '(') start = afterGroup(tokens, start + 1);
                }
                const stop = find(start, LIST_END);
                const at = find(stop, new Set(['FROM', ...SET_OPERATION]));
                const scope = isWord(tokens[at], 'FROM') ? this.from(tokens.slice(at + 1, find(at + 1, FROM_END)), env) : new Map<string, Source>();
                output.branches.push(this.list(tokens.slice(start, stop), scope, env));
            } else if (isWord(t, 'TABLE')) {
                output.branches.push([{ star: [...this.from(tokens.slice(i + 1, end), env).values()] }]);
            } else if (isWord(t, 'VALUES')) {
                output.branches.push([{ name: null, column: this.expression(tokens.slice(i + 1, end), new Map(), env) }]);
            } else {
                // INSERT INTO t, UPDATE t, DELETE FROM t: the rows RETURNING gives back.
                const returning = find(i, new Set(['RETURNING']));
                const scope: Scope = new Map();
                for (let j = i; j < returning; j++) {
                    if (tokens[j].depth !== depth || !isWord(tokens[j], 'INTO', 'UPDATE', 'FROM', 'USING', 'REPLACE')) continue;
                    const stop = Math.min(returning, find(j + 1, new Set([...FROM_END, 'USING', 'FROM', 'VALUES', 'SELECT', 'DEFAULT'])));
                    const written = tokens.slice(j + 1, stop).filter((x) => !isWord(x, 'INTO', 'OR', 'IGNORE'));
                    // The column list of INSERT INTO t (a, b) is not arguments, nor names for t's columns.
                    const open = isWord(tokens[i], 'INSERT', 'REPLACE') ? written.findIndex((x) => x.value === '(') : -1;
                    for (const [key, source] of this.from(open === -1 ? written : written.slice(0, open), env)) scope.set(key, source);
                }
                if (returning < tokens.length) output.branches.push(this.list(tokens.slice(returning + 1), scope, env));
                end = tokens.length;
            }
            // A recursive CTE reads itself: what its first branch returns is what it starts from.
            if (self) env.ctes.set(self, { branches: [...output.branches], names: null });
            i = end + 1;
            if (isWord(tokens[i], 'ALL', 'DISTINCT')) i++;
        }
        return output;
    }

    /** The `at`th of the `count` columns the database returned, in one branch, when the branch is not the first or has no name for it. */
    column(items: Item[], at: number, count: number, name: string): ResultColumn {
        const firstStar = items.findIndex((i) => 'star' in i);
        if (firstStar === -1) {
            const item = items[at];
            return items.length === count && item && !('star' in item) ? item.column : (this.inItems(items, name)?.column ?? NOTHING);
        }
        // Before the first star and after the last, a position is a position.
        const lastStar = items.length - 1 - [...items].reverse().findIndex((i) => 'star' in i);
        const left = at < firstStar ? items[at] : undefined;
        const right = count - at <= items.length - 1 - lastStar ? items[items.length - (count - at)] : undefined;
        const exact = left ?? right;
        if (exact && !('star' in exact)) return exact.column;
        return this.inItems(items.slice(firstStar, lastStar + 1), name)?.column ?? NOTHING;
    }
}

/**
 * Per column of a result, in order: whether its values are shown, checked,
 * masked or hidden. `columns` are the names the database returned.
 */
export function resultColumns(
    sql: string,
    dialect: SqlDialect,
    columns: string[],
    levelOf: LevelOf,
    schema?: DatabaseSchema | null,
): ResultColumn[] {
    const all = tokenize(sql, dialect);
    const end = all.findIndex((t) => t.value === ';' && t.depth === 0);
    const reader = new Reader(levelOf, schema);
    const { branches } = reader.query(end === -1 ? all : all.slice(0, end), { ctes: new Map(), outer: [] });
    const tables = [...reader.tables];
    return columns.map((name, at) => {
        const out = together(branches.map((b) => reader.column(b, at, columns.length, name)));
        // `count(email)` without an alias is called that by SQLite and MySQL: its expression was read, its name adds nothing.
        const first = branches[0] ?? [];
        const own = first.slice(0, at + 1).some((i) => 'star' in i) ? undefined : first[at];
        if (own && !('star' in own) && own.name === null && first.length === columns.length) return out;
        // A name that was given still counts: a total called `email` is masked.
        const byName = reader.judge(name, tables);
        return concealed(byName.level) || !branches.length ? strictest(out, byName) : out;
    });
}
