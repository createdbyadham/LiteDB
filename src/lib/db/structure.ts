// The table structure editor's SQL: what to run so the table matches the draft.
//
// Each engine has its own ALTER TABLE, and they differ in what can be changed
// in place:
//
// - Postgres changes anything in place, and all of it runs in one transaction.
// - MySQL commits after every schema statement, so every change to a table
//   goes in one ALTER TABLE, which is all or nothing on its own.
// - SQL Server runs all of it in one transaction, but a default is a
//   constraint with a name of its own, which goes before its column can change
//   and comes back after, and a column is changed by writing all of it again.
// - Oracle commits after every schema statement and takes one kind of change
//   in each, so a change of several kinds can stop part way.
// - SQLite renames, adds and drops columns in place. Anything else (a type,
//   NOT NULL, a default, a foreign key) means rebuilding the table: copy it
//   into a new one with the change, drop the old one, give the copy its name.
//   https://www.sqlite.org/lang_altertable.html#otheralter
//
// A column that already exists is changed by editing its definition as text,
// from the table's own CREATE TABLE (SQLite) or SHOW CREATE TABLE (MySQL), so
// what the editor does not show (CHECK, COLLATE, AUTO_INCREMENT, COMMENT)
// stays as it was.
//
// No Tauri or browser imports: the self-test runs it directly.

import { tokenize, type SqlToken } from '../sqlTokenizer';
import type { SqlDialect } from '../schemaTypes';
import { textLiteral } from '../sqlDialect';

export const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] as const;

/** What a foreign key can do in each engine. A list of one is no choice, so the editor shows none. */
export function fkActions(dialect: SqlDialect, on: 'delete' | 'update'): readonly string[] {
    if (dialect === 'oracle') return on === 'delete' ? ['NO ACTION', 'CASCADE', 'SET NULL'] : ['NO ACTION'];
    return dialect === 'mssql' ? FK_ACTIONS.filter((a) => a !== 'RESTRICT') : FK_ACTIONS;
}

export interface ColumnShape {
    name: string;
    type: string;
    nullable: boolean;
    /** The default as SQL (`'pending'`, `0`, `CURRENT_TIMESTAMP`), or '' for none. */
    defaultValue: string;
    primaryKey: boolean;
    /** Filled in by the database (identity, serial, AUTO_INCREMENT, SQLite's rowid key, computed). */
    generated: boolean;
    /** Computed from other columns: never written. */
    computed: boolean;
    /** A new table's key that counts up by itself. */
    autoIncrement?: boolean;
}

export interface IndexShape {
    name: string;
    columns: string[];
    unique: boolean;
    /** A PRIMARY KEY's or UNIQUE constraint's own index goes with the constraint. */
    origin: 'index' | 'unique' | 'primary';
    /** Postgres: the constraint that owns it. */
    constraint?: string;
}

export interface ForeignKeyShape {
    /** '' where the engine does not name it (SQLite). */
    name: string;
    columns: string[];
    /** The table it points at, by the key the rest of the app uses for it. */
    refTable: string;
    refColumns: string[];
    onDelete: string;
    onUpdate: string;
}

export interface TableShape {
    /** The bare table name, without its schema. */
    name: string;
    columns: ColumnShape[];
    indexes: IndexShape[];
    foreignKeys: ForeignKeyShape[];
}

export interface ColumnDraft extends ColumnShape {
    id: string;
    /** Its name in the database, or null for a new column. */
    original: string | null;
    dropped: boolean;
}

export interface IndexDraft extends IndexShape {
    id: string;
    existing: boolean;
    dropped: boolean;
}

export interface ForeignKeyDraft extends ForeignKeyShape {
    id: string;
    existing: boolean;
    dropped: boolean;
}

export interface TableDraft {
    name: string;
    columns: ColumnDraft[];
    indexes: IndexDraft[];
    foreignKeys: ForeignKeyDraft[];
}

export interface StructureContext {
    dialect: SqlDialect;
    quote(name: string): string;
    /** A name in the table's own schema, quoted: the table, the table renamed, an index. */
    named(bare: string): string;
    /** Another table, by its key, as REFERENCES writes it. */
    qualified(key: string): string;
    /** SQLite: the table's CREATE TABLE. MySQL: its SHOW CREATE TABLE. */
    createSql?: string;
    /** SQL Server: the constraint that holds each column's default, by column. */
    defaults?: Record<string, string>;
    /** SQL Server: the collation of each text column, which a changed column loses unless it is named. */
    collations?: Record<string, string>;
    /** SQLite: the indexes and triggers a rebuild has to make again. */
    dependents?: { type: 'index' | 'trigger'; name: string; sql: string }[];
}

export interface StructurePlan {
    statements: string[];
    /** What the review should say besides the SQL. */
    notes: string[];
    /** SQLite rebuilt the table and added a foreign key: check the rows against it afterwards. */
    checkForeignKeys: boolean;
    /**
     * SQLite's rebuild drops the old table once the copy holds its rows. The
     * review shows that statement as what it is, not as losing the table.
     */
    replacing?: string;
}

/** A draft that cannot be saved, in a sentence the editor shows. */
export class StructureError extends Error {}

let lastId = 0;
const nextId = () => `s${++lastId}`;

export function draftOf(shape: TableShape): TableDraft {
    return {
        name: shape.name,
        columns: shape.columns.map((c) => ({ ...c, id: nextId(), original: c.name, dropped: false })),
        indexes: shape.indexes.map((i) => ({ ...i, columns: [...i.columns], id: nextId(), existing: true, dropped: false })),
        foreignKeys: shape.foreignKeys.map((k) => ({ ...k, columns: [...k.columns], refColumns: [...k.refColumns], id: nextId(), existing: true, dropped: false })),
    };
}

/** The type a new column starts with. */
export function defaultType(dialect: SqlDialect): string {
    return { sqlite: 'TEXT', postgres: 'text', mysql: 'varchar(255)', mssql: 'nvarchar(255)', oracle: 'VARCHAR2(255)' }[dialect];
}

export function newColumn(dialect: SqlDialect, name = ''): ColumnDraft {
    return { id: nextId(), original: null, dropped: false, name, type: defaultType(dialect), nullable: true, defaultValue: '', primaryKey: false, generated: false, computed: false };
}

export function newIndex(table: string, columns: string[] = [], unique = false): IndexDraft {
    return { id: nextId(), existing: false, dropped: false, name: indexName(table, columns, unique), columns, unique, origin: 'index' };
}

