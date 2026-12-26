// What Undo knows of a database: its tables with their columns, keys, foreign
// keys and triggers, which of them a statement writes, and how to read a row
// as the SQL that writes it. The pictures are taken in undoImage.ts.

import type { SqlDialect } from '../../src/lib/schemaTypes';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { firstRows, textLiteral } from '../../src/lib/sqlDialect';
import { EXECUTABLE_COMMENT, tokenize, type SqlToken } from '../../src/lib/sqlTokenizer';
import { answerOf, insertRows, quoteName, type Change, type Row, type TableShape } from '../../src/lib/undoChange';
import { UNDO_MAX_ROWS } from '../../src/lib/undoWrite';
import type { QueryResult } from './catalog';
import { changedSince, isClobExpr, oracleLiteral, oracleModel, sqlServerLiteral, sqlServerModel } from './undoCatalogs';

export interface ImageSource {
    dialect: SqlDialect;
    read(sql: string): Promise<QueryResult>;
    /** Several reads that do not wait for each other, in one call. Left out, they are asked one by one. */
    readAll?(sqls: string[]): Promise<QueryResult[]>;
    /** What one statement of a script learned that still holds for the next. Left out, everything is read anew. */
    kept?: Kept;
}

/** Dropped once a statement may have changed the schema. */
export interface Kept {
    model?: Promise<Model>;
    /** Tables too large to picture whole. That is only a reason to look closer, so it is safe to remember. */
    large: Set<string>;
    /** The catalog last read on this connection, where one question tells whether it still holds. */
    last?: { model?: Model };
}

export interface Image {
    /**
     * The pictures, when they are plain reads that can run in the write's own
     * transaction, right before and right after it. Nobody else's work can
     * come between. Empty for DDL.
     */
    queries: string[];
    /** SQL Server: the same reads, in a form it keeps the plan of. An EXEC, which a read-only run does not take. */
    kept?: string[];
    /** Read it, through the source. For DDL the only way. */
    look(): Promise<unknown>;
    /** The difference, from the pictures before and after. */
    compare(before: unknown, after: unknown): Promise<Change | null>;
    /** What will not be put back, known before anything runs. */
    partial?: string;
}

export class CannotUndo extends Error {}

export const MAX = UNDO_MAX_ROWS.toLocaleString('en-US');

// --- the catalog ---------------------------------------------------------------------

export interface Column {
    name: string;
    type: string;
    generated: boolean;
}

export interface Key {
    columns: string[];
    primary: boolean;
}

export interface ForeignKey {
    child: string;
    columns: string[];
    parent: string;
    refs: string[];
    /** Its rule changes or deletes rows. */
    acts: boolean;
    /** Rows go with the one they refer to. */
    deletes: boolean;
}

export interface Table {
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
    /** A column that only takes the server's own numbers, by name; where it is only worth knowing that there is one, true. */
    identity: boolean | string;
    triggers: { name: string; sql: string; body: string }[];
    withoutRowid: boolean;
}

export interface Model {
    tables: Map<string, Table>;
    fks: ForeignKey[];
    /** Other names of tables: Oracle's synonyms. */
    aliases: Map<string, string>;
    /** SQL Server: the open database, which a name may spell out. */
    database: string;
    /** MySQL: the database it is of. */
    schema?: string;
    version?: SchemaVersion;
}

/** What tells whether the schema has changed since, without reading it again. */
export interface SchemaVersion {
    sql: string;
    /** What `sql` answered right before the catalog was read. Null when that was too soon after a change to tell the next one by. */
    was: string | null;
    /** Oracle: the server's time then. */
    at?: string;
}

export const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
export const yes = (v: unknown) => v === true || v === 't' || v === 'true' || Number(v) === 1;
export const q = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** The catalog, read once for a script whose source keeps it. */
export function modelOf(db: ImageSource): Promise<Model> {
    const { kept } = db;
    if (!kept) return loadModel(db);
    return (kept.model ??= newest(db, kept.last).catch((error) => {
        // The next statement asks again.
        kept.model = undefined;
        throw error;
    }));
}

