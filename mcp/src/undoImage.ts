// Pictures of the tables a change could touch, before and after it runs, so
// that Undo can put back the difference: src/lib/undoChange.ts.
//
// It does not have to understand the statement beyond which tables it writes.
// From those it follows the foreign keys that cascade and the triggers that
// write elsewhere, so an upsert, a WITH, a script, a cascade and a trigger's
// side effects all come out of the same comparison. For DDL it compares the
// catalog the same way.
//
// A small table is pictured whole. A large one only where the statement says
// it will write: the rows its WHERE names, what cascades from them, the keys
// an INSERT lists or the ones above the largest.

import { typeWords } from '../../src/lib/db/cellParse';
import type { SqlDialect } from '../../src/lib/schemaTypes';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { EXECUTABLE_COMMENT, tokenize, type SqlToken } from '../../src/lib/sqlTokenizer';
import { answerOf, diffRows, inList, isEmpty, quoteName, type Change, type Row, type SchemaChange, type TableShape } from '../../src/lib/undoChange';
import { UNDO_MAX_ROWS } from '../../src/lib/undoWrite';
import type { QueryResult } from './catalog';

export interface ImageSource {
    dialect: SqlDialect;
    read(sql: string): Promise<QueryResult>;
}

export interface Image {
    /**
     * The pictures, when they are plain reads that can run in the write's own
     * transaction, right before and right after it. Nobody else's work can
     * come between. Empty for DDL.
     */
    queries: string[];
    /** Read it, through the source. For DDL the only way. */
    look(): Promise<unknown>;
    /** The difference, from the pictures before and after. */
    compare(before: unknown, after: unknown): Promise<Change | null>;
}

export class CannotUndo extends Error {}

const MAX = UNDO_MAX_ROWS.toLocaleString('en-US');
const TOO_MANY = `It may change more than ${MAX} rows of `;

// --- the catalog ---------------------------------------------------------------------

interface Column {
    name: string;
    type: string;
    generated: boolean;
}

interface Key {
    columns: string[];
    primary: boolean;
}

interface ForeignKey {
    child: string;
    columns: string[];
    parent: string;
    refs: string[];
    acts: boolean;
}

interface Table {
    /** Schema (or database, or SQLite's `main`) and bare name. */
    id: string;
    schema: string;
    bare: string;
    /** Reachable by its bare name. */
    visible: boolean;
    kind: 'table' | 'view' | 'virtual';
    body: string;
    columns: Column[];
    keys: Key[];
    identity: boolean;
    triggers: { name: string; sql: string; body: string }[];
    withoutRowid: boolean;
}

