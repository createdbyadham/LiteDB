// Where each column of a query's result comes from, so its values can be
// masked by the column that holds them: `SELECT email AS contact` still
// returns email addresses, and `first_name || ' ' || last_name` names.
//
// A small reader of the outermost SELECT list, not a parser. It follows a
// plain column, an alias, a table alias, `*` and `t.*`, and every branch of a
// UNION. A total (COUNT, SUM, AVG, a rank) comes from no column: totals over
// many rows are what the chat is for. Whatever it cannot follow, a column of
// a CTE or of a subquery in FROM, falls back to the column's name, and every
// value is checked for what it looks like anyway (maskRows in session.ts).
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

interface Ref {
    column: string;
    /** The table or alias that qualified it, as written. */
    qualifier: string | null;
}

type Item =
    | { type: 'refs'; alias: string | null; refs: Ref[] }
    | { type: 'total'; alias: string | null }
    | { type: 'star'; qualifier: string | null };

interface Branch {
    items: Item[];
    /** Alias or table name, as the statement refers to it, to the table as written, `schema.table` included; null for a subquery. */
    tables: Map<string, string | null>;
}

const LIST_END = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FETCH', 'INTO', 'FOR', 'RETURNING']);
const FROM_END = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FETCH', 'FOR', 'RETURNING']);
/** Functions whose result is a count, a sum or a position, never a row's value. */
const TOTALS = new Set([
    'COUNT', 'SUM', 'AVG', 'TOTAL', 'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'PERCENT_RANK', 'CUME_DIST',
    'LENGTH', 'CHAR_LENGTH', 'CHARACTER_LENGTH', 'OCTET_LENGTH', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP',
    'VARIANCE', 'VAR_POP', 'VAR_SAMP',
]);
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

const nameOf = (t: SqlToken) => (t.kind === 'word' ? t.value.toLowerCase() : t.value);
const isName = (t: SqlToken | undefined): boolean => !!t && (t.kind === 'ident' || (t.kind === 'word' && !KEYWORDS.has(t.value)));

/** The index after the parenthesis group that opens at `i`. */
function afterGroup(tokens: SqlToken[], i: number): number {
    const depth = tokens[i].depth;
    for (let j = i + 1; j < tokens.length; j++) if (tokens[j].value === ')' && tokens[j].depth === depth) return j + 1;
    return tokens.length;
}