async function newest(db: ImageSource, last: Kept['last']): Promise<Model> {
    if (last?.model && (await sameVersion(db, last.model))) return last.model;
    const model = await loadModel(db);
    if (last) last.model = model;
    return model;
}

async function sameVersion(db: ImageSource, { version }: Model): Promise<boolean> {
    return !!version?.was && str((await db.read(version.sql)).rows[0]?.[0]) === version.was;
}

/**
 * Whether the catalog still says of everything `statements` reach what it did
 * when `was` was read. Asked after they have run, and that makes it safe: a
 * table that was written cannot get another trigger, column or cascade before
 * the transaction ends. Only Oracle lets it have a trigger, and notes when.
 */
export async function stillHolds(db: ImageSource, was: Model, statements: StatementClassification[]): Promise<boolean> {
    if (await sameVersion(db, was)) return true;
    const about = (model: Model) => {
        const start = new Set<Table>();
        const unknown: string[] = [];
        for (const s of statements) {
            try {
                for (const t of targets(model, s, db.dialect)) start.add(t);
            } catch {
                unknown.push(s.sql);
            }
        }
        const reached = reach(model, start, db.dialect);
        const ids = new Set([...reached.keys()].map((t) => t.id));
        const text = (list: unknown[]) => list.map((x) => JSON.stringify(x)).sort();
        const said = JSON.stringify([
            unknown,
            text([...reached].map(([t, how]) => ({ ...t, how, triggers: text(t.triggers) }))),
            text(model.fks.filter((f) => ids.has(f.child) || ids.has(f.parent))),
        ]);
        return { said, tables: [...reached.keys()] };
    };
    const before = about(was);
    if (before.said !== about(await loadModel(db, was.schema)).said) return false;
    return !was.version?.at || !(await changedSince(async (sql) => (await db.read(sql)).rows, was.version.at, before.tables));
}