export function newForeignKey(): ForeignKeyDraft {
    return { id: nextId(), existing: false, dropped: false, name: '', columns: [], refTable: '', refColumns: [], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' };
}

/** `orders_customer_id_idx`: what a new index is called until someone names it. */
export function indexName(table: string, columns: string[], unique: boolean): string {
    const base = [table, ...columns].join('_').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
    return `${base || 'index'}_${unique ? 'key' : 'idx'}`.slice(0, 63);
}

/** A new table: an `id` key that counts up by itself, in each engine's own way. */
export function newTableDraft(dialect: SqlDialect): TableDraft {
    const id: ColumnDraft = {
        ...newColumn(dialect, 'id'),
        type: dialect === 'sqlite' ? 'INTEGER' : dialect === 'oracle' ? 'NUMBER(19)' : 'bigint',
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
    };
    return { name: '', columns: [id], indexes: [], foreignKeys: [] };
}

/** A new name in a column list follows a rename, so new indexes and keys keep pointing at it. */
export function renameColumnIn(draft: TableDraft, from: string, to: string): TableDraft {
    const swap = (names: string[]) => names.map((n) => (n === from ? to : n));
    return {
        ...draft,
        indexes: draft.indexes.map((i) => (i.existing ? i : { ...i, columns: swap(i.columns) })),
        foreignKeys: draft.foreignKeys.map((k) => (k.existing ? k : { ...k, columns: swap(k.columns) })),
    };
}

// --- comparing ---------------------------------------------------------------

const sameType = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();
/** Postgres and Oracle keep names as quoted; the others match column names case-insensitively. */
const sameName = (a: string, b: string, dialect: SqlDialect) => (dialect === 'postgres' || dialect === 'oracle' ? a === b : a.toLowerCase() === b.toLowerCase());

interface ColumnChange {
    draft: ColumnDraft;
    before: ColumnShape;
    renamed: boolean;
    type: boolean;
    nullable: boolean;
    default: boolean;
}

interface Diff {
    dropped: ColumnShape[];
    added: ColumnDraft[];
    changed: ColumnChange[];
    /** Dropped on purpose. */
    droppedIndexes: IndexShape[];
    /** Indexes on a dropped column, which go with it. */
    indexesOfDropped: IndexShape[];
    addedIndexes: IndexDraft[];
    droppedKeys: ForeignKeyShape[];
    addedKeys: ForeignKeyDraft[];
    renamedTo: string | null;
}

const isModified = (c: ColumnChange) => c.type || c.nullable || c.default;

function diffOf(dialect: SqlDialect, before: TableShape, draft: TableDraft): Diff {
    const changed: ColumnChange[] = [];
    const dropped: ColumnShape[] = [];
    for (const column of draft.columns) {
        if (column.original === null) continue;
        const was = before.columns.find((c) => c.name === column.original);
        if (!was) throw new StructureError(`${column.original} is no longer in the table. Reload it and try again.`);
        if (column.dropped) {
            dropped.push(was);
            continue;
        }
        const change: ColumnChange = {
            draft: column,
            before: was,
            renamed: column.name.trim() !== was.name,
            type: !sameType(column.type, was.type),
            nullable: column.nullable !== was.nullable,
            default: column.defaultValue.trim() !== was.defaultValue.trim(),
        };
        if (column.primaryKey !== was.primaryKey) throw new StructureError("LiteDB does not change an existing table's primary key. Use the SQL editor for that.");
        if (was.generated && isModified(change) && (was.computed || dialect !== 'sqlite' || change.type)) {
            throw new StructureError(`${was.name} is filled in by the database, so LiteDB does not change its type, NULL or default.`);
        }
        if (change.renamed || isModified(change)) changed.push(change);
    }
    const goneNames = dropped.map((c) => c.name);
    const droppedIndexes = draft.indexes.filter((i) => i.existing && i.dropped).map(shapeOfIndex);
    const indexesOfDropped = before.indexes.filter(
        (i) => !droppedIndexes.some((d) => d.name === i.name) && i.columns.some((c) => goneNames.some((g) => sameName(g, c, dialect))),
    );
    for (const index of droppedIndexes) {
        if (index.origin === 'primary') throw new StructureError("LiteDB does not drop a table's primary key. Use the SQL editor for that.");
    }
    return {
        dropped,
        added: draft.columns.filter((c) => c.original === null && !c.dropped),
        changed,
        droppedIndexes,
        indexesOfDropped,
        addedIndexes: draft.indexes.filter((i) => !i.existing && !i.dropped),
        droppedKeys: draft.foreignKeys.filter((k) => k.existing && k.dropped).map(shapeOfKey),
        addedKeys: draft.foreignKeys.filter((k) => !k.existing && !k.dropped),
        renamedTo: draft.name.trim() !== before.name ? draft.name.trim() : null,
    };
}

const shapeOfIndex = (i: IndexDraft): IndexShape => ({ name: i.name, columns: i.columns, unique: i.unique, origin: i.origin, constraint: i.constraint });
const shapeOfKey = (k: ForeignKeyDraft): ForeignKeyShape => ({ name: k.name, columns: k.columns, refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete, onUpdate: k.onUpdate });

function isEmpty(d: Diff): boolean {
    return !d.dropped.length && !d.added.length && !d.changed.length && !d.droppedIndexes.length && !d.addedIndexes.length && !d.droppedKeys.length && !d.addedKeys.length && !d.renamedTo;
}

/** Whether the draft differs from the table at all. */
export function hasChanges(before: TableShape | null, draft: TableDraft, dialect: SqlDialect): boolean {
    if (!before) return true;
    try {
        return !isEmpty(diffOf(dialect, before, draft));
    } catch {
        return true;
    }
}

function validate(dialect: SqlDialect, before: TableShape | null, draft: TableDraft): void {
    if (!draft.name.trim()) throw new StructureError('Name the table.');
    const columns = draft.columns.filter((c) => !c.dropped);
    if (columns.length === 0) throw new StructureError('A table needs at least one column.');
    const seen: string[] = [];
    for (const column of columns) {
        const name = column.name.trim();
        if (!name) throw new StructureError('A column has no name.');
        if (seen.some((s) => sameName(s, name, dialect))) throw new StructureError(`Two columns are named ${name}.`);
        seen.push(name);
        if (!column.type.trim() && !(column.original !== null && dialect === 'sqlite')) throw new StructureError(`Give ${name} a type.`);
    }
    const has = (name: string) => seen.some((s) => sameName(s, name, dialect));
    for (const index of draft.indexes) {
        if (index.existing || index.dropped) continue;
        const label = index.name.trim() || 'The new index';
        if (!index.name.trim()) throw new StructureError('Name the new index.');
        if (index.columns.length === 0) throw new StructureError(`Choose the columns of ${label}.`);
        const missing = index.columns.find((c) => !has(c));
        if (missing) throw new StructureError(`${label} uses ${missing}, which is not a column of the table.`);
    }
    for (const key of draft.foreignKeys) {
        if (key.existing || key.dropped) continue;
        if (key.columns.length === 0 || !key.refTable || key.refColumns.length !== key.columns.length || key.refColumns.some((c) => !c)) {
            throw new StructureError('A new foreign key needs its columns, the table it points at and a column there for each.');
        }
        const missing = key.columns.find((c) => !has(c));
        if (missing) throw new StructureError(`The foreign key uses ${missing}, which is not a column of the table.`);
    }
    const keys = columns.filter((c) => c.primaryKey);
    for (const column of columns) {
        if (!column.autoIncrement || before) continue;
        if (!column.primaryKey || keys.length !== 1) throw new StructureError('Only a primary key of one column can count up by itself.');
        if (dialect === 'sqlite' && column.type.trim().toUpperCase() !== 'INTEGER') {
            throw new StructureError(`In SQLite a key that counts up by itself is an INTEGER. Change the type of ${column.name}.`);
        }
    }
}

// --- reading definitions -----------------------------------------------------

const TABLE_CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'KEY', 'INDEX', 'FULLTEXT', 'SPATIAL', 'EXCLUDE']);