interface Model {
    tables: Map<string, Table>;
    fks: ForeignKey[];
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const yes = (v: unknown) => v === true || v === 't' || v === 'true' || Number(v) === 1;
const q = (text: string) => `'${text.replace(/'/g, "''")}'`;

async function loadModel(db: ImageSource): Promise<Model> {
    const tables = new Map<string, Table>();
    const fks: ForeignKey[] = [];
    const add = (schema: string, bare: string, kind: Table['kind'], visible: boolean, body = ''): Table => {
        const table: Table = { id: `${schema}.${bare}`, schema, bare, visible, kind, body, columns: [], keys: [], identity: false, triggers: [], withoutRowid: false };
        tables.set(table.id, table);
        return table;
    };
    const rows = async (sql: string) => (await db.read(sql)).rows;

    if (db.dialect === 'sqlite') {
        const master = await rows(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`);
        for (const r of master) {
            const sql = str(r[3]);
            if (r[0] === 'table') add('main', str(r[1]), /^\s*CREATE\s+VIRTUAL/i.test(sql) ? 'virtual' : 'table', true, sql);
            if (r[0] === 'view') add('main', str(r[1]), 'view', true, sql);
        }
        const find = (name: string) => [...tables.values()].find((t) => t.bare.toLowerCase() === name.toLowerCase());
        for (const r of master) if (r[0] === 'trigger') find(str(r[2]))?.triggers.push({ name: str(r[1]), sql: str(r[3]), body: str(r[3]) });
        // A list of names and a pragma for each, in one read.
        for (const r of await rows(
            `SELECT m.name, c.name, c.type, c.hidden, c.pk FROM sqlite_master m, pragma_table_xinfo(m.name) c WHERE m.type = 'table' ORDER BY m.name, c.cid`,
        )) {
            const table = find(str(r[0]));
            if (!table || Number(r[3]) === 1) continue;
            table.columns.push({ name: str(r[1]), type: str(r[2]), generated: Number(r[3]) > 1 });
        }
        for (const r of await rows(
            `SELECT m.name, c.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.pk > 0 ORDER BY m.name, c.pk`,
        )) {
            const table = find(str(r[0]));
            if (!table) continue;
            if (!table.keys.length) table.keys.push({ columns: [], primary: true });
            table.keys[0].columns.push(str(r[1]));
        }
        for (const t of tables.values()) if (t.kind === 'table') t.withoutRowid = tokenize(t.body.slice(t.body.lastIndexOf(')')), 'sqlite').some((x) => x.value === 'ROWID');
        for (const r of await rows(
            `SELECT m.name, i.name, c.name FROM sqlite_master m, pragma_index_list(m.name) i, pragma_index_info(i.name) c WHERE m.type = 'table' AND i."unique" = 1 AND i.origin <> 'pk' ORDER BY m.name, i.name, c.seqno`,
        )) addKeyColumn(find(str(r[0])), str(r[1]), str(r[2]));
        for (const r of await rows(
            `SELECT m.name, f.id, f."table", f."from", f."to", f.on_update, f.on_delete FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq`,
        )) {
            const child = find(str(r[0]));
            const parent = find(str(r[2]));
            if (!child || !parent) continue;
            const acts = [str(r[5]), str(r[6])].some((a) => /CASCADE|SET/i.test(a));
            addFk(fks, child.id, str(r[1]), parent.id, str(r[3]), r[4] === null ? (parent.keys[0]?.columns[0] ?? '') : str(r[4]), acts);
        }
        return { tables, fks };
    }

    if (db.dialect === 'postgres') {
        const user = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;
        for (const r of await rows(
            `SELECT n.nspname, c.relname, c.relkind, pg_table_is_visible(c.oid), CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) ELSE '' END
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v') AND NOT c.relispartition AND ${user}`,
        )) add(str(r[0]), str(r[1]), str(r[2]) === 'v' ? 'view' : 'table', yes(r[3]), str(r[4]));
        const of = (s: unknown, t: unknown) => tables.get(`${str(s)}.${str(t)}`);
        for (const r of await rows(
            `SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attgenerated <> '', a.attidentity = 'a'
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p', 'v') AND a.attnum > 0 AND NOT a.attisdropped AND ${user} ORDER BY a.attrelid, a.attnum`,
        )) {
            const table = of(r[0], r[1]);
            table?.columns.push({ name: str(r[2]), type: str(r[3]), generated: yes(r[4]) });
            if (table && yes(r[5])) table.identity = true;
        }
        for (const r of await rows(
            `SELECT n.nspname, c.relname, i.relname, a.attname, x.indisprimary
             FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             CROSS JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(num, ord) JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num
             WHERE x.indisunique AND x.indpred IS NULL AND x.indexprs IS NULL AND k.ord <= x.indnkeyatts AND ${user} ORDER BY x.indisprimary DESC, x.indexrelid, k.ord`,
        )) addKeyColumn(of(r[0], r[1]), str(r[2]), str(r[3]), yes(r[4]));
        for (const r of await rows(
            `SELECT n.nspname, c.relname, k.conname, pn.nspname, p.relname, ca.attname, pa.attname, k.confdeltype, k.confupdtype
             FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
             CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS u(a, b, ord)
             JOIN pg_attribute ca ON ca.attrelid = c.oid AND ca.attnum = u.a JOIN pg_attribute pa ON pa.attrelid = p.oid AND pa.attnum = u.b
             WHERE k.contype = 'f' ORDER BY k.oid, u.ord`,
        )) {
            const child = of(r[0], r[1]);
            const parent = of(r[3], r[4]);
            if (child && parent) addFk(fks, child.id, str(r[2]), parent.id, str(r[5]), str(r[6]), /[cnd]/.test(str(r[7]) + str(r[8])));
        }
        for (const r of await rows(
            `SELECT n.nspname, c.relname, t.tgname, p.prosrc FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
             WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
             UNION ALL SELECT schemaname, tablename, rulename, definition FROM pg_rules WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND rulename <> '_RETURN'`,
        )) of(r[0], r[1])?.triggers.push({ name: str(r[2]), sql: '', body: str(r[3]) });
        return { tables, fks };
    }

    const database = str((await rows('SELECT DATABASE()'))[0]?.[0]);
    if (!database) return { tables, fks };
    for (const r of await rows(`SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`)) {
        add(database, str(r[0]), str(r[1]) === 'VIEW' ? 'view' : 'table', true);
    }
    const of = (t: unknown) => tables.get(`${database}.${str(t)}`);
    for (const r of await rows(`SELECT TABLE_NAME, VIEW_DEFINITION FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()`)) {
        const view = of(r[0]);
        if (view) view.body = str(r[1]);
    }
    for (const r of await rows(
        `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COALESCE(GENERATION_EXPRESSION, '') FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    )) of(r[0])?.columns.push({ name: str(r[1]), type: str(r[2]).toLowerCase(), generated: str(r[3]) !== '' });
    for (const r of await rows(
        `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0 ORDER BY TABLE_NAME, INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
    )) addKeyColumn(of(r[0]), str(r[1]), r[3] === null ? str(r[2]) : '', str(r[1]) === 'PRIMARY');
    for (const r of await rows(
        `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.REFERENCED_TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME, c.UPDATE_RULE, c.DELETE_RULE
         FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND c.TABLE_NAME = k.TABLE_NAME
         WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    )) {
        const child = of(r[0]);
        const parent = of(r[2]);
        if (child && parent) addFk(fks, child.id, str(r[1]), parent.id, str(r[3]), str(r[4]), /CASCADE|SET/i.test(str(r[5]) + str(r[6])));
    }
    for (const r of await rows(`SELECT EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()`)) {
        of(r[0])?.triggers.push({ name: str(r[1]), sql: '', body: str(r[2]) });
    }
    return { tables, fks };
}

const keyNames = new WeakMap<Key, string>();
function addKeyColumn(table: Table | undefined, index: string, column: string, primary = false): void {
    if (!table) return;
    let key = table.keys.find((k) => keyNames.get(k) === index);
    if (!key) {
        key = { columns: [], primary };
        keyNames.set(key, index);
        table.keys.push(key);
    }
    key.columns.push(column);
}

function addFk(fks: ForeignKey[], child: string, name: string, parent: string, column: string, ref: string, acts: boolean): void {
    const id = `${child}\0${name}`;
    let fk = fks.find((f) => fkNames.get(f) === id);
    if (!fk) {
        fk = { child, parent, columns: [], refs: [], acts };
        fkNames.set(fk, id);
        fks.push(fk);
    }
    fk.columns.push(column);
    fk.refs.push(ref);
}
const fkNames = new WeakMap<ForeignKey, string>();

// --- what a statement writes ------------------------------------------------------------

const isName = (t: SqlToken | undefined) => t?.kind === 'word' || t?.kind === 'ident';

/** The table named at `tokens[i]`, schema-qualified or not, and where the name ends. */
function nameAt(model: Model, sql: string, tokens: SqlToken[], i: number, dialect: SqlDialect): { table: Table | null; end: number; foreign: boolean } {
    const parts: string[] = [];
    const part = (t: SqlToken) => (t.kind === 'ident' ? t.value : dialect === 'postgres' ? sql.slice(t.start, t.end).toLowerCase() : sql.slice(t.start, t.end));
    if (!isName(tokens[i])) return { table: null, end: i, foreign: false };
    parts.push(part(tokens[i]));
    while (tokens[i + 1]?.value === '.' && isName(tokens[i + 2])) {
        parts.push(part(tokens[i + 2]));
        i += 2;
    }
    const bare = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] : null;
    const same = (a: string, b: string) => (dialect === 'postgres' ? a === b : a.toLowerCase() === b.toLowerCase());
    const table = [...model.tables.values()].find((t) => same(t.bare, bare) && (schema ? same(t.schema, schema) : t.visible)) ?? null;
    return { table, end: i, foreign: !table && schema !== null };
}

/** Every table whose name appears in the text, wherever it appears. */
function mentioned(model: Model, text: string, dialect: SqlDialect): Table[] {
    const words = new Set(tokenize(text, dialect).filter(isName).map((t) => t.value.toLowerCase()));
    return [...model.tables.values()].filter((t) => words.has(t.bare.toLowerCase()));
}

const NOISE = new Set(['INTO', 'FROM', 'ONLY', 'TABLE', 'IGNORE', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK']);

/** The tables one statement writes itself. Throws for one it cannot tell. */
function targets(model: Model, s: StatementClassification, dialect: SqlDialect): Set<Table> {
    const { sql } = s;
    const tokens = tokenize(sql, dialect);
    const out = new Set<Table>();
    if (tokens.some((t) => t.value === EXECUTABLE_COMMENT)) throw new CannotUndo('LiteDB does not read what is inside a /*! comment.');
    const opaque = ['DO', 'CALL', 'EXECUTE', 'PRAGMA'].includes(s.verb);
    if (opaque) return new Set([...model.tables.values()].filter((t) => t.kind === 'table'));
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind !== 'word') continue;
        const previous = tokens[i - 1]?.value;
        const verb = t.value;
        if (!['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'COPY'].includes(verb)) continue;
        // FOR UPDATE, ON DELETE, DO UPDATE, replace(...), and MERGE's THEN.
        if (previous && ['FOR', 'ON', 'DO', 'KEY', 'THEN', 'OR', '.', ','].includes(previous)) continue;
        if (tokens[i + 1]?.value === '(' && verb !== 'INSERT') continue;
        let j = i + 1;
        if (tokens[j]?.value === 'OR') j += 2;
        while (tokens[j]?.kind === 'word' && NOISE.has(tokens[j].value)) j++;
        const many = verb === 'TRUNCATE' || (dialect === 'mysql' && (verb === 'UPDATE' || verb === 'DELETE'));
        if (many && verb !== 'TRUNCATE') {
            // UPDATE a JOIN b SET ..., DELETE a FROM a JOIN b: any of them may be written.
            const depth = t.depth;
            let end = j;
            while (end < tokens.length && !(tokens[end].depth === depth && ['SET', 'WHERE'].includes(tokens[end].value) && tokens[end].kind === 'word')) end++;
            let any = false;
            for (let k = j; k < end; k++) {
                const found = nameAt(model, sql, tokens, k, dialect);
                if (found.foreign && !any) throw new CannotUndo('It writes to another database than the one that is open.');
                if (found.table) {
                    out.add(found.table);
                    any = true;
                }
                k = Math.max(k, found.end);
            }
            if (!any) throw new CannotUndo('LiteDB could not tell which table it writes to.');
            continue;
        }
        for (;;) {
            const found = nameAt(model, sql, tokens, j, dialect);
            if (!found.table) throw new CannotUndo(found.foreign ? 'It writes to another database than the one that is open.' : 'LiteDB could not tell which table it writes to.');
            out.add(found.table);
            j = found.end + 1;
            if (!many || tokens[j]?.value !== ',') break;
            j++;
        }
    }
    if (!out.size && s.kind !== 'read') throw new CannotUndo('LiteDB could not tell which table it writes to.');
    return out;
}

/** Those, what their triggers, rules and views name, and what their foreign keys change. */
function reach(model: Model, start: Set<Table>, dialect: SqlDialect): Map<Table, 'target' | 'key' | 'trigger'> {
    const out = new Map<Table, 'target' | 'key' | 'trigger'>([...start].map((t) => [t, 'target' as const]));
    const queue = [...start];
    for (let t = queue.pop(); t; t = queue.pop()) {
        const more = (x: Table | undefined, how: 'key' | 'trigger') => {
            if (!x || out.has(x)) return;
            out.set(x, how);
            queue.push(x);
        };
        for (const fk of model.fks) if (fk.parent === t.id && fk.acts) more(model.tables.get(fk.child), out.get(t) === 'trigger' ? 'trigger' : 'key');
        // What a function called from there writes is found by name in it too, when it is a trigger's own.
        for (const trigger of t.triggers) for (const x of mentioned(model, trigger.body, dialect)) more(x, 'trigger');
        if (t.kind === 'view') for (const x of mentioned(model, t.body, dialect)) more(x, 'trigger');
    }
    return out;
}

// --- reading rows -------------------------------------------------------------------------

/** A column read as the SQL literal that writes it. */
function literalExpr(column: Column, dialect: SqlDialect): string {
    const c = quoteName(column.name, dialect);
    if (dialect === 'sqlite') return `quote(${c})`;
    if (dialect === 'postgres') return `quote_nullable(${c}::text)`;
    const value = /blob|binary|geometry|point|linestring|polygon|collection/.test(column.type)
        ? `CONCAT('X''', HEX(${c}), '''')`
        : column.type === 'bit'
          ? `CONCAT('b''', BIN(${c} + 0), '''')`
          : column.type === 'float'
            ? `CAST(${c} + 0e0 AS CHAR)`
            : /^(tinyint|smallint|mediumint|int|bigint|decimal|double|year)$/.test(column.type)
              ? `CAST(${c} AS CHAR)`
              : `QUOTE(CAST(${c} AS CHAR))`;
    return `IF(${c} IS NULL, 'NULL', ${value})`;
}

const sqlName = (t: Table, dialect: SqlDialect) =>
    t.visible && dialect !== 'postgres' ? quoteName(t.bare, dialect) : `${quoteName(t.schema, dialect)}.${quoteName(t.bare, dialect)}`;

function shapeOf(model: Model, t: Table, dialect: SqlDialect): TableShape {
    const columns = t.columns.filter((c) => !c.generated);
    const shape: TableShape = {
        name: sqlName(t, dialect),
        key: t.keys.find((k) => k.primary)?.columns ?? [],
        columns: columns.map((c) => c.name),
        exprs: columns.map((c) => literalExpr(c, dialect)),
        triggers: t.triggers.map((x) => ({ name: x.name, sql: x.sql })),
        parents: model.fks.filter((f) => f.child === t.id && f.parent !== t.id).flatMap((f) => (model.tables.has(f.parent) ? [sqlName(model.tables.get(f.parent) as Table, dialect)] : [])),
        children: model.fks
            .filter((f) => f.parent === t.id && f.acts && f.child !== t.id)
            .flatMap((f) => (model.tables.has(f.child) ? [{ table: sqlName(model.tables.get(f.child) as Table, dialect), columns: f.columns, refs: f.refs }] : [])),
        self: model.fks.filter((f) => f.child === t.id && f.parent === t.id).map((f) => ({ columns: f.columns, refs: f.refs })),
        ...(t.identity ? { identity: true } : {}),
    };
    // SQLite allows NULLs in a primary key that is not the rowid, so the rowid it is.
    const alias = shape.key.length === 1 && /^integer$/i.test(t.columns.find((c) => c.name === shape.key[0])?.type ?? '');
    if (dialect === 'sqlite' && !t.withoutRowid && !alias) {
        if (t.columns.some((c) => c.name.toLowerCase() === 'rowid')) {
            if (!shape.key.length) throw new CannotUndo(`${t.bare} has a column named rowid and no primary key to find its rows by.`);
        } else {
            shape.key = ['rowid'];
            shape.columns = ['rowid', ...shape.columns];
            shape.exprs = ['quote(rowid)', ...shape.exprs];
        }
    }
    return shape;
}

async function small(db: ImageSource, name: string): Promise<boolean> {
    const { rows } = await db.read(`SELECT COUNT(*) FROM (SELECT 1 FROM ${name} LIMIT ${UNDO_MAX_ROWS + 1}) AS litedb_n`);
    return Number(rows[0]?.[0]) <= UNDO_MAX_ROWS;
}

const top = (tokens: SqlToken[]) => tokens.filter((t) => t.depth === 0);

/** The tuples of an INSERT ... VALUES, as written. */
function tuples(sql: string, dialect: SqlDialect): { columns: string[] | null; rows: string[][]; end: number } | null {
    const tokens = tokenize(sql, dialect);
    const start = tokens.findIndex((t) => t.depth === 0 && t.kind === 'word' && (t.value === 'VALUES' || t.value === 'VALUE'));
    if (start === -1) return null;
    const groups = (from: number, to: number) => {
        const out: { items: string[]; last: number }[] = [];
        for (let i = from; i < to; i++) {
            if (tokens[i].value !== '(' || tokens[i].depth !== 0) {
                if (out.length && tokens[i].value !== ',') break;
                continue;
            }
            const items: string[] = [];
            let first = i + 1;
            for (i++; i < to; i++) {
                const close = tokens[i].value === ')' && tokens[i].depth === 0;
                if (!close && !(tokens[i].value === ',' && tokens[i].depth === 1)) continue;
                if (i > first) items.push(sql.slice(tokens[first].start, tokens[i - 1].end));
                first = i + 1;
                if (close) break;
            }
            out.push({ items, last: i });
        }
        return out;
    };
    const head = tokens.findIndex((t) => t.value === '(' && t.depth === 0);
    const list = head !== -1 && head < start ? groups(head, start)[0] : null;
    const bare = (c: string) => {
        const t = tokenize(c, dialect)[0];
        return t?.kind === 'ident' ? t.value : c.toLowerCase();
    };
    const rows = groups(start + 1, tokens.length);
    return { columns: list ? list.items.map(bare) : null, rows: rows.map((r) => r.items), end: rows[rows.length - 1]?.last ?? start };
}

const LITERAL = /^(-?\d+(\.\d+)?|'([^'\\]|'')*'|X'[0-9A-F]*')$/i;

/**
 * Where in a table too large to picture whole the statement writes, as a WHERE
 * that holds before and after it. Null when that cannot be told.
 */
async function narrow(db: ImageSource, t: Table, shape: TableShape, s: StatementClassification, imported?: { columns: string[]; rows: unknown[][] }): Promise<string | null> {
    const { dialect } = db;
    const tokens = tokenize(s.sql, dialect);
    const keyList = async (where: string) => {
        const key = shape.key.map((k) => shape.exprs[shape.columns.indexOf(k)]).join(', ');
        const { rows } = await db.read(`SELECT ${key} FROM ${shape.name} WHERE ${where} LIMIT ${UNDO_MAX_ROWS + 1}`);
        if (rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`It changes more than ${MAX} rows of ${t.bare}, too many to keep a copy of.`);
        return rows.length ? inList(shape.key, rows.map((r) => r.map(String)), dialect) : '1 = 0';
    };
    if (!shape.key.length) return null;

    if (s.verb === 'UPDATE' || s.verb === 'DELETE') {
        const words = top(tokens).filter((x) => x.kind === 'word').map((x) => x.value);
        const from = words.indexOf('FROM');
        const joined = words.includes('USING') || words.includes('JOIN') || (s.verb === 'UPDATE' && from !== -1) || top(tokens).some((x, i, all) => x.value === ',' && i < all.findIndex((y) => y.value === 'SET'));
        // With a LIMIT the rows it names are more than it changes, which does no harm.
        if (joined || !s.predicate) return null;
        // An alias in front of the WHERE is used inside it.
        const name = new RegExp(`^\\s*(?:UPDATE|DELETE\\s+FROM)\\s+(?:ONLY\\s+)?(.+?)\\s+(?:SET|WHERE)\\b`, 'is').exec(s.sql)?.[1] ?? '';
        const parts = tokenize(name, dialect);
        const alias = parts.length > 1 && isName(parts[parts.length - 1]) && parts[parts.length - 2].value !== '.' ? name.slice(parts[parts.length - 1].start) : null;
        const key = shape.key.map((k) => shape.exprs[shape.columns.indexOf(k)]).join(', ');
        const { rows } = await db.read(`SELECT ${key} FROM ${shape.name}${alias ? ` AS ${alias}` : ''} WHERE ${s.predicate} LIMIT ${UNDO_MAX_ROWS + 1}`);
        if (rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`It changes more than ${MAX} rows of ${t.bare}, too many to keep a copy of.`);
        // A row whose key changes would not be found again.
        const setsKey = s.verb === 'UPDATE' && tokens.some((x, i) => isName(x) && shape.key.some((k) => k.toLowerCase() === x.value.toLowerCase()) && tokens[i + 1]?.value === '=' && i < tokens.findIndex((y) => y.depth === 0 && y.value === 'WHERE'));
        if (setsKey) return null;
        return rows.length ? inList(shape.key, rows.map((r) => r.map(String)), dialect) : '1 = 0';
    }

    if (s.verb !== 'INSERT' && s.verb !== 'REPLACE') return null;
    const given = imported ? { columns: imported.columns, rows: imported.rows.map((r) => r.map((v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : q(String(v))))) } : tuples(s.sql, dialect);
    const upsert = s.verb === 'REPLACE' || tokens.some((x, i) => x.kind === 'word' && ((x.value === 'OR' && tokens[i + 1]?.value === 'REPLACE') || (x.value === 'ON' && ['CONFLICT', 'DUPLICATE'].includes(tokens[i + 1]?.value ?? ''))));
    const names = given?.columns ?? t.columns.filter((c) => !c.generated).map((c) => c.name);
    const position = (c: string) => names.findIndex((n) => n.toLowerCase() === c.toLowerCase());
    const parts: string[] = [];
    let newKeys = false;
    const primary = t.keys.find((k) => k.primary);
    for (const key of t.keys) {
        const indexes = key.columns.map(position);
        const isPk = key === primary;
        if (!isPk && !upsert) continue;
        const values = given?.rows.map((r) => indexes.map((i) => (i < 0 ? 'NULL' : (r[i] ?? 'NULL').trim())));
        if (!given || indexes.some((i) => i < 0)) {
            // Left to a default. A conflict is then only possible on a unique default.
            if (isPk) newKeys = true;
            else if (!given) return null;
            continue;
        }
        if (!values) return null;
        const auto = values.filter((v) => v.every((x) => /^(null|default)$/i.test(x)));
        const listed = values.filter((v) => !v.every((x) => /^(null|default)$/i.test(x)));
        if (listed.some((v) => v.some((x) => !LITERAL.test(x)))) return null;
        if (auto.length && isPk) newKeys = true;
        if (listed.length) {
            const unique = [...new Map(listed.map((v) => [v.join('\0'), v])).values()];
            if (unique.length > UNDO_MAX_ROWS) throw new CannotUndo(`It adds more than ${MAX} rows, too many to keep a copy of.`);
            parts.push(inList(key.columns, unique, dialect));
        }
    }
    const rowid = dialect === 'sqlite' && shape.key[0] === 'rowid';
    if (newKeys || rowid) {
        const column = shape.key[0];
        const type = rowid ? 'int' : (t.columns.find((c) => c.name === column)?.type ?? '');
        if (shape.key.length !== 1 || !/int/.test(typeWords(type))) return null;
        if (given && !rowid && given.rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`It adds more than ${MAX} rows, too many to keep a copy of.`);
        const name = rowid ? 'rowid' : quoteName(column, dialect);
        const max = str((await db.read(`SELECT MAX(${name}) FROM ${shape.name}`)).rows[0]?.[0]) || '0';
        if (!/^-?\d+$/.test(max)) return null;
        parts.push(`${name} > ${max}`);
    }
    if (!parts.length) return keyList('1 = 0');
    return parts.map((p) => `(${p})`).join(' OR ');
}

async function rowsImage(db: ImageSource, model: Model, statements: StatementClassification[], reached: Map<Table, 'target' | 'key' | 'trigger'>, imported?: { columns: string[]; rows: unknown[][] }): Promise<Image> {
    const { dialect } = db;
    const shapes: TableShape[] = [];
    const where = new Map<string, string | null>();
    const queries: string[] = [];
    for (const [t, how] of reached) {
        if (t.kind === 'view') continue;
        if (t.kind === 'virtual') throw new CannotUndo(`${t.bare} is a virtual table, whose rows LiteDB cannot put back.`);
        const shape = shapeOf(model, t, dialect);
        let only: string | null = null;
        if (!(await small(db, shape.name))) {
            const mine = statements.length === 1 && how === 'target' ? await narrow(db, t, shape, statements[0], imported) : null;
            only = mine;
            if (how === 'key') {
                // What refers to the rows its parent loses: no more than those can go along.
                const parts: string[] = [];
                for (const fk of model.fks.filter((f) => f.child === t.id && f.acts && f.parent !== t.id)) {
                    const parent = model.tables.get(fk.parent);
                    if (!parent || !reached.has(parent)) continue;
                    // An INSERT loses no row of its parent, unless it replaces one.
                    if (statements.every((s) => s.verb === 'INSERT' && !tokenize(s.sql, dialect).some((x) => x.kind === 'word' && ['REPLACE', 'UPDATE'].includes(x.value)))) continue;
                    const pWhere = where.get(parent.id);
                    const refs = fk.refs.map((r) => quoteName(r, dialect)).join(', ');
                    const from = `SELECT ${refs} FROM ${sqlName(parent, dialect)}${pWhere ? ` WHERE ${pWhere}` : ''}`;
                    const cols = fk.columns.map((c) => quoteName(c, dialect)).join(', ');
                    parts.push(fk.columns.length === 1 ? `${cols} IN (${from})` : `(${cols}) IN (${from})`);
                }
                if (!parts.length) only = '1 = 0';
                else if (shape.key.length) {
                    const key = shape.key.map((k) => shape.exprs[shape.columns.indexOf(k)]).join(', ');
                    const { rows } = await db.read(`SELECT ${key} FROM ${shape.name} WHERE ${parts.join(' OR ')} LIMIT ${UNDO_MAX_ROWS + 1}`);
                    if (rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`It may also change more than ${MAX} rows of ${t.bare}, too many to keep a copy of.`);
                    only = rows.length ? inList(shape.key, rows.map((r) => r.map(String)), dialect) : '1 = 0';
                }
            }
            if (only === null) throw new CannotUndo(`${TOO_MANY}${t.bare}, too many to keep a copy of.`);
        }
        where.set(t.id, only);
        shapes.push(shape);
        queries.push(`SELECT ${shape.exprs.join(', ')} FROM ${shape.name}${only ? ` WHERE ${only}` : ''} LIMIT ${UNDO_MAX_ROWS * 2}`);
    }
    return {
        queries,
        look: async () => {
            const out: unknown[][][] = [];
            for (const sql of queries) out.push((await db.read(sql)).rows);
            return out;
        },
        compare: async (before, after) => {
            const a = before as unknown[][][];
            const b = after as unknown[][][];
            const tables = shapes.map((shape, i) => {
                const text = (rows: unknown[][]): Row[] => rows.map((r) => r.map(String));
                if (a[i].length > UNDO_MAX_ROWS || b[i].length > UNDO_MAX_ROWS) throw new CannotUndo(`It changed more than ${MAX} rows, too many to keep a copy of.`);
                return diffRows(shape, text(a[i]), text(b[i]));
            });
            const changed = tables.filter((t) => !isEmpty(t));
            if (changed.reduce((n, t) => n + t.added.length + t.removed.length + t.changed.length, 0) > UNDO_MAX_ROWS) {
                throw new CannotUndo(`It changed more than ${MAX} rows, too many to keep a copy of.`);
            }
            return changed.length ? { tables: changed } : null;
        },
    };
}

// --- DDL ------------------------------------------------------------------------------------

/** Reads of every row of a table as literals, or a reason. */
async function allRows(db: ImageSource, shape: TableShape): Promise<Row[]> {
    const { rows } = await db.read(`SELECT ${shape.exprs.join(', ')} FROM ${shape.name} LIMIT ${UNDO_MAX_ROWS + 1}`);
    if (rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`${shape.name} holds more than ${MAX} rows, too many to keep a copy of.`);
    return rows.map((r) => r.map(String));
}

const insertAll = (name: string, columns: string[], rows: Row[], dialect: SqlDialect, override = '') => {
    const out: string[] = [];
    const cols = columns.map((c) => (dialect === 'sqlite' && c === 'rowid' ? c : quoteName(c, dialect))).join(', ');
    for (let i = 0; i < rows.length; i += 200) out.push(`INSERT INTO ${name} (${cols})${override} VALUES ${rows.slice(i, i + 200).map((r) => `(${r.join(', ')})`).join(', ')}`);
    return out;
};

/** The rows of a table as one answer, to tell whether any has changed. */
async function rowsGuard(db: ImageSource, shape: TableShape): Promise<{ sql: string; answer: string }> {
    const all = shape.exprs.join(', ');
    const sql =
        db.dialect === 'postgres'
            ? `SELECT COUNT(*), md5(string_agg(h, '' ORDER BY h)) FROM (SELECT md5(concat_ws(',', ${all || "''"})) AS h FROM ${shape.name}) AS litedb_rows`
            : db.dialect === 'mysql'
              ? `SELECT COUNT(*), COALESCE(SUM(CRC32(CONCAT_WS(',', ${all || "''"}))), 0) FROM ${shape.name}`
              : `SELECT ${all || '1'} FROM ${shape.name} LIMIT ${UNDO_MAX_ROWS + 1}`;
    return { sql, answer: answerOf((await db.read(sql)).rows) };
}

interface Master {
    type: string;
    name: string;
    table: string;
    sql: string;
}

async function sqliteSchema(db: ImageSource, statements: StatementClassification[]): Promise<Image> {
    const master = async (): Promise<Master[]> =>
        (await db.read(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid`)).rows
            .map((r) => ({ type: str(r[0]), name: str(r[1]), table: str(r[2]), sql: str(r[3]) }))
            .filter((m) => !/^sqlite_/i.test(m.name));
    const first = await loadModel(db);
    const text = statements.map((s) => s.sql).join('\n');
    const named = mentioned(first, text, 'sqlite').filter((t) => t.kind !== 'view');
    const oneTable = statements.length === 1 ? statements[0].sql : '';
    const rename = /^\s*ALTER\s+TABLE\b[\s\S]*\bRENAME\b/i.test(oneTable);
    const dropping = /\bDROP\b/i.test(text);
    // What a dropped table's foreign keys take along.
    const along = dropping ? [...reach(first, new Set(named), 'sqlite').keys()].filter((t) => t.kind === 'table') : named;
    const addedColumn = /^\s*ALTER\s+TABLE\b/i.test(oneTable) && tokenize(oneTable, 'sqlite').some((t) => t.depth === 0 && t.value === 'ADD');
    const touched = rename || addedColumn ? [] : [...new Set([...named, ...along])];
    // An index, trigger or view is only a definition: no rows are needed for it.
    const rowsMatter = /\b(ALTER|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(text) || /\bDROP\s+TABLE\b/i.test(text);
    const look = async () => {
        const model = await loadModel(db);
        const objects = await master();
        const rows = new Map<string, Row[]>();
        if (rowsMatter) {
            for (const t of touched) {
                const now = model.tables.get(t.id);
                if (!now) continue;
                if (now.kind === 'virtual') throw new CannotUndo(`${t.bare} is a virtual table, which LiteDB cannot rebuild.`);
                rows.set(t.id, await allRows(db, shapeOf(model, now, 'sqlite')));
            }
        }
        return { model, objects, rows };
    };
    type Look = Awaited<ReturnType<typeof look>>;
    return {
        queries: [],
        look,
        compare: async (b, a) => {
            const before = b as Look;
            const after = a as Look;
            const name = (o: Master) => `${o.type} ${o.name.toLowerCase()}`;
            const was = new Map(before.objects.map((o) => [name(o), o]));
            const is = new Map(after.objects.map((o) => [name(o), o]));
            const gone = before.objects.filter((o) => is.get(name(o))?.sql !== o.sql);
            const made = after.objects.filter((o) => was.get(name(o))?.sql !== o.sql);
            const tables = [];
            for (const t of touched) {
                const x = before.model.tables.get(t.id);
                const y = after.model.tables.get(t.id);
                if (!x || !y || x.body !== y.body) continue;
                const d = diffRows(shapeOf(after.model, y, 'sqlite'), before.rows.get(t.id) ?? [], after.rows.get(t.id) ?? []);
                if (!isEmpty(d)) tables.push(d);
            }
            if (!gone.length && !made.length) return tables.length ? { tables } : null;
            const ident = (n: string) => quoteName(n, 'sqlite');
            const about = [...new Set([...gone, ...made].map((o) => o.name.toLowerCase()))];
            const guards: SchemaChange['guards'] = [];
            const schemaSql = `SELECT type, name, sql FROM sqlite_master WHERE lower(name) IN (${about.map(q).join(', ')}) AND sql IS NOT NULL ORDER BY type, name`;
            guards.push({ sql: schemaSql, answer: answerOf((await db.read(schemaSql)).rows) });

            if (rename) {
                const back = renameBack(oneTable, 'sqlite');
                if (!back) throw new CannotUndo('LiteDB could not read what it renamed.');
                return { tables: [], schema: { statements: [back.sql], guards, summary: back.summary } };
            }
            if (addedColumn) {
                const t = after.model.tables.get(named[0]?.id ?? '');
                const old = before.model.tables.get(named[0]?.id ?? '');
                const column = t?.columns.find((c) => !old?.columns.some((x) => x.name === c.name));
                if (!t || !column) throw new CannotUndo('LiteDB could not read which column it added.');
                const c = ident(column.name);
                const filled = str((await db.read(`SELECT quote(${c}) FROM ${sqlName(t, 'sqlite')} LIMIT 1`)).rows[0]?.[0]) || 'NULL';
                // Dropping it loses nothing while every row still holds what it was added with.
                if (!column.generated) guards.push({ sql: `SELECT COUNT(*) FROM ${sqlName(t, 'sqlite')} WHERE ${c} IS NOT ${filled}`, answer: '0' });
                return { tables: [], schema: { statements: [`ALTER TABLE ${sqlName(t, 'sqlite')} DROP COLUMN ${c}`], guards, summary: `Drops column ${column.name} of ${t.bare}` } };
            }
            const goneTables = gone.filter((o) => o.type === 'table');
            const madeTables = made.filter((o) => o.type === 'table');
            if ([...goneTables, ...madeTables].some((o) => /^\s*CREATE\s+VIRTUAL/i.test(o.sql))) throw new CannotUndo('A virtual table cannot be rebuilt.');
            const statementsBack: string[] = [];
            const rebuilt = new Set([...goneTables, ...madeTables].map((o) => o.name.toLowerCase()));
            for (const o of [...made].reverse()) {
                if (o.type !== 'table' && !rebuilt.has(o.table.toLowerCase())) statementsBack.push(`DROP ${o.type.toUpperCase()} ${ident(o.name)}`);
            }
            for (const o of madeTables) {
                const t = [...after.model.tables.values()].find((x) => x.bare === o.name);
                if (t) guards.push(await rowsGuard(db, shapeOf(after.model, t, 'sqlite')));
            }
            // Triggers name their tables when a table is dropped or renamed; views do not mind.
            const own = after.objects.filter((o) => (o.type === 'trigger' || o.type === 'index') && rebuilt.has(o.table.toLowerCase()) && madeTables.some((m) => m.name.toLowerCase() === o.table.toLowerCase()));
            for (const o of madeTables) statementsBack.push(`DROP TABLE ${ident(o.name)}`);
            for (const o of goneTables) {
                statementsBack.push(o.sql);
                const t = [...before.model.tables.values()].find((x) => x.bare === o.name);
                const rows = t && before.rows.get(t.id);
                if (!t || !rows) throw new CannotUndo(`The rows of ${o.name} were not saved.`);
                const shape = shapeOf(before.model, t, 'sqlite');
                statementsBack.push(...insertAll(shape.name, shape.columns, rows, 'sqlite'));
            }
            const again = before.objects.filter((o) => o.type !== 'table' && (gone.includes(o) || (goneTables.some((g) => g.name.toLowerCase() === o.table.toLowerCase()) && !own.every((x) => x.name !== o.name || x.sql !== o.sql)) ));
            for (const o of again) statementsBack.push(o.sql);
            return { tables, schema: { statements: statementsBack, guards, foreignKeysOff: rebuilt.size > 0, summary: summarise(gone.map((o) => [o.type, o.name]), made.map((o) => [o.type, o.name])) } };
        },
    };
}

/** "brings back table a, drops index b" from what went and what came. */
function summarise(gone: [string, string][], made: [string, string][]): string {
    const key = ([t, n]: [string, string]) => `${t} ${n}`;
    const went = new Set(gone.map(key));
    const came = new Set(made.map(key));
    const list = (label: string, names: string[]) => (names.length ? `${label} ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}` : '');
    const text = [
        list('rebuilds', [...went].filter((n) => !came.has(n))),
        list('drops', [...came].filter((n) => !went.has(n))),
        list('puts back the old', [...went].filter((n) => came.has(n))),
    ]
        .filter(Boolean)
        .join('; ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The ALTER TABLE that reverses `ALTER TABLE ... RENAME`. */
function renameBack(sql: string, dialect: SqlDialect): { sql: string; summary: string } | null {
    const tokens = tokenize(sql, dialect);
    const at = tokens.findIndex((t) => t.depth === 0 && t.value === 'RENAME');
    let i = tokens[1]?.value === 'TABLE' ? 2 : -1;
    if (i < 0 || at < 0) return null;
    if (tokens[i]?.value === 'IF') i += 2;
    const table = sql.slice(tokens[i].start, tokens[at - 1].end);
    const rest = tokens.slice(at + 1);
    const name = (t: SqlToken) => sql.slice(t.start, t.end);
    const to = rest.findIndex((t) => t.value === 'TO');
    if (to === 0 && rest.length === 2) {
        const dot = /^(.*\.)?([^.]+)$/s.exec(table);
        return { sql: `ALTER TABLE ${dot?.[1] ?? ''}${name(rest[1])} RENAME TO ${dot?.[2] ?? table}`, summary: `Renames ${name(rest[1])} back to ${table}` };
    }
    const column = rest[0]?.value === 'COLUMN' ? rest.slice(1) : rest;
    if (column.length !== 3 || column[1].value !== 'TO') return null;
    return { sql: `ALTER TABLE ${table} RENAME COLUMN ${name(column[2])} TO ${name(column[0])}`, summary: `Renames column ${name(column[2])} of ${table} back to ${name(column[0])}` };
}

interface PgColumn {
    num: number;
    name: string;
    type: string;
    notNull: boolean;
    def: string;
    identity: string;
    generated: boolean;
}

interface PgObject {
    kind: string;
    oid: string;
    /** As SQL, for DROP. */
    name: string;
    /** The table it belongs to, when it has one. */
    owner: string;
    def: string;
    extra: string;
}

interface PgLook {
    objects: Map<string, PgObject>;
    columns: Map<string, PgColumn[]>;
    model: Model;
    rows: Map<string, Row[]>;
}

async function pgLook(db: ImageSource): Promise<Omit<PgLook, 'rows'>> {
    const objects = new Map<string, PgObject>();
    const user = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;
    const full = (n: string, c: string) => `quote_ident(${n}) || '.' || quote_ident(${c})`;
    const sql = [
        `SELECT 'schema', n.oid::text, quote_ident(n.nspname), '', '', '' FROM pg_namespace n WHERE ${user}`,
        `SELECT 'table', c.oid::text, ${full('n.nspname', 'c.relname')}, '', c.relkind::text, coalesce(c.relacl::text, '') || c.relrowsecurity::text || coalesce((SELECT string_agg(polname, ',') FROM pg_policy WHERE polrelid = c.oid), '') || CASE WHEN c.relispartition OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhparent = c.oid OR inhrelid = c.oid) THEN 'part' ELSE '' END
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'f') AND ${user}`,
        `SELECT CASE c.relkind WHEN 'v' THEN 'view' ELSE 'materialized view' END, c.oid::text, ${full('n.nspname', 'c.relname')}, '', pg_get_viewdef(c.oid), coalesce(c.relacl::text, '') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND ${user}`,
        `SELECT 'sequence', c.oid::text, ${full('n.nspname', 'c.relname')}, coalesce((SELECT d.refobjid::text FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' LIMIT 1), ''),
         'AS ' || format_type(s.seqtypid, NULL) || ' INCREMENT ' || s.seqincrement || ' MINVALUE ' || s.seqmin || ' MAXVALUE ' || s.seqmax || ' START ' || s.seqstart || CASE WHEN s.seqcycle THEN ' CYCLE' ELSE '' END,
         coalesce((SELECT quote_ident(a.attname) FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' LIMIT 1), '')
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_sequence s ON s.seqrelid = c.oid
         WHERE ${user} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'i')`,
        `SELECT 'constraint', k.oid::text, quote_ident(k.conname), k.conrelid::text, pg_get_constraintdef(k.oid), k.contype::text FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE k.contype IN ('p', 'u', 'c', 'f', 'x') AND k.conislocal AND ${user}`,
        `SELECT 'index', c.oid::text, ${full('n.nspname', 'c.relname')}, x.indrelid::text, pg_get_indexdef(c.oid), '' FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = c.oid AND k.contype IN ('p', 'u', 'x'))`,
        `SELECT 'trigger', t.oid::text, quote_ident(t.tgname), t.tgrelid::text, pg_get_triggerdef(t.oid), t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${user}`,
        `SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END, p.oid::text, ${full('n.nspname', 'p.proname')} || '(' || pg_get_function_identity_arguments(p.oid) || ')', '', pg_get_functiondef(p.oid), coalesce(p.proacl::text, '') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prokind IN ('f', 'p') AND ${user} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
        `SELECT CASE t.typtype WHEN 'e' THEN 'type' ELSE 'domain' END, t.oid::text, ${full('n.nspname', 't.typname')}, '', coalesce((SELECT 'ENUM (' || string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder) || ')' FROM pg_enum e WHERE e.enumtypid = t.oid), format_type(t.typbasetype, t.typtypmod)), '' FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype IN ('e', 'd') AND ${user}`,
        `SELECT 'extension', oid::text, quote_ident(extname), '', extversion, '' FROM pg_extension`,
        // Roles, databases, casts and the rest are not read: a change to one shows no difference and is refused.
    ];
    for (const r of (await db.read(sql.join(' UNION ALL '))).rows) {
        const o = { kind: str(r[0]), oid: str(r[1]), name: str(r[2]), owner: str(r[3]), def: str(r[4]), extra: str(r[5]) };
        objects.set(`${o.kind === 'function' || o.kind === 'procedure' ? 'routine' : o.kind} ${o.oid}`, o);
    }
    const columns = new Map<string, PgColumn[]>();
    for (const r of (
        await db.read(
            `SELECT a.attrelid::text, a.attnum::int, quote_ident(a.attname), format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN ' COLLATE ' || a.attcollation::regcollation::text ELSE '' END, a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attidentity::text, a.attgenerated <> ''
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${user} ORDER BY a.attrelid, a.attnum`,
        )
    ).rows) {
        const list = columns.get(str(r[0])) ?? [];
        list.push({ num: Number(r[1]), name: str(r[2]), type: str(r[3]), notNull: yes(r[4]), def: str(r[5]), identity: str(r[6]), generated: yes(r[7]) });
        columns.set(str(r[0]), list);
    }
    return { objects, columns, model: await loadModel(db) };
}

const pgColumn = (c: PgColumn, notNull = c.notNull) =>
    `${c.name} ${c.type}${c.generated ? ` GENERATED ALWAYS AS (${c.def}) STORED` : c.identity ? ` GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY` : c.def ? ` DEFAULT ${c.def}` : ''}${notNull ? ' NOT NULL' : ''}`;

async function postgresSchema(db: ImageSource, statements: StatementClassification[]): Promise<Image> {
    const text = statements.map((s) => s.sql).join('\n');
    const first = await loadModel(db);
    // An index, a view, a trigger or a function is only a definition; the rest may take rows.
    const single = statements.length === 1;
    const opaque = statements.some((s) => OPAQUE.has(s.verb));
    const rowsMatter = opaque || /\b(DROP|ALTER|INSERT|UPDATE|DELETE|TRUNCATE|MERGE)\b/i.test(text) && !(single && /^\s*(DROP|ALTER)\s+(INDEX|VIEW|TRIGGER|FUNCTION|PROCEDURE|SEQUENCE)\b(?![\s\S]*\bCASCADE\b)/i.test(text));
    const adds = single && /^\s*ALTER\s+TABLE\b/i.test(text) && !/\b(DROP\s+(COLUMN|EXPRESSION|IF)|TYPE|INSERT|UPDATE|DELETE)\b/i.test(text) && !/\bDROP\s+(?!CONSTRAINT|NOT|DEFAULT)/i.test(text);
    const words = new Set(tokenize(text, 'postgres').filter(isName).map((t) => t.value.toLowerCase()));
    const named = mentioned(first, text, 'postgres');
    const schemas = /\bSCHEMA\b/i.test(text) ? [...first.tables.values()].filter((t) => words.has(t.schema.toLowerCase())) : [];
    const touched = rowsMatter && !adds ? [...reach(first, new Set(opaque ? first.tables.values() : [...named, ...schemas]), 'postgres').keys()].filter((t) => t.kind === 'table') : [];
    const sequences = /\bDROP\b/i.test(text);
    const look = async (): Promise<PgLook & { seq: Map<string, string> }> => {
        const now = await pgLook(db);
        const rows = new Map<string, Row[]>();
        for (const t of touched) {
            const table = now.model.tables.get(t.id);
            if (table) rows.set(t.id, await allRows(db, shapeOf(now.model, table, 'postgres')));
        }
        const seq = new Map<string, string>();
        if (sequences) for (const r of (await db.read(`SELECT c.oid::text, coalesce(pg_sequence_last_value(c.oid)::text, '') FROM pg_class c JOIN pg_sequence s ON s.seqrelid = c.oid`)).rows) seq.set(str(r[0]), str(r[1]));
        return { ...now, rows, seq };
    };
    type Look = Awaited<ReturnType<typeof look>>;
    const tableOf = (look_: PgLook, name: string) => [...look_.model.tables.values()].find((t) => sqlName(t, 'postgres').replace(/"/g, '') === name.replace(/"/g, ''));
    return {
        queries: [],
        look,
        compare: async (b, a) => {
            const x = b as Look;
            const y = a as Look;
            const gone = [...x.objects].filter(([id]) => !y.objects.has(id));
            const made = [...y.objects].filter(([id]) => !x.objects.has(id));
            const kept = [...x.objects].filter(([id]) => y.objects.has(id)).map(([id, o]) => [o, y.objects.get(id) as PgObject] as const);
            const isMade = (oid: string) => made.some(([, o]) => o.oid === oid);
            const nameOf = (l: PgLook, oid: string) => l.objects.get(`table ${oid}`)?.name ?? '';
            const drop: string[] = [];
            const early: string[] = [];
            const create: string[] = [];
            const late: string[] = [];
            const views: string[] = [];
            const guards: SchemaChange['guards'] = [];
            const changedNames: [string, string][] = [];
            const label = (o: PgObject): [string, string] => [o.kind, o.name.replace(/"/g, '').replace(/^public\./, '')];
            for (const [, o] of [...gone, ...made]) {
                if (['extension', 'domain'].includes(o.kind)) throw new CannotUndo(`Undo does not cover a change to ${o.kind === 'extension' ? 'an extension' : 'a domain'}.`);
            }

            // What is new goes: dependents first, then what they depend on.
            const order = ['trigger', 'view', 'materialized view', 'constraint', 'index', 'table', 'function', 'procedure', 'sequence', 'type', 'schema'];
            for (const kind of order) {
                for (const [, o] of made.filter(([, m]) => m.kind === kind).sort(([, m], [, n]) => Number(n.oid) - Number(m.oid))) {
                    if (o.owner && isMade(o.owner)) continue;
                    const on = y.objects.get(`table ${o.owner}`)?.name;
                    if (kind === 'trigger') {
                        const view = y.objects.get(`view ${o.owner}`)?.name;
                        drop.push(`DROP TRIGGER ${o.name} ON ${on ?? view}`);
                    } else if (kind === 'constraint') drop.push(`ALTER TABLE ${on} DROP CONSTRAINT ${o.name}`);
                    else if (kind === 'sequence' && o.owner) continue;
                    else {
                        if (kind === 'table') {
                            const t = tableOf(y, o.name);
                            if (t) guards.push(await rowsGuard(db, shapeOf(y.model, t, 'postgres')));
                        }
                        drop.push(`DROP ${kind.toUpperCase()} ${o.name}`);
                    }
                }
            }

            // Changed in place. Names first, so everything after can use the old ones.
            const renames: string[] = [];
            const tables = [];
            const bare = (n: string) => /("(?:[^"]|"")*"|[^."]+)$/.exec(n)?.[1] ?? n;
            for (const [o, n] of kept) {
                if (o.kind === 'extension') continue;
                if (o.name !== n.name && !['function', 'procedure'].includes(o.kind)) {
                    changedNames.push(label(o));
                    if (o.kind === 'constraint') renames.push(`ALTER TABLE ${nameOf(x, o.owner)} RENAME CONSTRAINT ${n.name} TO ${o.name}`);
                    else if (o.kind === 'schema') renames.unshift(`ALTER SCHEMA ${n.name} RENAME TO ${o.name}`);
                    else if (o.kind === 'trigger') renames.push(`ALTER TRIGGER ${n.name} ON ${nameOf(x, o.owner)} RENAME TO ${o.name}`);
                    else if (o.name.slice(0, -bare(o.name).length) !== n.name.slice(0, -bare(n.name).length)) {
                        if (![...kept].some(([s, t]) => s.kind === 'schema' && s.name !== t.name)) throw new CannotUndo('Moving an object to another schema cannot be undone.');
                    } else renames.push(`ALTER ${o.kind.toUpperCase()} ${n.name} RENAME TO ${bare(o.name)}`);
                }
                if (['function', 'procedure', 'view', 'materialized view', 'index', 'constraint', 'trigger'].includes(o.kind) && o.def !== n.def) {
                    const renamed = [...kept].some(([s, t]) => s.name !== t.name) || [...x.columns].some(([oid, list]) => list.some((c) => (y.columns.get(oid) ?? []).some((d) => d.num === c.num && d.name !== c.name)));
                    // Postgres rewrites the text of what refers to a renamed thing; renaming back does it again.
                    if (renamed && o.kind !== 'function' && o.kind !== 'procedure') continue;
                    changedNames.push(label(o));
                    if (o.kind === 'function' || o.kind === 'procedure') late.push(o.def);
                    else if (o.kind === 'view') {
                        if (o.name !== n.name) throw new CannotUndo('A view renamed and redefined in one go cannot be undone.');
                        drop.push(`DROP VIEW ${o.name}`);
                        views.push(`CREATE VIEW ${o.name} AS ${o.def}`);
                    } else if (['index', 'constraint', 'trigger'].includes(o.kind) && statements.length) {
                        // Follows from a column's type; changing that back changes it back.
                        continue;
                    } else throw new CannotUndo(`A redefined ${o.kind} cannot be undone.`);
                }
                if (o.kind === 'type' && o.def !== n.def) throw new CannotUndo('Postgres cannot take a value out of an enum again.');
                if (o.kind === 'sequence' && o.def !== n.def) {
                    changedNames.push(label(o));
                    late.push(`ALTER SEQUENCE ${o.name} ${o.def}${/ CYCLE$/.test(o.def) ? '' : ' NO CYCLE'}`);
                }
                if (o.extra !== n.extra && !['sequence', 'trigger'].includes(o.kind)) throw new CannotUndo('Changes to permissions and row security cannot be undone.');
                if (o.kind === 'trigger' && o.extra !== n.extra) {
                    changedNames.push(label(o));
                    late.push(`ALTER TABLE ${nameOf(x, o.owner)} ${o.extra === 'D' ? 'DISABLE' : o.extra === 'A' ? 'ENABLE ALWAYS' : o.extra === 'R' ? 'ENABLE REPLICA' : 'ENABLE'} TRIGGER ${o.name}`);
                }
                if (o.kind !== 'table') continue;

                // Columns, matched by number, which a rename keeps.
                const was = x.columns.get(o.oid) ?? [];
                const is = y.columns.get(o.oid) ?? [];
                const t = tableOf(x, o.name);
                const tNow = tableOf(y, n.name);
                const fill = new Set<string>();
                let data = false;
                let columnsChanged = false;
                for (const c of was) {
                    const d = is.find((z) => z.num === c.num);
                    if (d && d.name !== c.name) {
                        renames.push(`ALTER TABLE ${o.name} RENAME COLUMN ${d.name} TO ${c.name}`);
                        columnsChanged = true;
                    }
                    if (!d) {
                        columnsChanged = data = true;
                        early.push(`ALTER TABLE ${o.name} ADD COLUMN ${pgColumn(c, false)}`);
                        if (!c.generated) fill.add(c.name);
                        if (c.notNull) late.push(`ALTER TABLE ${o.name} ALTER COLUMN ${c.name} SET NOT NULL`);
                        continue;
                    }
                    // Renaming a column rewrites what refers to it, and renaming it back does so again.
                    const renamedHere = was.some((z) => is.some((w) => w.num === z.num && w.name !== z.name));
                    if (c.generated && d.generated && renamedHere && c.type === d.type) continue;
                    if (c.generated !== d.generated || (c.generated && c.def !== d.def)) throw new CannotUndo('A changed generated column cannot be undone.');
                    if (c.identity !== d.identity) throw new CannotUndo('A changed identity column cannot be undone.');
                    const alter = `ALTER TABLE ${o.name} ALTER COLUMN ${c.name}`;
                    if (c.type !== d.type) {
                        columnsChanged = data = true;
                        if (d.def) early.push(`${alter} DROP DEFAULT`);
                        early.push(`${alter} TYPE ${c.type} USING ${c.name}::text::${c.type.replace(/ COLLATE .*$/, '')}`);
                        fill.add(c.name);
                    }
                    if (c.def !== d.def || c.type !== d.type) {
                        if (c.def !== d.def) columnsChanged = true;
                        late.push(c.def ? `${alter} SET DEFAULT ${c.def}` : `${alter} DROP DEFAULT`);
                    }
                    if (c.notNull !== d.notNull) {
                        columnsChanged = true;
                        late.push(`${alter} ${c.notNull ? 'SET' : 'DROP'} NOT NULL`);
                    }
                }
                for (const d of is.filter((z) => !was.some((c) => c.num === z.num))) {
                    columnsChanged = true;
                    drop.push(`ALTER TABLE ${o.name} DROP COLUMN ${d.name}`);
                    const column = tNow?.columns.find((z) => d.name.replace(/""/g, '"').replace(/^"|"$/g, '') === z.name);
                    if (tNow && column && !column.generated) {
                        const sql = `SELECT md5(string_agg(v, ',' ORDER BY v)) FROM (SELECT ${literalExpr(column, 'postgres')} AS v FROM ${n.name} WHERE ${d.name} IS NOT NULL) AS litedb_rows`;
                        guards.push({ sql, answer: answerOf((await db.read(sql)).rows) });
                    }
                }
                if (columnsChanged) changedNames.push(label(o));
                if (t && tNow && !columnsChanged && x.rows.has(t.id) && y.rows.has(tNow.id)) {
                    const d = diffRows(shapeOf(y.model, tNow, 'postgres'), x.rows.get(t.id) ?? [], y.rows.get(tNow.id) ?? []);
                    if (!isEmpty(d)) tables.push(d);
                }
                if (!data || !t || !tNow) continue;
                const before = x.rows.get(t.id);
                if (!before) throw new CannotUndo(`The rows of ${t.bare} were not saved.`);
                const shape = shapeOf(x.model, t, 'postgres');
                guards.push(await rowsGuard(db, shapeOf(y.model, tNow, 'postgres')));
                const plain = (c: string) => c.replace(/^"|"$/g, '').replace(/""/g, '"');
                const cols = [...fill].map((c) => shape.columns.indexOf(plain(c)));
                if (!before.length || !cols.length) continue;
                const keyDropped = shape.key.some((k) => [...fill].some((c) => plain(c) === k && !is.some((z) => z.name === c)));
                const set = (row: Row) => cols.map((i) => `${quoteName(shape.columns[i], 'postgres')} = ${row[i]}`).join(', ');
                if (shape.key.length && !keyDropped) {
                    for (const row of before) early.push(`UPDATE ${shape.name} SET ${set(row)} WHERE ${shape.key.map((k) => `${quoteName(k, 'postgres')} = ${row[shape.columns.indexOf(k)]}`).join(' AND ')}`);
                } else {
                    // No key to match the rows by: all of them again, as they were.
                    early.push(`DELETE FROM ${shape.name}`, ...insertAll(shape.name, shape.columns, before, 'postgres', shape.identity ? ' OVERRIDING SYSTEM VALUE' : ''));
                }
            }

            // What went comes back: what others depend on first.
            for (const [, o] of gone.filter(([, g]) => g.kind === 'schema')) create.push(`CREATE SCHEMA ${o.name}`);
            for (const [, o] of gone.filter(([, g]) => g.kind === 'type')) create.push(`CREATE TYPE ${o.name} AS ${o.def}`);
            for (const [, o] of gone.filter(([, g]) => g.kind === 'sequence')) {
                create.push(`CREATE SEQUENCE ${o.name} ${o.def}`);
                if (x.seq.get(o.oid)) create.push(`SELECT setval(${q(o.name)}, ${x.seq.get(o.oid)})`);
                if (o.owner) late.push(`ALTER SEQUENCE ${o.name} OWNED BY ${nameOf(x, o.owner)}.${o.extra}`);
            }
            const routines = gone.filter(([, g]) => g.kind === 'function' || g.kind === 'procedure');
            if (routines.length) create.push('SET LOCAL check_function_bodies = off', ...routines.map(([, o]) => o.def));
            let partial: string | undefined;
            const goneTables = gone.filter(([, g]) => g.kind === 'table');
            for (const [, o] of goneTables) {
                if (o.def !== 'r' || o.extra.endsWith('part')) throw new CannotUndo('A dropped partitioned, inherited or foreign table cannot be rebuilt.');
                if (o.extra !== 'false') partial = 'Permissions and row security policies of a dropped table are not put back.';
                const columns = x.columns.get(o.oid) ?? [];
                create.push(`CREATE TABLE ${o.name} (${columns.map((c) => pgColumn(c)).join(', ')})`);
                const t = tableOf(x, o.name);
                const rows = t && x.rows.get(t.id);
                if (!t || !rows) throw new CannotUndo(`The rows of ${o.name} were not saved.`);
                const shape = shapeOf(x.model, t, 'postgres');
                if (shape.columns.length) create.push(...insertAll(shape.name, shape.columns, rows, 'postgres', shape.identity ? ' OVERRIDING SYSTEM VALUE' : ''));
                for (const c of columns.filter((z) => z.identity)) {
                    create.push(`SELECT setval(pg_get_serial_sequence(${q(o.name)}, ${q(c.name.replace(/^"|"$/g, '').replace(/""/g, '"'))}), coalesce((SELECT max(${c.name}) FROM ${o.name}), 0) + 1, false)`);
                }
            }
            const part = (kind: string, test: (o: PgObject) => boolean) => gone.filter(([, g]) => g.kind === kind && test(g)).sort(([, m], [, n]) => Number(m.oid) - Number(n.oid));
            for (const fk of [false, true]) {
                for (const [, o] of part('constraint', (g) => (g.extra === 'f') === fk)) create.push(`ALTER TABLE ${nameOf(x, o.owner)} ADD CONSTRAINT ${o.name} ${o.def}`);
            }
            for (const [, o] of part('index', () => true)) create.push(o.def);
            const goneViews = [...part('view', () => true), ...part('materialized view', () => true)];
            for (const [, o] of goneViews.sort(([, m], [, n]) => Number(m.oid) - Number(n.oid))) views.push(`CREATE ${o.kind.toUpperCase()} ${o.name} AS ${o.def}`);
            const triggers = part('trigger', () => true).map(([, o]) => o.def);
            for (const [, o] of gone) if (['view', 'materialized view', 'function', 'procedure'].includes(o.kind) && o.extra) partial = 'Permissions of what was dropped are not put back.';

            const back = [...drop, ...renames, ...early, ...create, ...views, ...late, ...triggers];
            if (!back.length) return tables.length ? { tables } : null;
            const touchedNames = [...gone, ...made].map(([, o]) => label(o));
            // The definitions as they are just after it, to notice a later change to any of them.
            const about = made.filter(([, o]) => ['table', 'view', 'materialized view', 'index', 'sequence'].includes(o.kind)).map(([, o]) => o.name);
            const tablesNow = [...new Set([...kept.filter(([o]) => o.kind === 'table' && changedNames.some((c) => c[1] === label(o)[1])).map(([, n]) => n.name), ...about, ...[...gone, ...made].flatMap(([, o]) => (o.owner && nameOf(y, o.owner) ? [nameOf(y, o.owner)] : []))])];
            for (const name of tablesNow) {
                const sql = `SELECT string_agg(attname || ' ' || format_type(atttypid, atttypmod) || attnotnull::text, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = to_regclass(${q(name)}) AND attnum > 0 AND NOT attisdropped`;
                guards.push({ sql, answer: answerOf((await db.read(sql)).rows) });
            }
            const summary = summarise(
                [...gone.map(([, o]) => label(o)), ...changedNames].filter((l) => l[0] !== 'constraint' || !touchedNames.some((t) => t[0] === 'table')),
                [...made.map(([, o]) => label(o)), ...changedNames].filter((l) => l[0] !== 'constraint' || !touchedNames.some((t) => t[0] === 'table')),
            );
            return { tables, schema: { statements: back, guards, summary }, ...(partial ? { partial } : {}) };
        },
    };
}

// --- MySQL ---

/** The lines of a SHOW CREATE TABLE: columns by name, keys and constraints by text. */
function createLines(sql: string): { columns: Map<string, { def: string; after: string | null }>; parts: string[]; options: string } {
    const columns = new Map<string, { def: string; after: string | null }>();
    const parts: string[] = [];
    let previous: string | null = null;
    const lines = sql.split('\n');
    for (const line of lines.slice(1, -1)) {
        const text = line.trim().replace(/,$/, '');
        const name = /^`((?:[^`]|``)*)` /.exec(text)?.[1];
        if (name !== undefined) {
            columns.set(name, { def: text, after: previous });
            previous = name;
        } else if (text) parts.push(text);
    }
    return { columns, parts, options: (lines[lines.length - 1] ?? '').replace(/ ?AUTO_INCREMENT=\d+/, '') };
}

function dropPart(part: string): string {
    if (/^PRIMARY KEY/.test(part)) return 'DROP PRIMARY KEY';
    const named = /^CONSTRAINT (`(?:[^`]|``)*`) (FOREIGN KEY|CHECK|UNIQUE)?/.exec(part);
    if (named) return named[2] === 'FOREIGN KEY' ? `DROP FOREIGN KEY ${named[1]}` : `DROP CONSTRAINT ${named[1]}`;
    const key = /KEY (`(?:[^`]|``)*`)/.exec(part);
    if (!key) throw new CannotUndo('LiteDB could not read what it changed about the table.');
    return `DROP INDEX ${key[1]}`;
}

async function mysqlSchema(db: ImageSource, statements: StatementClassification[]): Promise<Image> {
    const text = statements.map((s) => s.sql).join('\n');
    const first = await loadModel(db);
    if (!first.tables.size && !(await db.read('SELECT DATABASE()')).rows[0]?.[0]) throw new CannotUndo('No database is open, so LiteDB cannot look at what it changes.');
    const tokens = tokenize(text, 'mysql');
    const database = str((await db.read('SELECT DATABASE()')).rows[0]?.[0]);
    tokens.forEach((t, i) => {
        // Another database's table, named as one: its catalog is not read.
        if (t.value === '.' && i > 0 && isName(tokens[i - 1]) && ['TABLE', 'VIEW', 'INDEX', 'INTO', 'EXISTS', 'ON', 'TRIGGER'].includes(tokens[i - 2]?.value ?? '') && tokens[i - 1].value.toLowerCase() !== database.toLowerCase()) {
            throw new CannotUndo('It changes another database than the one that is open.');
        }
    });
    const words = new Set(tokens.filter(isName).map((t) => t.value.toLowerCase()));
    const named = mentioned(first, text, 'mysql');
    const single = statements.length === 1;
    const opaque = statements.some((s) => OPAQUE.has(s.verb));
    const rowsMatter = opaque || (/\b(ALTER|DROP|RENAME|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(text) && !(single && /^\s*DROP\s+(INDEX|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT)\b/i.test(text)));
    const rename = single && /^\s*(RENAME\s+TABLE|ALTER\s+TABLE\b[\s\S]*\bRENAME\b)/i.test(text);
    const adds = single && /^\s*ALTER\s+TABLE\b/i.test(text) && !/\b(DROP|MODIFY|CHANGE|CONVERT|ORDER)\b/i.test(text);
    const touched = rowsMatter && !rename && !adds ? [...reach(first, new Set(opaque ? first.tables.values() : named), 'mysql').keys()].filter((t) => t.kind === 'table') : [];
    const show = async (what: string, name: string, at: number) => str((await db.read(`SHOW CREATE ${what} ${quoteName(name, 'mysql')}`)).rows[0]?.[at]).replace(/\sDEFINER\s*=\s*(`[^`]*`|'[^']*'|\S+)@(`[^`]*`|'[^']*'|\S+)/i, '');
    const look = async () => {
        const model = await loadModel(db);
        const objects = new Map<string, { kind: string; name: string; table: string; sql: string }>();
        const wanted = (n: string) => words.has(n.toLowerCase());
        for (const t of model.tables.values()) {
            const isNew = !first.tables.has(t.id);
            if (!isNew && !wanted(t.bare)) continue;
            const kind = t.kind === 'view' ? 'view' : 'table';
            objects.set(`${kind} ${t.bare}`, { kind, name: t.bare, table: '', sql: await show(kind, t.bare, 1) });
            for (const trigger of t.triggers) objects.set(`trigger ${trigger.name}`, { kind: 'trigger', name: trigger.name, table: t.bare, sql: await show('trigger', trigger.name, 2) });
        }
        for (const t of model.tables.values()) for (const x of t.triggers) if (wanted(x.name) && !objects.has(`trigger ${x.name}`)) objects.set(`trigger ${x.name}`, { kind: 'trigger', name: x.name, table: t.bare, sql: await show('trigger', x.name, 2) });
        for (const r of (await db.read(`SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()`)).rows) {
            if (!wanted(str(r[1]))) continue;
            const kind = str(r[0]).toLowerCase();
            objects.set(`${kind} ${str(r[1])}`, { kind, name: str(r[1]), table: '', sql: await show(kind, str(r[1]), 2) });
        }
        for (const r of (await db.read(`SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()`)).rows) {
            if (wanted(str(r[0]))) objects.set(`event ${str(r[0])}`, { kind: 'event', name: str(r[0]), table: '', sql: await show('event', str(r[0]), 3) });
        }
        const rows = new Map<string, Row[]>();
        for (const t of touched) {
            const now = model.tables.get(t.id);
            if (now) rows.set(t.bare, await allRows(db, shapeOf(model, now, 'mysql')));
        }
        return { model, objects, rows };
    };
    type Look = Awaited<ReturnType<typeof look>>;
    return {
        queries: [],
        look,
        compare: async (b, a) => {
            const x = b as Look;
            const y = a as Look;
            const n = (s: string) => quoteName(s, 'mysql');
            const plainSql = (s: string) => s.replace(/ ?AUTO_INCREMENT=\d+/, '');
            const gone = [...x.objects].filter(([id]) => !y.objects.has(id)).map(([, o]) => o);
            const made = [...y.objects].filter(([id]) => !x.objects.has(id)).map(([, o]) => o);
            const changed = [...x.objects].flatMap(([id, o]) => {
                const now = y.objects.get(id);
                return now && plainSql(now.sql) !== plainSql(o.sql) ? [[o, now] as const] : [];
            });
            const guards: SchemaChange['guards'] = [];
            const out: string[] = [];
            const body = (s: string) => plainSql(s).replace(/^CREATE TABLE `(?:[^`]|``)*`/, '');
            const pairs = made.filter((m) => m.kind === 'table').flatMap((m) => gone.filter((g) => g.kind === 'table' && rename && body(g.sql) === body(m.sql)).slice(0, 1).map((g) => [g, m] as const));
            if (pairs.length) {
                if (pairs.length !== made.filter((m) => m.kind === 'table').length || gone.filter((g) => g.kind === 'table').length !== pairs.length) throw new CannotUndo('LiteDB could not tell what it renamed to what.');
                // Same shape twice: which became which is only certain for one.
                if (pairs.length > 1) throw new CannotUndo('Renaming several tables in one statement cannot be undone.');
                const exists = `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${pairs.map(([, m]) => q(m.name)).join(', ')})`;
                guards.push({ sql: exists, answer: answerOf((await db.read(exists)).rows) });
                return { tables: [], schema: { statements: [`RENAME TABLE ${pairs.map(([g, m]) => `${n(m.name)} TO ${n(g.name)}`).join(', ')}`], guards, summary: pairs.map(([g, m]) => `Renames ${m.name} back to ${g.name}`).join('; ') } };
            }
            const tableIn = (l: Look, name: string) => [...l.model.tables.values()].find((t) => t.bare === name);
            for (const o of [...made].reverse()) {
                if (o.kind === 'trigger' && made.some((m) => m.kind === 'table' && m.name === o.table)) continue;
                if (o.kind === 'table') {
                    const t = tableIn(y, o.name);
                    if (t) guards.push(await rowsGuard(db, shapeOf(y.model, t, 'mysql')));
                }
                out.push(`DROP ${o.kind.toUpperCase()} ${n(o.name)}`);
            }
            for (const [o, now] of changed) {
                if (o.kind !== 'table') {
                    out.push(`DROP ${o.kind.toUpperCase()} ${n(o.name)}`, o.sql);
                    continue;
                }
                const was = createLines(o.sql);
                const is = createLines(now.sql);
                const clauses: string[] = [];
                const refill: string[] = [];
                const place = (after: string | null) => (after === null ? ' FIRST' : ` AFTER ${n(after)}`);
                for (const part of is.parts.filter((p) => !was.parts.includes(p))) clauses.push(dropPart(part));
                let data = false;
                for (const [name] of is.columns) {
                    if (was.columns.has(name)) continue;
                    clauses.push(`DROP COLUMN ${n(name)}`);
                    const t = tableIn(y, o.name);
                    const column = t?.columns.find((c) => c.name === name);
                    if (column && !column.generated) {
                        const sql = `SELECT COUNT(*), COALESCE(SUM(CRC32(${literalExpr(column, 'mysql')})), 0) FROM ${n(o.name)} WHERE ${n(name)} IS NOT NULL`;
                        guards.push({ sql, answer: answerOf((await db.read(sql)).rows) });
                    }
                }
                for (const [name, c] of was.columns) {
                    const now_ = is.columns.get(name);
                    if (!now_) {
                        data = true;
                        clauses.push(`ADD COLUMN ${c.def}${place(c.after)}`);
                        refill.push(name);
                    } else if (now_.def !== c.def) {
                        data = true;
                        clauses.push(`MODIFY COLUMN ${c.def}${place(c.after)}`);
                        refill.push(name);
                    }
                }
                for (const part of was.parts.filter((p) => !is.parts.includes(p))) clauses.push(`ADD ${part}`);
                if (was.options !== is.options) clauses.push(`${was.options.replace(/^\)\s*/, '').replace(/\/\*[\s\S]*$/, '')}${/ COMMENT=/.test(was.options) ? '' : " COMMENT=''"}`);
                // A column renamed and nothing else: its values never left.
                const lost = [...was.columns.keys()].filter((c) => !is.columns.has(c));
                const won = [...is.columns.keys()].filter((c) => !was.columns.has(c));
                const tail = (c: { def: string } | undefined, name: string) => c?.def.slice(n(name).length);
                if (rename && lost.length === 1 && won.length === 1 && tail(was.columns.get(lost[0]), lost[0]) === tail(is.columns.get(won[0]), won[0])) {
                    const sql = `SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${q(o.name)} AND COLUMN_NAME = ${q(won[0])}`;
                    return { tables: [], schema: { statements: [`ALTER TABLE ${n(o.name)} CHANGE COLUMN ${n(won[0])} ${was.columns.get(lost[0])?.def}`], guards: [{ sql, answer: '1' }], summary: `Renames column ${won[0]} of ${o.name} back to ${lost[0]}` } };
                }
                if (!clauses.length) continue;
                const t = tableIn(x, o.name);
                const tNow = tableIn(y, o.name);
                if (t && tNow && data) {
                    const rows = x.rows.get(o.name);
                    if (!rows) throw new CannotUndo(`The rows of ${o.name} were not saved.`);
                    guards.push(await rowsGuard(db, shapeOf(y.model, tNow, 'mysql')));
                    const shape = shapeOf(x.model, t, 'mysql');
                    const cols = refill.map((c) => shape.columns.indexOf(c)).filter((i) => i >= 0);
                    const keyed = shape.key.length > 0 && !shape.key.some((k) => !is.columns.has(k));
                    const strict = clauses.map((c) => c);
                    if (rows.length && keyed) {
                        out.push(`ALTER TABLE ${n(o.name)} ${strict.join(', ')}`);
                        if (cols.length) for (const row of rows) out.push(`UPDATE ${shape.name} SET ${cols.map((i) => `${n(shape.columns[i])} = ${row[i]}`).join(', ')} WHERE ${shape.key.map((k) => `${n(k)} = ${row[shape.columns.indexOf(k)]}`).join(' AND ')}`);
                        continue;
                    }
                    if (rows.length) {
                        // No key to match the rows by: all of them again, as they were.
                        out.push(`ALTER TABLE ${n(o.name)} ${strict.join(', ')}`, `DELETE FROM ${shape.name}`, ...insertAll(shape.name, shape.columns, rows, 'mysql'));
                        continue;
                    }
                }
                out.push(`ALTER TABLE ${n(o.name)} ${clauses.join(', ')}`);
            }
            // What others refer to first.
            const refersTo = (g: string) => x.model.fks.filter((f) => x.model.tables.get(f.child)?.bare === g && f.child !== f.parent).map((f) => x.model.tables.get(f.parent)?.bare);
            const waiting = gone.filter((g) => g.kind === 'table');
            const ordered: typeof waiting = [];
            while (waiting.length) {
                const next = waiting.findIndex((g) => !refersTo(g.name).some((r) => waiting.some((w) => w.name === r)));
                ordered.push(...waiting.splice(Math.max(next, 0), 1));
            }
            for (const o of ordered) {
                out.push(plainSql(o.sql));
                const t = tableIn(x, o.name);
                const rows = x.rows.get(o.name);
                if (!t || !rows) throw new CannotUndo(`The rows of ${o.name} were not saved.`);
                const shape = shapeOf(x.model, t, 'mysql');
                out.push(...insertAll(shape.name, shape.columns, rows, 'mysql'));
            }
            for (const o of gone.filter((g) => g.kind !== 'table' && g.kind !== 'trigger')) out.push(o.sql);
            for (const o of gone.filter((g) => g.kind === 'trigger')) out.push(o.sql);
            // Rows changed in tables whose definition did not: a CALL, a script, what it cascaded to.
            const tables = touched.flatMap((t) => {
                const now = y.model.tables.get(t.id);
                if (!now || changed.some(([o]) => o.name === t.bare) || !x.rows.has(t.bare)) return [];
                const d = diffRows(shapeOf(y.model, now, 'mysql'), x.rows.get(t.bare) ?? [], y.rows.get(t.bare) ?? []);
                return isEmpty(d) ? [] : [d];
            });
            if (!out.length) return tables.length ? { tables } : null;
            const lost = gone.filter((g) => g.kind === 'table').map((g) => g.name);
            if (lost.length) {
                const sql = `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${lost.map(q).join(', ')})`;
                guards.push({ sql, answer: '0' });
            }
            for (const [o] of changed) {
                const sql = o.kind === 'table' || o.kind === 'view' ? `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${q(o.name)} ORDER BY ORDINAL_POSITION` : null;
                if (sql) guards.push({ sql, answer: answerOf((await db.read(sql)).rows) });
            }
            const label = (o: { kind: string; name: string }): [string, string] => [o.kind, o.name];
            return { tables, schema: { statements: out, guards, summary: summarise([...gone, ...changed.map(([o]) => o)].map(label), [...made, ...changed.map(([o]) => o)].map(label)) } };
        },
    };
}

// --- entry -----------------------------------------------------------------------------------

/** Nothing of these stays in the database. */
const NOTHING = new Set([
    'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE', 'SET', 'RESET', 'USE', 'VACUUM', 'ANALYZE', 'REINDEX',
    'CHECKPOINT', 'LISTEN', 'UNLISTEN', 'NOTIFY', 'DISCARD', 'PREPARE', 'DEALLOCATE', 'DECLARE', 'FETCH', 'CLOSE', 'LOCK', 'UNLOCK', 'REFRESH',
    'ATTACH', 'DETACH', 'OPTIMIZE', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC', 'CLUSTER', 'FLUSH', 'KILL',
]);
const DDL = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME']);
/** Code of its own: it may write to any table. */
const OPAQUE = new Set(['DO', 'CALL', 'EXECUTE']);

/** Whether a statement is one nothing is left of to undo. */
export const leavesNothing = (s: StatementClassification): boolean =>
    s.kind === 'read' || s.kind === 'session' || (NOTHING.has(s.verb) && !(s.verb === 'EXPLAIN' && s.kind !== 'ddl' && s.verb === 'EXPLAIN' && /\bANALY[SZ]E\b/i.test(s.sql)));

/**
 * How to picture what `statements` change. Null when they change nothing.
 * Throws `CannotUndo`, with the reason in a sentence.
 */
export async function imageFor(db: ImageSource, statements: StatementClassification[], imported?: { columns: string[]; rows: unknown[][] }): Promise<Image | null> {
    const writes = statements.filter((s) => !leavesNothing(s));
    if (!writes.length) return null;
    for (const s of writes) {
        const words = tokenize(s.sql, db.dialect).filter((t) => t.depth === 0 && t.kind === 'word').map((t) => t.value);
        if (['GRANT', 'REVOKE', 'REASSIGN', 'SECURITY', 'COMMENT', 'IMPORT', 'LOAD'].includes(s.verb)) {
            throw new CannotUndo(s.verb === 'GRANT' || s.verb === 'REVOKE' ? 'Permission changes cannot be undone.' : `${s.verb} cannot be undone.`);
        }
        if (DDL.has(s.verb) && ['DATABASE', 'USER', 'ROLE', 'TABLESPACE', 'SERVER', 'PUBLICATION', 'SUBSCRIPTION', 'EXTENSION', 'SYSTEM', 'POLICY'].includes(words[1] ?? '')) {
            throw new CannotUndo(`Undo does not cover a change to a ${words[1].toLowerCase()}.`);
        }
        if (db.dialect === 'sqlite' && DDL.has(s.verb) && (/^\s*CREATE\s+TEMP/i.test(s.sql) || /^\s*\w+\s+(UNIQUE\s+)?\w+\s+(IF\s+(NOT\s+)?EXISTS\s+)?temp\s*\./i.test(s.sql))) {
            throw new CannotUndo('A temporary object goes with its connection, and is not kept for undo.');
        }
        if (DDL.has(s.verb) && /^\s*(CREATE|DROP)\s+(GLOBAL\s+|LOCAL\s+)?TEMP/i.test(s.sql)) throw new CannotUndo('A temporary object goes with its connection, and is not kept for undo.');
    }
    // PRAGMA user_version and the like: a setting, not rows.
    if (writes.every((s) => s.verb === 'PRAGMA')) throw new CannotUndo('A PRAGMA cannot be undone.');
    const ddl = writes.some((s) => DDL.has(s.verb) || OPAQUE.has(s.verb) || (s.verb === 'SELECT' && s.kind === 'ddl'));
    if (ddl) {
        if (db.dialect === 'sqlite') return sqliteSchema(db, writes);
        return db.dialect === 'postgres' ? postgresSchema(db, writes) : mysqlSchema(db, writes);
    }
    if (imported && imported.rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`It adds more than ${MAX} rows, too many to keep a copy of.`);
    const model = await loadModel(db);
    const start = new Set<Table>();
    for (const s of writes) for (const t of targets(model, s, db.dialect)) start.add(t);
    return rowsImage(db, model, writes, reach(model, start, db.dialect), imported);
}