/** `schema`: MySQL, the database to read, when it is not the one this connection has open. */
export async function loadModel(db: ImageSource, schema?: string): Promise<Model> {
    const tables = new Map<string, Table>();
    const fks: ForeignKey[] = [];
    const aliases = new Map<string, string>();
    const add = (schema: string, bare: string, kind: Table['kind'], visible: boolean, body = ''): Table => {
        const table: Table = { id: `${schema}.${bare}`, schema, bare, visible, kind, body, columns: [], keys: [], identity: false, triggers: [], withoutRowid: false };
        tables.set(table.id, table);
        return table;
    };
    const rows = async (sql: string) => (await db.read(sql)).rows;
    const all = async (sqls: string[]) => {
        if (db.readAll) return (await db.readAll(sqls)).map((r) => r.rows);
        const out: unknown[][][] = [];
        for (const sql of sqls) out.push(await rows(sql));
        return out;
    };

    if (db.dialect === 'sqlite') {
        const master = await rows(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`);
        for (const r of master) {
            const sql = str(r[3]);
            if (r[0] === 'table') add('main', str(r[1]), /^\s*CREATE\s+VIRTUAL/i.test(sql) ? 'virtual' : 'table', true, sql);
            if (r[0] === 'view') add('main', str(r[1]), 'view', true, sql);
        }
        const byName = new Map<string, Table>();
        for (const t of tables.values()) if (!byName.has(t.bare.toLowerCase())) byName.set(t.bare.toLowerCase(), t);
        const find = (name: string) => byName.get(name.toLowerCase());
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
            addFk(fks, child.id, str(r[1]), parent.id, str(r[3]), r[4] === null ? (parent.keys[0]?.columns[0] ?? '') : str(r[4]), acts, /CASCADE/i.test(str(r[6])));
        }
        return { tables, fks, aliases, database: '' };
    }

    if (db.dialect === 'mssql' || db.dialect === 'oracle') {
        const of = (s: unknown, t: unknown) => tables.get(`${str(s)}.${str(t)}`);
        const version = await (db.dialect === 'mssql' ? sqlServerModel : oracleModel)({
            rows,
            add,
            of,
            key: addKeyColumn,
            fk: (child, name, parent, column, ref, acts, deletes) => (child && parent ? addFk(fks, child.id, name, parent.id, column, ref, acts, deletes) : null),
            alias: (name, s, t) => {
                const table = of(s, t);
                if (table && !aliases.has(name)) aliases.set(name, table.id);
            },
        });
        return { tables, fks, aliases, version, database: db.dialect === 'mssql' ? str((await rows('SELECT DB_NAME()'))[0]?.[0]) : '' };
    }

    if (db.dialect === 'postgres') {
        const user = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;
        const [listed, columns, keys, foreign, triggers] = await all([
            `SELECT n.nspname, c.relname, c.relkind, pg_table_is_visible(c.oid), CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) ELSE '' END
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v') AND NOT c.relispartition AND ${user}`,
            `SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attgenerated <> '', a.attidentity = 'a'
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p', 'v') AND a.attnum > 0 AND NOT a.attisdropped AND ${user} ORDER BY a.attrelid, a.attnum`,
            `SELECT n.nspname, c.relname, i.relname, a.attname, x.indisprimary
             FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             CROSS JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(num, ord) JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num
             WHERE x.indisunique AND x.indpred IS NULL AND x.indexprs IS NULL AND k.ord <= x.indnkeyatts AND ${user} ORDER BY x.indisprimary DESC, x.indexrelid, k.ord`,
            `SELECT n.nspname, c.relname, k.conname, pn.nspname, p.relname, ca.attname, pa.attname, k.confdeltype, k.confupdtype
             FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
             CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS u(a, b, ord)
             JOIN pg_attribute ca ON ca.attrelid = c.oid AND ca.attnum = u.a JOIN pg_attribute pa ON pa.attrelid = p.oid AND pa.attnum = u.b
             WHERE k.contype = 'f' ORDER BY k.oid, u.ord`,
            `SELECT n.nspname, c.relname, t.tgname, p.prosrc FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
             WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
             UNION ALL SELECT schemaname, tablename, rulename, definition FROM pg_rules WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND rulename <> '_RETURN'`,
        ]);
        for (const r of listed) add(str(r[0]), str(r[1]), str(r[2]) === 'v' ? 'view' : 'table', yes(r[3]), str(r[4]));
        const of = (s: unknown, t: unknown) => tables.get(`${str(s)}.${str(t)}`);
        for (const r of columns) {
            const table = of(r[0], r[1]);
            table?.columns.push({ name: str(r[2]), type: str(r[3]), generated: yes(r[4]) });
            if (table && yes(r[5])) table.identity = true;
        }
        for (const r of keys) addKeyColumn(of(r[0], r[1]), str(r[2]), str(r[3]), yes(r[4]));
        for (const r of foreign) {
            const child = of(r[0], r[1]);
            const parent = of(r[3], r[4]);
            if (child && parent) addFk(fks, child.id, str(r[2]), parent.id, str(r[5]), str(r[6]), /[cnd]/.test(str(r[7]) + str(r[8])), str(r[7]) === 'c');
        }
        for (const r of triggers) of(r[0], r[1])?.triggers.push({ name: str(r[2]), sql: '', body: str(r[3]) });
        return { tables, fks, aliases, database: '' };
    }

    const here = schema ? textLiteral(schema, 'mysql') : 'DATABASE()';
    const [[current], listed, views, columns, keys, foreign, triggers] = await all([
        `SELECT ${here}`,
        `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${here}`,
        `SELECT TABLE_NAME, VIEW_DEFINITION FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${here}`,
        `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COALESCE(GENERATION_EXPRESSION, '') FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${here} ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ${here} AND NON_UNIQUE = 0 ORDER BY TABLE_NAME, INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
        `SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.REFERENCED_TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME, c.UPDATE_RULE, c.DELETE_RULE
         FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND c.TABLE_NAME = k.TABLE_NAME
         WHERE k.TABLE_SCHEMA = ${here} AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        `SELECT EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${here}`,
    ]);
    const database = str(current?.[0]);
    if (!database) return { tables, fks, aliases, database: '' };
    for (const r of listed) add(database, str(r[0]), str(r[1]) === 'VIEW' ? 'view' : 'table', true);
    const of = (t: unknown) => tables.get(`${database}.${str(t)}`);
    for (const r of views) {
        const view = of(r[0]);
        if (view) view.body = str(r[1]);
    }
    for (const r of columns) of(r[0])?.columns.push({ name: str(r[1]), type: str(r[2]).toLowerCase(), generated: str(r[3]) !== '' });
    for (const r of keys) addKeyColumn(of(r[0]), str(r[1]), r[3] === null ? str(r[2]) : '', str(r[1]) === 'PRIMARY');
    for (const r of foreign) {
        const child = of(r[0]);
        const parent = of(r[2]);
        if (child && parent) addFk(fks, child.id, str(r[1]), parent.id, str(r[3]), str(r[4]), /CASCADE|SET/i.test(str(r[5]) + str(r[6])), /CASCADE/i.test(str(r[6])));
    }
    for (const r of triggers) of(r[0])?.triggers.push({ name: str(r[1]), sql: '', body: str(r[2]) });
    return { tables, fks, aliases, database: '', schema: database };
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