interface Item {
    text: string;
    /** The column it defines, or null for a table constraint. */
    column: string | null;
}

interface Definition {
    items: Item[];
    /** What follows the closing parenthesis: WITHOUT ROWID, STRICT, ENGINE=... */
    tail: string;
}

const nameOf = (sql: string, t: SqlToken) => (t.kind === 'ident' ? t.value : sql.slice(t.start, t.end));

/** The parts of `CREATE TABLE name (part, part, ...) tail`. */
export function readDefinition(sql: string, dialect: SqlDialect): Definition | null {
    const tokens = tokenize(sql, dialect);
    const open = tokens.findIndex((t) => t.kind === 'punct' && t.value === '(' && t.depth === 0);
    if (open < 0) return null;
    const close = tokens.findIndex((t, i) => i > open && t.kind === 'punct' && t.value === ')' && t.depth === 0);
    if (close < 0) return null;
    const items: Item[] = [];
    let first = open + 1;
    for (let i = open + 1; i <= close; i++) {
        const t = tokens[i];
        if (i === close || (t.kind === 'punct' && t.value === ',' && t.depth === 1)) {
            if (i > first) {
                const head = tokens[first];
                const text = sql.slice(head.start, tokens[i - 1].end);
                const isColumn = head.kind === 'ident' || (head.kind === 'word' && !TABLE_CONSTRAINT.has(head.value));
                items.push({ text, column: isColumn ? nameOf(sql, head) : null });
            }
            first = i + 1;
        }
    }
    return { items, tail: sql.slice(tokens[close].end) };
}

/** The definition of one column, as the table's own CREATE TABLE writes it. */
export function columnDefinition(sql: string, dialect: SqlDialect, column: string): string | null {
    return readDefinition(sql, dialect)?.items.find((i) => i.column !== null && sameName(i.column, column, dialect))?.text ?? null;
}

/** Words that end a column's type: where its constraints and options begin. */
const AFTER_TYPE = new Set([
    'CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS',
    'AUTO_INCREMENT', 'AUTOINCREMENT', 'ON', 'COMMENT', 'CHARACTER', 'CHARSET', 'VISIBLE', 'INVISIBLE', 'STORAGE',
    'COLUMN_FORMAT', 'SRID', 'ENGINE_ATTRIBUTE', 'SECONDARY_ENGINE_ATTRIBUTE', 'KEY',
]);

/** A top-level keyword: one of `values`, or any word when none are given. */
const isWord = (t: SqlToken | undefined, ...values: string[]) => t?.kind === 'word' && t.depth === 0 && (values.length === 0 || values.includes(t.value));
const isPunct = (t: SqlToken | undefined, value: string) => t?.kind === 'punct' && t.value === value;

/** Index past the group that opens at `i`. */
function pastGroup(tokens: SqlToken[], i: number): number {
    const depth = tokens[i].depth;
    let j = i + 1;
    while (j < tokens.length && !(isPunct(tokens[j], ')') && tokens[j].depth === depth)) j++;
    return j + 1;
}

/** Index past the value that follows DEFAULT at `i`. */
function pastDefault(tokens: SqlToken[], i: number): number {
    let j = i + 1;
    if (isPunct(tokens[j], '-') || isPunct(tokens[j], '+')) j++;
    const t = tokens[j];
    if (!t) return j;
    if (isPunct(t, '(')) return pastGroup(tokens, j);
    const next = tokens[j + 1];
    // _utf8mb4'x', b'1', x'00ff': a prefix written against its string.
    if (t.kind === 'word' && next?.kind === 'string' && next.start === t.end) return j + 2;
    // now(), CURRENT_TIMESTAMP(3)
    if (t.kind === 'word' && isPunct(next, '(') && next.start === t.end) return pastGroup(tokens, j + 1);
    return j + 1;
}

const TEXT_TYPE = /\b(char|varchar|text|tinytext|mediumtext|longtext|enum|set|nchar|nvarchar)\b/i;

export interface DefinitionChange {
    name?: string;
    type?: string;
    nullable?: boolean;
    /** '' removes the default. */
    defaultValue?: string;
}

/**
 * A column definition with its name, type, NULL or default changed, and the
 * rest of it as it was.
 */