function readItem(tokens: SqlToken[]): Item | null {
    if (!tokens.length) return null;
    const last = tokens[tokens.length - 1];
    if (last.value === '*') {
        if (tokens.length === 1) return { type: 'star', qualifier: null };
        const q = tokens[tokens.length - 3];
        return { type: 'star', qualifier: q && tokens[tokens.length - 2]?.value === '.' ? nameOf(q) : null };
    }
    let alias: string | null = null;
    let expr = tokens;
    const before = tokens[tokens.length - 2];
    if (before?.kind === 'word' && before.value === 'AS' && (last.kind === 'ident' || last.kind === 'word' || last.kind === 'string')) {
        alias = last.kind === 'string' ? last.value.replace(/^['"`]|['"`]$/g, '') : nameOf(last);
        expr = tokens.slice(0, -2);
    } else if (before && isName(last) && before.value !== '.' && (isName(before) || before.value === ')' || before.kind === 'number' || before.kind === 'string' || (before.kind === 'word' && before.value === 'END'))) {
        // `email contact`, `count(*) n`: an alias without AS.
        alias = nameOf(last);
        expr = tokens.slice(0, -1);
    }

    const base = expr[0]?.depth ?? 0;
    const refs: Ref[] = [];
    let total = false;
    // Inside a total's parentheses, or a window's OVER (...): nothing there is a value of the result.
    let quietUntil = -1;
    for (let i = 0; i < expr.length; i++) {
        const t = expr[i];
        if (i < quietUntil) continue;
        const next = expr[i + 1];
        if (t.kind === 'word' && next?.value === '(') {
            if (TOTALS.has(t.value)) {
                total = true;
                quietUntil = afterGroup(expr, i + 1);
            } else if (t.value === 'OVER' || t.value === 'FILTER' || t.value === 'WITHIN') {
                quietUntil = afterGroup(expr, i + 1);
            }
            continue; // a function's name
        }
        if (t.kind === 'word' && t.value === 'OVER' && isName(next)) {
            i++; // OVER w, a named window
            continue;
        }
        if (!isName(t)) continue;
        const prev = expr[i - 1];
        // A type: CAST(x AS text), x::text.
        if (prev?.value === ':' || (prev?.kind === 'word' && prev.value === 'AS' && t.depth > base)) continue;
        // The middle of a.b.c: only the last part is the column.
        if (next?.value === '.') continue;
        const qualifier = prev?.value === '.' && expr[i - 2] ? nameOf(expr[i - 2]) : null;
        refs.push({ column: nameOf(t), qualifier });
    }
    if (total && !refs.length) return { type: 'total', alias };
    return { type: 'refs', alias, refs };
}

/** Tables after FROM and JOIN, by the name or alias the statement uses for each. */
function readFrom(tokens: SqlToken[], depth: number): Map<string, string | null> {
    const tables = new Map<string, string | null>();
    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        const starts = t.depth === depth && ((t.kind === 'word' && (t.value === 'FROM' || t.value === 'JOIN')) || t.value === ',');
        if (!starts) {
            i++;
            continue;
        }
        let j = i + 1;
        if (tokens[j]?.kind === 'word' && tokens[j].value === 'LATERAL') j++;
        let table: string | null = null;
        let bare = '';
        if (tokens[j]?.value === '(') {
            j = afterGroup(tokens, j);
        } else if (isName(tokens[j])) {
            const path = [nameOf(tokens[j])];
            while (tokens[j + 1]?.value === '.' && tokens[j + 2]) {
                j += 2;
                path.push(nameOf(tokens[j]));
            }
            // schema.table, and not the database some servers allow before them.
            table = path.slice(-2).join('.');
            bare = path[path.length - 1];
            j++;
        } else {
            i = j;
            continue;
        }
        if (tokens[j]?.kind === 'word' && tokens[j].value === 'AS') j++;
        const alias = tokens[j];
        if (isName(alias) && !(alias.kind === 'word' && JOIN_WORDS.has(alias.value))) {
            tables.set(nameOf(alias), table);
            j++;
        }
        // Two tables of one name, from two schemas: both count.
        if (table) tables.set(tables.has(bare) && tables.get(bare) !== table ? table : bare, table);
        i = j;
    }
    return tables;
}

/** Each top-level SELECT of the statement: its list and its FROM. Several for a UNION. */
function readBranches(sql: string, dialect: SqlDialect): Branch[] {
    const all = tokenize(sql, dialect);
    const end = all.findIndex((t) => t.value === ';' && t.depth === 0);
    const tokens = end === -1 ? all : all.slice(0, end);
    const selects = tokens.map((t, i) => (t.kind === 'word' && t.value === 'SELECT' ? i : -1)).filter((i) => i !== -1);
    if (!selects.length) return [];
    const depth = Math.min(...selects.map((i) => tokens[i].depth));
    const branches: Branch[] = [];
    for (const s of selects.filter((i) => tokens[i].depth === depth)) {
        let i = s + 1;
        if (tokens[i]?.kind === 'word' && (tokens[i].value === 'DISTINCT' || tokens[i].value === 'ALL')) {
            i++;
            if (tokens[i]?.kind === 'word' && tokens[i].value === 'ON' && tokens[i + 1]?.value === '(') i = afterGroup(tokens, i + 1);
        }
        const items: Item[] = [];
        let start = i;
        let j = i;
        for (; j < tokens.length; j++) {
            const t = tokens[j];
            if (t.depth !== depth) continue;
            if (t.kind === 'word' && LIST_END.has(t.value)) break;
            if (t.value === ',') {
                const item = readItem(tokens.slice(start, j));
                if (item) items.push(item);
                start = j + 1;
            }
        }
        const item = readItem(tokens.slice(start, j));
        if (item) items.push(item);
        let k = j;
        while (k < tokens.length && !(tokens[k].depth === depth && tokens[k].kind === 'word' && (FROM_END.has(tokens[k].value) || tokens[k].value === 'SELECT'))) k++;
        branches.push({ items, tables: tokens[j]?.value === 'FROM' ? readFrom(tokens.slice(j, k), depth) : new Map() });
    }
    return branches;
}

type LevelOf = (column: string, tables: string[]) => ColumnLevel;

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
    const branches = readBranches(sql, dialect);
    const named = new Set<string>();
    for (const b of branches) for (const table of b.tables.values()) if (table) named.add(table);
    const allTables = [...named];
    const known = new Map<string, Set<string>>();
    for (const t of schema?.tables ?? []) known.set(t.name.toLowerCase(), new Set(t.columns.map((c) => c.name.toLowerCase())));

    const judge = (column: string, tables: string[]): ResultColumn => {
        const level = levelOf(column, tables);
        const kind = (tables.length ? tables : [undefined]).map((t) => columnKind(column, t)).find((k) => k) ?? null;
        return { level, kind };
    };
    const strictest = (a: ResultColumn, b: ResultColumn): ResultColumn => {
        if (a.level === b.level) return { level: a.level, kind: a.kind ?? b.kind };
        return stricter(a.level, b.level) === a.level ? a : b;
    };

    const tablesFor = (branch: Branch, ref: Ref): string[] => {
        if (ref.qualifier !== null) {
            const table = branch.tables.has(ref.qualifier) ? branch.tables.get(ref.qualifier) : ref.qualifier;
            return table ? [table] : [];
        }
        const inBranch = [...new Set([...branch.tables.values()].filter((t): t is string => !!t))];
        const holding = inBranch.filter((t) => tablesNamed(t, schema).some((k) => known.get(k.toLowerCase())?.has(ref.column.toLowerCase())));
        return holding.length ? holding : inBranch;
    };
    const ofItem = (branch: Branch, item: Item, name: string): ResultColumn => {
        if (item.type === 'total') return { level: 'auto', kind: null };
        if (item.type === 'star') {
            const table = item.qualifier === null ? null : branch.tables.has(item.qualifier) ? branch.tables.get(item.qualifier) : item.qualifier;
            return judge(name, table ? [table] : [...new Set([...branch.tables.values()].filter((t): t is string => !!t))]);
        }
        let out: ResultColumn = { level: 'auto', kind: null };
        let first = true;
        for (const ref of item.refs) {
            const one = judge(ref.column, tablesFor(branch, ref));
            out = first ? one : strictest(out, one);
            first = false;
        }
        return out;
    };

    const hasStar = branches.some((b) => b.items.some((i) => i.type === 'star'));
    const positional = branches.length > 0 && !hasStar && branches.every((b) => b.items.length === columns.length);
    return columns.map((name, index) => {
        let out: ResultColumn;
        if (positional) {
            out = ofItem(branches[0], branches[0].items[index], name);
            for (const b of branches.slice(1)) out = strictest(out, ofItem(b, b.items[index], name));
        } else if (branches.length) {
            const lower = name.toLowerCase();
            const first = branches[0];
            const match = first.items.find(
                (i) => i.type !== 'star' && (i.alias === lower || (i.alias === null && i.type === 'refs' && i.refs.length === 1 && i.refs[0].column === lower)),
            );
            const stars = first.items.filter((i) => i.type === 'star');
            if (match) out = ofItem(first, match, name);
            else if (stars.length) out = stars.map((s) => ofItem(first, s, name)).reduce(strictest);
            else out = judge(name, allTables);
        } else {
            out = judge(name, allTables);
        }
        // The name the database gave the column still counts: a total called `email` is masked.
        const byName = judge(name, allTables);
        return concealed(byName.level) ? strictest(out, byName) : out;
    });
}