function addFk(fks: ForeignKey[], child: string, name: string, parent: string, column: string, ref: string, acts: boolean, deletes: boolean): ForeignKey {
    const id = `${child}\0${name}`;
    let fk = fks.find((f) => fkNames.get(f) === id);
    if (!fk) {
        fk = { child, parent, columns: [], refs: [], acts, deletes };
        fkNames.set(fk, id);
        fks.push(fk);
    }
    fk.columns.push(column);
    fk.refs.push(ref);
    return fk;
}
const fkNames = new WeakMap<ForeignKey, string>();

// --- what a statement writes ------------------------------------------------------------

export const isName = (t: SqlToken | undefined) => t?.kind === 'word' || t?.kind === 'ident';

/** An unquoted name as the dialect stores it. */
const folded = (text: string, dialect: SqlDialect) => (dialect === 'postgres' ? text.toLowerCase() : dialect === 'oracle' ? text.toUpperCase() : text);

/** The table named at `tokens[i]`, schema-qualified or not, and where the name ends. */
export function nameAt(model: Model, sql: string, tokens: SqlToken[], i: number, dialect: SqlDialect): { table: Table | null; end: number; foreign: boolean } {
    const parts: string[] = [];
    const part = (t: SqlToken) => (t.kind === 'ident' ? t.value : folded(sql.slice(t.start, t.end), dialect));
    if (!isName(tokens[i])) return { table: null, end: i, foreign: false };
    parts.push(part(tokens[i]));
    for (;;) {
        // sales..orders: SQL Server's way of leaving the schema out.
        const skipped = dialect === 'mssql' && tokens[i + 1]?.value === '.' && tokens[i + 2]?.value === '.';
        const next = i + (skipped ? 3 : 2);
        if (tokens[i + 1]?.value !== '.' || !isName(tokens[next])) break;
        if (skipped) parts.push('');
        parts.push(part(tokens[next]));
        i = next;
    }
    // orders@sales is a table on another server.
    if (dialect === 'oracle' && tokens[i + 1]?.value === '@') return { table: null, end: i, foreign: true };
    // Only the open database's catalog is read, so a name with another one's in front is not in it.
    if (parts.length > 2 && dialect === 'mssql' && parts[parts.length - 3].toLowerCase() !== model.database.toLowerCase()) return { table: null, end: i, foreign: true };
    const bare = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] || null : null;
    const same = (a: string, b: string) => (dialect === 'postgres' || dialect === 'oracle' ? a === b : a.toLowerCase() === b.toLowerCase());
    const table = [...model.tables.values()].find((t) => same(t.bare, bare) && (schema ? same(t.schema, schema) : t.visible)) ?? (schema ? null : model.tables.get(model.aliases.get(bare) ?? '')) ?? null;
    return { table, end: i, foreign: !table && schema !== null };
}