export function editDefinition(definition: string, dialect: SqlDialect, change: DefinitionChange, quote: (name: string) => string): string {
    const tokens = tokenize(definition, dialect);
    if (tokens.length === 0) throw new StructureError('A column definition is empty.');
    let typeEnd = 1;
    while (typeEnd < tokens.length && !(isWord(tokens[typeEnd]) && AFTER_TYPE.has(tokens[typeEnd].value))) typeEnd++;
    // MySQL: a character set and collation belong with the type.
    let optionsEnd = typeEnd;
    for (;;) {
        if (isWord(tokens[optionsEnd], 'CHARACTER') && isWord(tokens[optionsEnd + 1], 'SET')) optionsEnd += 3;
        else if (isWord(tokens[optionsEnd], 'CHARSET', 'COLLATE') && dialect === 'mysql') optionsEnd += 2;
        else break;
    }
    optionsEnd = Math.min(optionsEnd, tokens.length);

    // Where DEFAULT, NOT NULL and a lone NULL are.
    let defaultAt = -1;
    let defaultEnd = -1;
    let notNullAt = -1;
    let nullAt = -1;
    for (let i = typeEnd; i < tokens.length; i++) {
        if (isWord(tokens[i], 'DEFAULT') && defaultAt < 0 && pastDefault(tokens, i) > i + 1) {
            defaultAt = i;
            defaultEnd = pastDefault(tokens, i);
            i = defaultEnd - 1;
        } else if (isWord(tokens[i], 'NOT') && isWord(tokens[i + 1], 'NULL')) {
            notNullAt = i;
            i++;
        } else if (isWord(tokens[i], 'NULL') && nullAt < 0) {
            nullAt = i;
        } else if (isWord(tokens[i], 'AS', 'GENERATED', 'CHECK', 'REFERENCES') || isWord(tokens[i], 'ON')) {
            // Past here, NULL and DEFAULT belong to an expression or a foreign key action.
            if (!isWord(tokens[i], 'ON')) break;
            i += isWord(tokens[i + 2], 'SET', 'NO') ? 3 : 2;
        }
    }

    const edits: { from: number; to: number; text: string }[] = [];
    /** Remove tokens [a, b) with the space before them. */
    const remove = (a: number, b: number) => edits.push({ from: tokens[a - 1].end, to: tokens[b - 1].end, text: '' });
    const inserts: string[] = [];

    if (change.name !== undefined) edits.push({ from: tokens[0].start, to: tokens[0].end, text: quote(change.name) });
    if (change.type !== undefined) {
        if (typeEnd > 1) edits.push({ from: tokens[1].start, to: tokens[typeEnd - 1].end, text: change.type.trim() });
        else edits.push({ from: tokens[0].end, to: tokens[0].end, text: ` ${change.type.trim()}` });
        if (dialect === 'mysql' && optionsEnd > typeEnd && !TEXT_TYPE.test(change.type)) remove(typeEnd, optionsEnd);
    }
    if (change.nullable === true) {
        if (notNullAt >= 0) remove(notNullAt, notNullAt + 2);
    } else if (change.nullable === false) {
        if (nullAt >= 0) edits.push({ from: tokens[nullAt].start, to: tokens[nullAt].end, text: 'NOT NULL' });
        else if (notNullAt < 0) inserts.push('NOT NULL');
    }
    if (change.defaultValue !== undefined) {
        const value = change.defaultValue.trim();
        if (!value) {
            if (defaultAt >= 0) remove(defaultAt, defaultEnd);
        } else if (defaultAt >= 0) {
            edits.push({ from: tokens[defaultAt + 1].start, to: tokens[defaultEnd - 1].end, text: defaultExpression(value, dialect) });
        } else {
            inserts.push(`DEFAULT ${defaultExpression(value, dialect)}`);
        }
    }
    if (inserts.length) {
        const at = tokens[Math.max(optionsEnd, 1) - 1].end;
        edits.push({ from: at, to: at, text: ` ${inserts.join(' ')}` });
    }

    let out = definition;
    for (const edit of edits.sort((a, b) => b.from - a.from || b.to - a.to)) {
        out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
    }
    return out;
}

/** The default a column definition gives, as written, or null when it gives none. */
export function definitionDefault(definition: string, dialect: SqlDialect): string | null {
    const tokens = tokenize(definition, dialect);
    for (let i = 1; i < tokens.length; i++) {
        if (isWord(tokens[i], 'AS', 'GENERATED', 'CHECK', 'REFERENCES')) return null;
        if (isWord(tokens[i], 'DEFAULT')) {
            const end = Math.min(pastDefault(tokens, i), tokens.length);
            return end > i + 1 ? definition.slice(tokens[i + 1].start, tokens[end - 1].end) : null;
        }
    }
    return null;
}

const PLAIN_DEFAULTS = new Set(['NULL', 'TRUE', 'FALSE', 'CURRENT_TIME', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'LOCALTIME', 'LOCALTIMESTAMP']);

/**
 * A default as the engine takes it after DEFAULT. SQLite and MySQL take a
 * literal as it is and want anything else in parentheses; the others take any
 * expression.
 */
export function defaultExpression(text: string, dialect: SqlDialect): string {
    const value = text.trim();
    if ((dialect !== 'sqlite' && dialect !== 'mysql') || !value) return value;
    const tokens = tokenize(value, dialect);
    const [a, b] = tokens;
    if (tokens.length === 1 && (a.kind === 'string' || a.kind === 'number' || (a.kind === 'word' && PLAIN_DEFAULTS.has(a.value)))) return value;
    if (tokens.length === 2 && (isPunct(a, '-') || isPunct(a, '+')) && b.kind === 'number') return value;
    if (tokens.length === 2 && a.kind === 'word' && b.kind === 'string' && b.start === a.end) return value;
    if (isPunct(a, '(') && pastGroup(tokens, 0) === tokens.length) return value;
    if (dialect === 'mysql' && a.kind === 'word' && ['CURRENT_TIMESTAMP', 'NOW', 'LOCALTIME', 'LOCALTIMESTAMP'].includes(a.value) && isPunct(b, '(') && pastGroup(tokens, 1) === tokens.length) {
        return value;
    }
    return `(${value})`;
}

// --- writing -----------------------------------------------------------------

function newDefinition(ctx: StructureContext, column: ColumnDraft, notNull = !column.nullable): string {
    const parts = [ctx.quote(column.name.trim()), column.type.trim()];
    const value = column.defaultValue.trim() ? `DEFAULT ${defaultExpression(column.defaultValue, ctx.dialect)}` : '';
    // Oracle takes the default before any constraint, NOT NULL included.
    if (ctx.dialect === 'oracle') parts.push(value);
    if (notNull) parts.push('NOT NULL');
    // Left out, a setting of the session decides.
    else if (ctx.dialect === 'mssql') parts.push('NULL');
    if (ctx.dialect !== 'oracle') parts.push(value);
    return parts.filter(Boolean).join(' ');
}