/** Every table whose name appears in the text, wherever it appears. */
export function mentioned(model: Model, text: string, dialect: SqlDialect): Table[] {
    const words = new Set(tokenize(text, dialect).filter(isName).map((t) => t.value.toLowerCase()));
    const others = new Set([...model.aliases].filter(([name]) => words.has(name.toLowerCase())).map(([, id]) => id));
    return [...model.tables.values()].filter((t) => words.has(t.bare.toLowerCase()) || others.has(t.id));
}

const NOISE = new Set(['INTO', 'FROM', 'ONLY', 'TABLE', 'IGNORE', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK']);

/** The tables one statement writes itself. Throws for one it cannot tell. */
export function targets(model: Model, s: StatementClassification, dialect: SqlDialect): Set<Table> {
    const { sql } = s;
    const tokens = tokenize(sql, dialect);
    const out = new Set<Table>();
    if (dialect === 'mssql' || dialect === 'oracle') return serverTargets(model, s, tokens, dialect);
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

/** The same for SQL Server and Oracle, which leave more out and allow more in front of the name. */
function serverTargets(model: Model, s: StatementClassification, tokens: SqlToken[], dialect: SqlDialect): Set<Table> {
    const out = new Set<Table>();
    let temporary = false;
    const all = () => {
        for (const t of mentioned(model, s.sql, dialect)) out.add(t);
    };
    const take = (at: number, updates: boolean) => {
        const first = tokens[at];
        // @rows and #rows go with the script or the connection.
        if (first && /^[@#]/.test(first.value)) {
            temporary = true;
            return;
        }
        const found = nameAt(model, s.sql, tokens, at, dialect);
        // UPDATE o SET ... FROM orders o: the name may be an alias, or a WITH's. Any table it names may then be meant.
        const joined = updates && dialect === 'mssql' && tokens.some((t, i) => i > at && t.depth === first?.depth && t.value === 'FROM');
        if (found.foreign) throw new CannotUndo('It writes to another database than the one that is open.');
        if (found.table && !joined) out.add(found.table);
        else if (joined || updates || first?.value === '(') all();
        else throw new CannotUndo('LiteDB could not tell which table it writes to.');
    };
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind !== 'word') continue;
        const previous = tokens[i - 1]?.value ?? '';
        const next = tokens[i + 1]?.value;
        // OUTPUT deleted.* INTO kept writes a second table.
        if (dialect === 'mssql' && t.value === 'INTO') {
            const from = tokens.slice(0, i).reverse().find((x) => x.depth === t.depth && ['OUTPUT', 'INSERT', 'MERGE', 'SELECT', 'FETCH', 'TOP'].includes(x.value));
            if (from?.value === 'OUTPUT') take(i + 1, false);
            continue;
        }
        if (!['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE'].includes(t.value)) continue;
        // FOR UPDATE, ON DELETE, MERGE's THEN, AFTER INSERT, OR UPDATE, and updated(col) in a trigger.
        if (['FOR', 'ON', 'THEN', 'OR', 'AFTER', 'OF', '.', ','].includes(previous)) continue;
        if (t.value === 'UPDATE' && next === 'STATISTICS') continue;
        if (dialect === 'oracle' && t.value === 'INSERT' && (next === 'ALL' || next === 'FIRST')) {
            for (let j = i + 1; j < tokens.length; j++) if (tokens[j].value === 'INTO') take(j + 1, false);
            continue;
        }
        let j = i + 1;
        if (tokens[j]?.value === 'TOP') {
            j++;
            const depth = tokens[j]?.depth;
            if (tokens[j]?.value === '(') while (j < tokens.length && !(tokens[j].value === ')' && tokens[j].depth === depth)) j++;
            j++;
            if (tokens[j]?.value === 'PERCENT') j++;
        }
        while (tokens[j]?.kind === 'word' && ['INTO', 'FROM', 'TABLE', 'ONLY'].includes(tokens[j].value)) j++;
        take(j, t.value === 'UPDATE' || t.value === 'DELETE' || t.value === 'MERGE');
    }
    if (!out.size && temporary) throw new CannotUndo('A temporary table goes with its connection, and is not kept for undo.');
    if (!out.size) throw new CannotUndo('LiteDB could not tell which table it writes to.');
    return out;
}

/** Those, what their triggers, rules and views name, and what their foreign keys change. */
export function reach(model: Model, start: Set<Table>, dialect: SqlDialect): Map<Table, 'target' | 'key' | 'trigger'> {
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

/**
 * SQL Server and Oracle say that a table has a trigger and keep its code from
 * an account without the rights to it, or from everyone when it is encrypted.
 * What it writes elsewhere is then not in the pictures.
 */
export function hiddenTriggers(reached: Iterable<Table>, dialect: SqlDialect): string | undefined {
    if (dialect !== 'mssql' && dialect !== 'oracle') return undefined;
    const names = [...reached].flatMap((t) => t.triggers.filter((x) => !x.body.trim()).map((x) => x.name));
    if (!names.length) return undefined;
    const [what, it] = names.length === 1 ? [`the trigger ${names[0]}`, 'it'] : [`the triggers ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' and more' : ''}`, 'they'];
    return `This account cannot read ${what}, so what ${it} ${it === 'it' ? 'writes' : 'write'} to other tables is not put back.`;
}

// --- reading rows -------------------------------------------------------------------------

/** A column read as the SQL literal that writes it. */
export function literalExpr(column: Column, dialect: SqlDialect): string {
    const c = quoteName(column.name, dialect);
    if (dialect === 'sqlite') return `quote(${c})`;
    if (dialect === 'postgres') return `quote_nullable(${c}::text)`;
    if (dialect === 'mssql' || dialect === 'oracle') {
        const read = dialect === 'mssql' ? sqlServerLiteral(c, column.type) : oracleLiteral(c, column.type);
        if (read === null) throw new CannotUndo(`${column.name} is of the type ${column.type}, whose values LiteDB cannot put back exactly.`);
        return read;
    }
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

export const sqlName = (t: Table, dialect: SqlDialect) =>
    t.visible && (dialect === 'sqlite' || dialect === 'mysql') ? quoteName(t.bare, dialect) : `${quoteName(t.schema, dialect)}.${quoteName(t.bare, dialect)}`;

export function shapeOf(model: Model, t: Table, dialect: SqlDialect): TableShape {
    const columns = t.columns.filter((c) => !c.generated);
    const shape: TableShape = {
        name: sqlName(t, dialect),
        key: t.keys.find((k) => k.primary)?.columns ?? [],
        columns: columns.map((c) => c.name),
        exprs: columns.map((c) => literalExpr(c, dialect)),
        triggers: t.triggers.map((x) => ({ name: x.name, sql: x.sql })),
        parents: model.fks.filter((f) => f.child === t.id && f.parent !== t.id).flatMap((f) => (model.tables.has(f.parent) ? [sqlName(model.tables.get(f.parent) as Table, dialect)] : [])),
        children: model.fks
            .filter((f) => f.parent === t.id && f.acts)
            .flatMap((f) => (model.tables.has(f.child) ? [{ table: sqlName(model.tables.get(f.child) as Table, dialect), columns: f.columns, refs: f.refs, deletes: f.deletes }] : [])),
        self: model.fks.filter((f) => f.child === t.id && f.parent === t.id).map((f) => ({ columns: f.columns, refs: f.refs })),
        ...(t.identity ? { identity: true } : {}),
        ...(typeof t.identity === 'string' ? { identityColumn: t.identity } : {}),
    };
    // A computed column is not saved, so rows cannot be told apart by it.
    if (shape.key.some((k) => !shape.columns.includes(k))) shape.key = [];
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

/** Reads of every row of a table as literals, or a reason. */
export async function allRows(db: ImageSource, shape: TableShape): Promise<Row[]> {
    const { rows } = await db.read(firstRows({ columns: named(shape.exprs, db.dialect), from: `FROM ${shape.name}` }, UNDO_MAX_ROWS + 1, db.dialect));
    if (rows.length > UNDO_MAX_ROWS) throw new CannotUndo(`${shape.name} holds more than ${MAX} rows, too many to keep a copy of.`);
    return rows.map((r) => r.map(String));
}

/** Expressions as a list in SELECT. Oracle needs a name for each where they are a table's columns. */
export const named = (exprs: string[], dialect: SqlDialect): string => (dialect === 'oracle' ? exprs.map((e, i) => `${e} AS c${i + 1}`) : exprs).join(', ') || '1';

export const insertAll = (shape: TableShape, rows: Row[], dialect: SqlDialect): string[] => insertRows(shape, shape.columns, rows, dialect);

function serverRowsHash(shape: TableShape, dialect: 'mssql' | 'oracle'): string {
    if (!shape.exprs.length) return `SELECT COUNT(*) FROM ${shape.name}`;
    if (dialect === 'mssql') {
        const row = shape.exprs.map((e, i) => (i ? e : `CONVERT(nvarchar(max), ${e})`)).join(" + N',' + ");
        return `SELECT COUNT(*), COALESCE(SUM(CONVERT(decimal(38, 0), CONVERT(bigint, SUBSTRING(HASHBYTES('SHA2_256', ${row}), 1, 8)))), 0) FROM ${shape.name}`;
    }
    // Each column's hash starts from the one before it. A CLOB has no hash of its own, so its length and both ends stand for it.
    const hash = shape.exprs.reduce((seed, e) => {
        const text = isClobExpr(e) ? `DBMS_LOB.GETLENGTH(${e}) || DBMS_LOB.SUBSTR(${e}, 900, 1) || DBMS_LOB.SUBSTR(${e}, 900, GREATEST(DBMS_LOB.GETLENGTH(${e}) - 899, 1))` : e;
        return `ORA_HASH(${text}, 4294967295, ${seed})`;
    }, '0');
    return `SELECT COUNT(*), COALESCE(SUM(${hash}), 0) FROM ${shape.name}`;
}

/** The rows of a table as one answer, to tell whether any has changed. */
export async function rowsGuard(db: ImageSource, shape: TableShape): Promise<{ sql: string; answer: string }> {
    const all = shape.exprs.join(', ');
    if (db.dialect === 'mssql' || db.dialect === 'oracle') {
        const sql = serverRowsHash(shape, db.dialect);
        return { sql, answer: answerOf((await db.read(sql)).rows) };
    }
    const sql =
        db.dialect === 'postgres'
            ? `SELECT COUNT(*), md5(string_agg(h, '' ORDER BY h)) FROM (SELECT md5(concat_ws(',', ${all || "''"})) AS h FROM ${shape.name}) AS litedb_rows`
            : db.dialect === 'mysql'
              ? `SELECT COUNT(*), COALESCE(SUM(CRC32(CONCAT_WS(',', ${all || "''"}))), 0) FROM ${shape.name}`
              : `SELECT ${all || '1'} FROM ${shape.name} LIMIT ${UNDO_MAX_ROWS + 1}`;
    return { sql, answer: answerOf((await db.read(sql)).rows) };
}

/** "brings back table a, drops index b" from what went and what came. */
export function summarise(gone: [string, string][], made: [string, string][]): string {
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