function foreignKeyClause(ctx: StructureContext, key: ForeignKeyShape): string {
    const named = key.name.trim() ? `CONSTRAINT ${ctx.quote(key.name.trim())} ` : '';
    const action = (on: 'DELETE' | 'UPDATE', value: string) =>
        value && value !== 'NO ACTION' && fkActions(ctx.dialect, on === 'DELETE' ? 'delete' : 'update').includes(value) ? ` ON ${on} ${value}` : '';
    return (
        `${named}FOREIGN KEY (${key.columns.map(ctx.quote).join(', ')}) REFERENCES ${ctx.qualified(key.refTable)} (${key.refColumns.map(ctx.quote).join(', ')})` +
        action('DELETE', key.onDelete) +
        action('UPDATE', key.onUpdate)
    );
}

const createIndex = (ctx: StructureContext, table: string, index: IndexShape) =>
    // Oracle makes an index in the user's own schema unless told where; the others keep it with its table.
    `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${ctx.dialect === 'oracle' ? ctx.named(index.name.trim()) : ctx.quote(index.name.trim())} ON ${table} (${index.columns.map(ctx.quote).join(', ')})`;

/** The statements that make the table look like the draft, or a StructureError saying why they cannot. */
export function planStructure(ctx: StructureContext, before: TableShape | null, written: TableDraft): StructurePlan {
    const draft = ctx.dialect === 'oracle' ? inUpperCase(before, written) : written;
    validate(ctx.dialect, before, draft);
    if (!before) return createPlan(ctx, draft);
    const diff = diffOf(ctx.dialect, before, draft);
    if (isEmpty(diff)) return { statements: [], notes: [], checkForeignKeys: false };
    if (ctx.dialect === 'postgres') return postgresPlan(ctx, before, diff);
    if (ctx.dialect === 'mysql') return mysqlPlan(ctx, before, diff);
    if (ctx.dialect === 'mssql') return mssqlPlan(ctx, before, diff);
    if (ctx.dialect === 'oracle') return oraclePlan(ctx, before, diff);
    return sqlitePlan(ctx, before, diff);
}

/**
 * New names as Oracle would keep them if they were written without quotes:
 * `orders` is ORDERS, which every tool can then write either way. A name with
 * a capital or a space in it is taken as meant.
 */
export const nameToCreate = (name: string, dialect: SqlDialect): string =>
    dialect === 'oracle' && /^\s*[a-z][a-z0-9_$#]*\s*$/.test(name) ? name.trim().toUpperCase() : name;

function inUpperCase(before: TableShape | null, draft: TableDraft): TableDraft {
    const fold = (name: string) => nameToCreate(name, 'oracle');
    const renamed = new Map<string, string>();
    const columns = draft.columns.map((c) => {
        const name = c.name.trim() === c.original ? c.name : fold(c.name);
        if (!c.dropped) renamed.set(c.name.trim(), name);
        return { ...c, name };
    });
    const inTable = (names: string[]) => names.map((n) => renamed.get(n.trim()) ?? n);
    return {
        name: before && draft.name.trim() === before.name ? draft.name : fold(draft.name),
        columns,
        indexes: draft.indexes.map((i) => (i.existing ? i : { ...i, name: fold(i.name), columns: inTable(i.columns) })),
        foreignKeys: draft.foreignKeys.map((k) => (k.existing ? k : { ...k, name: fold(k.name), columns: inTable(k.columns) })),
    };
}

function createPlan(ctx: StructureContext, draft: TableDraft): StructurePlan {
    const columns = draft.columns.filter((c) => !c.dropped);
    const keys = columns.filter((c) => c.primaryKey);
    const table = ctx.named(draft.name.trim());
    const parts = columns.map((column) => {
        if (!column.primaryKey || keys.length !== 1) return newDefinition(ctx, column, !column.nullable || column.primaryKey);
        if (!column.autoIncrement) return `${newDefinition(ctx, column, true)} PRIMARY KEY`;
        const name = ctx.quote(column.name.trim());
        if (ctx.dialect === 'sqlite') return `${name} INTEGER PRIMARY KEY`;
        if (ctx.dialect === 'postgres' || ctx.dialect === 'oracle') return `${name} ${column.type.trim()} GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`;
        if (ctx.dialect === 'mssql') return `${name} ${column.type.trim()} NOT NULL IDENTITY(1,1) PRIMARY KEY`;
        return `${name} ${column.type.trim()} NOT NULL AUTO_INCREMENT PRIMARY KEY`;
    });
    if (keys.length > 1) parts.push(`PRIMARY KEY (${keys.map((c) => ctx.quote(c.name.trim())).join(', ')})`);
    const indexes = draft.indexes.filter((i) => !i.dropped);
    // MySQL commits after each statement: its indexes go inside the CREATE TABLE.
    if (ctx.dialect === 'mysql') {
        for (const index of indexes) parts.push(`${index.unique ? 'UNIQUE ' : ''}INDEX ${ctx.quote(index.name.trim())} (${index.columns.map(ctx.quote).join(', ')})`);
    }
    for (const key of draft.foreignKeys.filter((k) => !k.dropped)) parts.push(foreignKeyClause(ctx, key));
    const statements = [`CREATE TABLE ${table} (\n  ${parts.join(',\n  ')}\n)`];
    if (ctx.dialect !== 'mysql') statements.push(...indexes.map((index) => createIndex(ctx, table, index)));
    return { statements, notes: [], checkForeignKeys: false };
}

function goneWith(diff: Diff): string[] {
    return diff.indexesOfDropped.map((i) => {
        const column = i.columns.find((c) => diff.dropped.some((d) => d.name.toLowerCase() === c.toLowerCase())) ?? i.columns[0];
        return `The index ${i.name} goes with the column ${column}.`;
    });
}

function postgresPlan(ctx: StructureContext, before: TableShape, diff: Diff): StructurePlan {
    const table = ctx.named(before.name);
    const q = ctx.quote;
    const statements: string[] = [];
    for (const change of diff.changed) {
        if (change.renamed) statements.push(`ALTER TABLE ${table} RENAME COLUMN ${q(change.before.name)} TO ${q(change.draft.name.trim())}`);
    }
    for (const index of diff.droppedIndexes) {
        if (index.origin === 'index') statements.push(`DROP INDEX ${ctx.named(index.name)}`);
    }
    const actions: string[] = [];
    for (const key of diff.droppedKeys) actions.push(`DROP CONSTRAINT ${q(key.name)}`);
    for (const index of diff.droppedIndexes) {
        if (index.origin === 'unique') actions.push(`DROP CONSTRAINT ${q(index.constraint ?? index.name)}`);
    }
    for (const column of diff.dropped) actions.push(`DROP COLUMN ${q(column.name)}`);
    for (const column of diff.added) actions.push(`ADD COLUMN ${newDefinition(ctx, column)}`);
    for (const change of diff.changed) {
        const name = q(change.draft.name.trim());
        const type = change.draft.type.trim();
        if (change.type) actions.push(`ALTER COLUMN ${name} TYPE ${type} USING ${name}::${type}`);
        if (change.nullable) actions.push(`ALTER COLUMN ${name} ${change.draft.nullable ? 'DROP' : 'SET'} NOT NULL`);
        if (change.default) {
            const value = change.draft.defaultValue.trim();
            actions.push(value ? `ALTER COLUMN ${name} SET DEFAULT ${value}` : `ALTER COLUMN ${name} DROP DEFAULT`);
        }
    }
    for (const key of diff.addedKeys) actions.push(`ADD ${foreignKeyClause(ctx, key)}`);
    if (actions.length) statements.push(`ALTER TABLE ${table}\n  ${actions.join(',\n  ')}`);
    for (const index of diff.addedIndexes) statements.push(createIndex(ctx, table, index));
    if (diff.renamedTo) statements.push(`ALTER TABLE ${table} RENAME TO ${q(diff.renamedTo)}`);
    return { statements, notes: goneWith(diff), checkForeignKeys: false };
}

function mysqlPlan(ctx: StructureContext, before: TableShape, diff: Diff): StructurePlan {
    const q = ctx.quote;
    const actions: string[] = [];
    for (const key of diff.droppedKeys) actions.push(`DROP FOREIGN KEY ${q(key.name)}`);
    for (const index of diff.droppedIndexes) actions.push(`DROP INDEX ${q(index.name)}`);
    for (const column of diff.dropped) actions.push(`DROP COLUMN ${q(column.name)}`);
    for (const change of diff.changed) {
        const name = change.draft.name.trim();
        if (!isModified(change)) {
            actions.push(`RENAME COLUMN ${q(change.before.name)} TO ${q(name)}`);
            continue;
        }
        const definition = ctx.createSql ? columnDefinition(ctx.createSql, 'mysql', change.before.name) : null;
        if (!definition) throw new StructureError(`LiteDB could not read the definition of ${change.before.name}.`);
        const edited = editDefinition(
            definition,
            'mysql',
            {
                name: change.renamed ? name : undefined,
                type: change.type ? change.draft.type : undefined,
                nullable: change.nullable ? change.draft.nullable : undefined,
                defaultValue: change.default ? change.draft.defaultValue : undefined,
            },
            q,
        );
        actions.push(change.renamed ? `CHANGE COLUMN ${q(change.before.name)} ${edited}` : `MODIFY COLUMN ${edited}`);
    }
    for (const column of diff.added) actions.push(`ADD COLUMN ${newDefinition(ctx, column)}`);
    for (const index of diff.addedIndexes) actions.push(`ADD ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name.trim())} (${index.columns.map(q).join(', ')})`);
    for (const key of diff.addedKeys) actions.push(`ADD ${foreignKeyClause(ctx, key)}`);
    if (diff.renamedTo) actions.push(`RENAME TO ${ctx.named(diff.renamedTo)}`);
    return { statements: [`ALTER TABLE ${ctx.named(before.name)}\n  ${actions.join(',\n  ')}`], notes: goneWith(diff), checkForeignKeys: false };
}

/** `EXEC sp_rename`, which takes the old name quoted and the new one bare. */
const mssqlRename = (from: string, to: string, what?: 'COLUMN') =>
    `EXEC sp_rename ${textLiteral(from, 'mssql')}, ${textLiteral(to, 'mssql')}${what ? `, ${textLiteral(what, 'mssql')}` : ''}`;

function mssqlPlan(ctx: StructureContext, before: TableShape, diff: Diff): StructurePlan {
    const table = ctx.named(before.name);
    const q = ctx.quote;
    const alter = (action: string) => `ALTER TABLE ${table} ${action}`;
    const statements: string[] = [];
    const notes: string[] = [];
    const gone = (names: string[]) => names.find((c) => diff.dropped.some((d) => sameName(d.name, c, 'mssql')));

    // A column does not go while anything still uses it.
    const keysOfDropped = before.foreignKeys.filter((k) => gone(k.columns) && !diff.droppedKeys.some((d) => d.name === k.name));
    for (const key of [...diff.droppedKeys, ...keysOfDropped]) statements.push(alter(`DROP CONSTRAINT ${q(key.name)}`));
    for (const index of [...diff.droppedIndexes, ...diff.indexesOfDropped]) {
        statements.push(index.origin === 'index' ? `DROP INDEX ${q(index.name)} ON ${table}` : alter(`DROP CONSTRAINT ${q(index.constraint ?? index.name)}`));
    }
    notes.push(...keysOfDropped.map((k) => `The foreign key ${k.name} goes with the column ${gone(k.columns)}.`), ...goneWith(diff));

    const constraint = (column: string) => ctx.defaults?.[column];
    for (const column of diff.dropped) {
        const held = constraint(column.name);
        if (held) statements.push(alter(`DROP CONSTRAINT ${q(held)}`));
    }
    if (diff.dropped.length) statements.push(alter(`DROP COLUMN ${diff.dropped.map((c) => q(c.name)).join(', ')}`));

    for (const change of diff.changed) {
        const name = q(change.before.name);
        const held = constraint(change.before.name);
        const redefined = change.type || change.nullable;
        const value = change.draft.defaultValue.trim();
        if (held && (change.type || change.default)) statements.push(alter(`DROP CONSTRAINT ${q(held)}`));
        if (redefined) {
            const type = change.draft.type.trim();
            const collation = ctx.collations?.[change.before.name];
            const collate = collation && TEXT_TYPE.test(type) && !/\bcollate\b/i.test(type) ? ` COLLATE ${collation}` : '';
            statements.push(alter(`ALTER COLUMN ${name} ${type}${collate} ${change.draft.nullable ? 'NULL' : 'NOT NULL'}`));
        }
        if (value && (change.default || (held && change.type))) {
            // One that only made way for the new type comes back under its own name.
            const named = held && !change.default ? `CONSTRAINT ${q(held)} ` : '';
            statements.push(alter(`ADD ${named}DEFAULT ${defaultExpression(value, 'mssql')} FOR ${name}`));
        }
    }
    if (diff.added.length) statements.push(alter(`ADD ${diff.added.map((c) => newDefinition(ctx, c)).join(', ')}`));
    for (const change of diff.changed) {
        if (change.renamed) statements.push(mssqlRename(`${table}.${q(change.before.name)}`, change.draft.name.trim(), 'COLUMN'));
    }
    for (const key of diff.addedKeys) statements.push(alter(`ADD ${foreignKeyClause(ctx, key)}`));
    for (const index of diff.addedIndexes) statements.push(createIndex(ctx, table, index));
    if (diff.renamedTo) statements.push(mssqlRename(table, diff.renamedTo));
    if (diff.renamedTo || diff.changed.some((c) => c.renamed)) notes.push('SQL Server does not change views, procedures and triggers that use the old name.');
    return { statements, notes, checkForeignKeys: false };
}

function oraclePlan(ctx: StructureContext, before: TableShape, diff: Diff): StructurePlan {
    const table = ctx.named(before.name);
    const q = ctx.quote;
    const alter = (action: string) => `ALTER TABLE ${table} ${action}`;
    const statements: string[] = [];
    // What the rows can refuse comes first, so a change that fails has most likely changed nothing.
    const redefined = diff.changed.filter(isModified).map((change) => {
        const parts = [q(change.before.name)];
        if (change.type) parts.push(change.draft.type.trim());
        // There is no dropping a default: NULL is what a column without one gives.
        if (change.default) parts.push(`DEFAULT ${change.draft.defaultValue.trim() || 'NULL'}`);
        // Saying what a column already is, Oracle refuses.
        if (change.nullable) parts.push(change.draft.nullable ? 'NULL' : 'NOT NULL');
        return parts.join(' ');
    });
    const columns = [
        ...(diff.added.length ? [`ADD (${diff.added.map((c) => newDefinition(ctx, c)).join(', ')})`] : []),
        ...(redefined.length ? [`MODIFY (${redefined.join(', ')})`] : []),
    ];
    if (columns.length) statements.push(alter(columns.join(' ')));
    for (const key of diff.droppedKeys) statements.push(alter(`DROP CONSTRAINT ${q(key.name)}`));
    for (const index of diff.droppedIndexes) {
        statements.push(index.origin === 'index' ? `DROP INDEX ${ctx.named(index.name)}` : alter(`DROP CONSTRAINT ${q(index.constraint ?? index.name)}`));
    }
    if (diff.dropped.length) statements.push(alter(`DROP (${diff.dropped.map((c) => q(c.name)).join(', ')})`));
    for (const change of diff.changed) {
        if (change.renamed) statements.push(alter(`RENAME COLUMN ${q(change.before.name)} TO ${q(change.draft.name.trim())}`));
    }
    for (const key of diff.addedKeys) statements.push(alter(`ADD ${foreignKeyClause(ctx, key)}`));
    for (const index of diff.addedIndexes) statements.push(createIndex(ctx, table, index));
    if (diff.renamedTo) statements.push(alter(`RENAME TO ${q(diff.renamedTo)}`));
    const notes = goneWith(diff);
    if (statements.length > 1) notes.push('Oracle saves each of these as it runs. If one fails, the ones before it stay.');
    return { statements, notes, checkForeignKeys: false };
}

/** What SQLite's ADD COLUMN cannot do, so a new column needs the table rebuilt. */
function needsRebuildToAdd(column: ColumnDraft): boolean {
    if (column.primaryKey) return true;
    const value = column.defaultValue.trim();
    if (!column.nullable && !value) return true;
    // Neither CURRENT_TIME and its kin nor an expression in parentheses.
    return /^\(|^current_(time|date|timestamp)$/i.test(value);
}

function sqlitePlan(ctx: StructureContext, before: TableShape, diff: Diff): StructurePlan {
    const q = ctx.quote;
    const table = ctx.named(before.name);
    const rebuild = diff.changed.some(isModified) || diff.droppedKeys.length > 0 || diff.addedKeys.length > 0 || diff.added.some(needsRebuildToAdd);
    const statements: string[] = [];
    const notes: string[] = [];
    // SQLite will not drop a column an index uses: the index goes first.
    for (const index of [...diff.droppedIndexes, ...diff.indexesOfDropped]) {
        if (index.origin !== 'index') {
            if (diff.droppedIndexes.includes(index)) throw new StructureError(`${index.name} belongs to a UNIQUE or PRIMARY KEY constraint, which SQLite cannot drop without the column.`);
            continue;
        }
        statements.push(`DROP INDEX ${ctx.named(index.name)}`);
    }
    notes.push(...diff.indexesOfDropped.filter((i) => i.origin === 'index').map((i) => `The index ${i.name} is dropped first: SQLite does not drop a column an index uses.`));
    if (!rebuild) {
        for (const change of diff.changed) statements.push(`ALTER TABLE ${table} RENAME COLUMN ${q(change.before.name)} TO ${q(change.draft.name.trim())}`);
        for (const column of diff.dropped) statements.push(`ALTER TABLE ${table} DROP COLUMN ${q(column.name)}`);
        for (const column of diff.added) statements.push(`ALTER TABLE ${table} ADD COLUMN ${newDefinition(ctx, column)}`);
    } else {
        if (diff.changed.some((c) => c.renamed)) {
            throw new StructureError('SQLite rebuilds the table for these changes, and a column rename cannot go with them. Save the rename on its own first.');
        }
        // Dropped in place first: SQLite refuses when a view or trigger still uses the column.
        for (const column of diff.dropped) statements.push(`ALTER TABLE ${table} DROP COLUMN ${q(column.name)}`);
        statements.push(...rebuildStatements(ctx, before, diff));
        const what = [
            diff.changed.some((c) => c.type) && 'a type',
            diff.changed.some((c) => c.nullable) && 'NOT NULL',
            diff.changed.some((c) => c.default) && 'a default',
            (diff.addedKeys.length > 0 || diff.droppedKeys.length > 0) && 'a foreign key',
            diff.added.some(needsRebuildToAdd) && 'a column like this one',
        ].filter(Boolean);
        notes.push(
            `SQLite cannot change ${what.join(', ') || 'this'} in place, so LiteDB copies ${before.name} into a new table with the change, drops the old one and gives the copy its name. Its indexes and triggers are made again. Undo puts the old table back.`,
        );
    }
    for (const index of diff.addedIndexes) statements.push(createIndex(ctx, table, index));
    if (diff.renamedTo) statements.push(`ALTER TABLE ${table} RENAME TO ${q(diff.renamedTo)}`);
    return { statements, notes, checkForeignKeys: rebuild && diff.addedKeys.length > 0, replacing: rebuild ? `DROP TABLE ${table}` : undefined };
}

/** Index past a REFERENCES clause that starts at `i`, with its actions. */
function pastReferences(tokens: SqlToken[], i: number): number {
    let j = i + 1;
    while (tokens[j] && (tokens[j].kind === 'word' || tokens[j].kind === 'ident') && !isWord(tokens[j], 'ON', 'MATCH', 'NOT', 'DEFERRABLE')) {
        j++;
        if (isPunct(tokens[j], '.')) j++;
        else break;
    }
    if (isPunct(tokens[j], '(')) j = pastGroup(tokens, j);
    for (;;) {
        if (isWord(tokens[j], 'ON')) j += isWord(tokens[j + 2], 'SET', 'NO') ? 4 : 3;
        else if (isWord(tokens[j], 'MATCH')) j += 2;
        else if (isWord(tokens[j], 'NOT') && isWord(tokens[j + 1], 'DEFERRABLE')) j += 2;
        else if (isWord(tokens[j], 'DEFERRABLE')) j += 1;
        else if (isWord(tokens[j], 'INITIALLY')) j += 2;
        else return j;
    }
}

/** The table a REFERENCES at `i` names, unquoted. */
function referencedTable(text: string, tokens: SqlToken[], i: number): string {
    let j = i + 1;
    let name = '';
    while (tokens[j] && (tokens[j].kind === 'word' || tokens[j].kind === 'ident')) {
        name = nameOf(text, tokens[j]);
        if (isPunct(tokens[j + 1], '.')) j += 2;
        else break;
    }
    return name;
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x.toLowerCase() === b[i].toLowerCase());

/** The CREATE TABLE text without `key`, which it declares on a column or as a table constraint. */
function withoutKey(items: Item[], key: ForeignKeyShape): Item[] {
    const target = key.refTable.split('.').pop()!.toLowerCase();
    for (let n = 0; n < items.length; n++) {
        const item = items[n];
        const tokens = tokenize(item.text, 'sqlite');
        if (item.column === null) {
            const fk = tokens.findIndex((t) => isWord(t, 'FOREIGN'));
            const refs = tokens.findIndex((t) => isWord(t, 'REFERENCES'));
            if (fk < 0 || refs < 0 || !isPunct(tokens[fk + 2], '(')) continue;
            const columns = tokens.slice(fk + 3, pastGroup(tokens, fk + 2) - 1).filter((t) => t.kind !== 'punct').map((t) => nameOf(item.text, t));
            if (sameList(columns, key.columns) && referencedTable(item.text, tokens, refs).toLowerCase() === target) {
                return items.filter((_, i) => i !== n);
            }
        } else if (key.columns.length === 1 && item.column.toLowerCase() === key.columns[0].toLowerCase()) {
            const refs = tokens.findIndex((t) => isWord(t, 'REFERENCES'));
            if (refs < 0 || referencedTable(item.text, tokens, refs).toLowerCase() !== target) continue;
            const from = isWord(tokens[refs - 2], 'CONSTRAINT') ? refs - 2 : refs;
            const to = pastReferences(tokens, refs);
            const text = item.text.slice(0, tokens[from - 1].end) + item.text.slice(tokens[to - 1].end);
            return items.map((it, i) => (i === n ? { ...it, text } : it));
        }
    }
    throw new StructureError(`LiteDB could not find the foreign key on ${key.columns.join(', ')} in the table's definition.`);
}

function rebuildStatements(ctx: StructureContext, before: TableShape, diff: Diff): string[] {
    const q = ctx.quote;
    const definition = ctx.createSql ? readDefinition(ctx.createSql, 'sqlite') : null;
    if (!definition) throw new StructureError(`LiteDB could not read how ${before.name} is defined.`);
    const gone = (name: string) => diff.dropped.some((c) => sameName(c.name, name, 'sqlite'));
    let items = definition.items.filter((i) => i.column === null || !gone(i.column));
    for (const key of diff.droppedKeys) items = withoutKey(items, key);
    items = items.map((item) => {
        const change = item.column === null ? null : diff.changed.find((c) => sameName(c.before.name, item.column!, 'sqlite'));
        if (!change) return item;
        return {
            ...item,
            text: editDefinition(
                item.text,
                'sqlite',
                {
                    type: change.type ? change.draft.type : undefined,
                    nullable: change.nullable ? change.draft.nullable : undefined,
                    defaultValue: change.default ? change.draft.defaultValue : undefined,
                },
                q,
            ),
        };
    });
    // New columns go after the last column: SQLite wants columns before table constraints.
    const lastColumn = items.reduce((last, item, i) => (item.column !== null ? i : last), -1);
    const added = diff.added.map((c) => ({ text: newDefinition(ctx, c), column: c.name }));
    items = [...items.slice(0, lastColumn + 1), ...added, ...items.slice(lastColumn + 1), ...diff.addedKeys.map((k) => ({ text: foreignKeyClause(ctx, k), column: null }))];

    const kept = before.columns.filter((c) => !gone(c.name) && !c.computed);
    const keys = before.columns.filter((c) => c.primaryKey);
    const rowidAlias = keys.length === 1 && keys[0].type.trim().toUpperCase() === 'INTEGER';
    const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(definition.tail);
    const copied = [...(rowidAlias || withoutRowid ? [] : ['rowid']), ...kept.map((c) => q(c.name))].join(', ');
    const temporary = q(`litedb_rebuild_${before.name}`);
    const dropped = new Set([...diff.droppedIndexes, ...diff.indexesOfDropped].map((i) => i.name.toLowerCase()));
    const again = (ctx.dependents ?? []).filter((d) => d.type === 'trigger' || !dropped.has(d.name.toLowerCase())).map((d) => d.sql);
    return [
        // Without it, renaming the copy would rewrite views and triggers to point at the table just dropped.
        'PRAGMA legacy_alter_table = ON',
        `CREATE TABLE ${temporary} (\n  ${items.map((i) => i.text).join(',\n  ')}\n)${definition.tail}`,
        `INSERT INTO ${temporary} (${copied}) SELECT ${copied} FROM ${ctx.named(before.name)}`,
        `DROP TABLE ${ctx.named(before.name)}`,
        `ALTER TABLE ${temporary} RENAME TO ${q(before.name)}`,
        ...again,
        'PRAGMA legacy_alter_table = OFF',
    ];
}
