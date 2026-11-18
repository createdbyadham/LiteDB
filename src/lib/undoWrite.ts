// Undo for a write, whoever made it: you in the editor or the grid, an
// import, Text to SQL, or an agent.
//
// Before an UPDATE or DELETE runs, the rows it is about to touch are saved,
// keyed by primary key (or SQLite's rowid), next to the audit log; for an
// UPDATE also the values it is about to write. For a SQLite INSERT, the rowids
// the new rows get; for a Postgres INSERT, the new rows themselves, returned
// by the statement. CREATE TABLE, INDEX and VIEW note the name to drop again;
// DROP saves the definition (and for a SQLite table, its rows) to rebuild it.
// The audit entry links to the file, and Undo in the Audit panel puts it back.
//
// Undo restores only what is still as the write left it. A deleted row whose
// key has been reused, an updated or inserted row someone has changed again,
// a created table that holds rows it did not have, or a dropped name that is
// in use again, is left alone, so undo never overwrites newer work. Cascades
// and triggers are not undone: only the rows of the table the statement named.
//
// Free of Node, browser and Tauri imports: the server, the app and the
// self-test share it.

import type { SqlDialect } from './schemaTypes';
import { sqlLiteral } from './db/sqlLiteral';
import { quoteIdent } from './types';

export const UNDO_VERSION = 1;
/** Next to the audit log: `<audit folder>/undo/<id>.json`. */
export const UNDO_FOLDER = 'undo';
/** Above this, a write is not saved for undo: the file would be a database of its own. */
export const UNDO_MAX_ROWS = 5000;
/** Keys per check, and rows per restoring INSERT. */
const CHUNK = 200;

export type Encoded = null | number | string | boolean | { $blob: string } | { $bigint: string };

export type UndoKind = 'delete' | 'update' | 'insert' | 'create' | 'drop';

/** What a CREATE or DROP record is about. */
export type UndoObject = 'table' | 'index' | 'view';

export interface UndoRecord {
    version: typeof UNDO_VERSION;
    id: string;
    kind: UndoKind;
    /** As the statement wrote it, so it can be used in SQL again. */
    table: string;
    dialect: SqlDialect;
    connectionId: string;
    /** The statement that ran. */
    sql: string;
    /** Key columns; `rowid` for a SQLite table without a primary key. */
    key: string[];
    /** The saved rows' columns, in order. */
    columns: string[];
    rows: Encoded[][];
    /** UPDATE: the columns it set, and per row the values it was about to write. */
    assigned?: string[];
    after?: Encoded[][];
    /**
     * SQLite INSERT: the new rows' rowids are greater than `after` and at most
     * `upTo`. Without it, an INSERT record holds the new rows themselves in
     * `rows`, keyed by `key` (a Postgres INSERT, which returned them).
     */
    rowids?: { after: number; upTo: number };
    /** CREATE and DROP: the kind of object. `table` holds its name as written. */
    object?: UndoObject;
    /** CREATE and DROP on SQLite: the bare name, to look it up in sqlite_master. */
    lookup?: string;
    /** CREATE and DROP on SQLite: the schema it is in, when not `main`. */
    schema?: string | null;
    /** CREATE TABLE: the rows it held just after; undo drops it only while it still holds that many. */
    expectRows?: number;
    /**
     * DROP: the statements that make it again. The first creates the object;
     * the rest (a table's indexes and triggers) run after its rows are back,
     * so a trigger does not fire on them.
     */
    definition?: string[];
    capturedAt: string;
    /** Set by the app once undone, so it cannot be undone twice. */
    undoneAt?: string;
}

// --- values -------------------------------------------------------------------

function toBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** A value as the file stores it, or undefined when it cannot be put back faithfully (arrays). */
export function encodeValue(value: unknown): Encoded | undefined {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return { $bigint: value.toString() };
    if (value instanceof Uint8Array) return { $blob: toBase64(value) };
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return undefined;
    if (typeof value === 'object') return JSON.stringify(value);
    return undefined;
}

export function decodeValue(value: Encoded): unknown {
    if (value === null || typeof value !== 'object') return value;
    if ('$blob' in value) return fromBase64(value.$blob);
    if ('$bigint' in value) return BigInt(value.$bigint);
    return null;
}

/** JSON read back as an object, a date as a Date: compared as the text the file keeps. */
function plain(value: unknown): unknown {
    if (value instanceof Date) return value.toISOString();
    if (value && typeof value === 'object' && !(value instanceof Uint8Array)) return JSON.stringify(value);
    return value;
}

/** Equal as data: 12.5 and "12.50" are the same number, whichever driver read them. */
function sameValue(x: unknown, y: unknown): boolean {
    const a = plain(x);
    const b = plain(y);
    if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
    const num = (v: unknown) => (typeof v === 'number' || typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    const na = num(a);
    const nb = num(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
    if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
    if (typeof a === 'boolean' || typeof b === 'boolean') return Number(a) === Number(b) || String(a) === String(b);
    return String(a) === String(b);
}

// --- file format ----------------------------------------------------------------

export function serializeUndo(record: UndoRecord): string {
    return `${JSON.stringify(record)}\n`;
}

export function parseUndo(text: string): UndoRecord | null {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (r.version !== UNDO_VERSION || typeof r.id !== 'string' || typeof r.table !== 'string') return null;
    if (!['delete', 'update', 'insert', 'create', 'drop'].includes(r.kind as string)) return null;
    if (r.dialect !== 'sqlite' && r.dialect !== 'postgres') return null;
    if (!Array.isArray(r.key) || !Array.isArray(r.columns) || !Array.isArray(r.rows)) return null;
    return raw as UndoRecord;
}

// --- planning -------------------------------------------------------------------

const ident = (name: string) => (name === 'rowid' ? 'rowid' : quoteIdent(name, 'column'));

/** Where the saved rows' keys are in `columns`. */
function keyIndexes(record: UndoRecord): number[] {
    return record.key.map((k) => record.columns.indexOf(k));
}

/** `k IN (…)`, or `(k1, k2) IN (VALUES (…), …)` for a composite key. */
function keyFilter(record: UndoRecord, keys: unknown[][]): string {
    const lit = (v: unknown) => sqlLiteral(v, record.dialect);
    if (record.key.length === 1) {
        return `${ident(record.key[0])} IN (${keys.map((k) => lit(k[0])).join(', ')})`;
    }
    const tuples = keys.map((k) => `(${k.map(lit).join(', ')})`).join(', ');
    return `(${record.key.map(ident).join(', ')}) IN (VALUES ${tuples})`;
}

/**
 * Reads that say what is there now: the saved rows' keys, and for an UPDATE
 * the columns it set. Their results go to `planUndo`.
 */
export function currentStateQueries(record: UndoRecord): string[] {
    if (record.kind === 'create' || record.kind === 'drop') return [];
    if (record.kind === 'insert' && record.rowids) return [];
    if (record.rows.length === 0) return [];
    const at = keyIndexes(record);
    if (at.some((i) => i < 0)) return [];
    const rest = record.kind === 'update' ? (record.assigned ?? []) : record.kind === 'insert' ? record.columns : [];
    const select = [...record.key, ...rest].map(ident).join(', ');
    const queries: string[] = [];
    for (let i = 0; i < record.rows.length; i += CHUNK) {
        const keys = record.rows.slice(i, i + CHUNK).map((row) => at.map((k) => decodeValue(row[k])));
        queries.push(`SELECT ${select} FROM ${record.table} WHERE ${keyFilter(record, keys)}`);
    }
    return queries;
}

export interface UndoPlan {
    statements: string[];
    /** Rows that will be put back (an estimate for INSERT); 1 for a CREATE or DROP. */
    restore: number;
    /** Rows left alone because they changed after the write. */
    skipped: number;
    /** Why nothing can be put back, in a sentence, when that is the case. */
    reason?: string;
}

const keyText = (values: unknown[]) => JSON.stringify(values.map((v) => (v instanceof Uint8Array ? Array.from(v) : typeof v === 'bigint' ? v.toString() : v)));

/**
 * The writes that undo `record`, given what `currentStateQueries` found.
 * `current` holds their rows, all chunks together: key columns first, then
 * for an UPDATE the columns it set.
 */
export function planUndo(record: UndoRecord, current: unknown[][]): UndoPlan {
    const table = record.table;
    if (record.kind === 'create' || record.kind === 'drop') {
        return { statements: [], restore: 0, skipped: 0, reason: 'A CREATE or DROP is planned by planSchemaUndo.' };
    }
    if (record.kind === 'insert' && record.rowids) {
        const range = record.rowids;
        if (range.upTo <= range.after) return { statements: [], restore: 0, skipped: 0 };
        return {
            statements: [`DELETE FROM ${table} WHERE rowid > ${range.after} AND rowid <= ${range.upTo}`],
            restore: range.upTo - range.after,
            skipped: 0,
        };
    }

    const at = keyIndexes(record);
    const width = record.key.length;
    const lit = (v: unknown) => sqlLiteral(v, record.dialect);
    const now = new Map(current.map((row) => [keyText(row.slice(0, width)), row.slice(width)]));

    if (record.kind === 'insert') {
        // Out again only where the row is still exactly as the insert left it.
        if (at.some((i) => i < 0)) return { statements: [], restore: 0, skipped: record.rows.length };
        const gone: unknown[][] = [];
        for (const row of record.rows) {
            const key = at.map((k) => decodeValue(row[k]));
            const held = now.get(keyText(key));
            if (held && row.every((value, i) => sameValue(held[i], decodeValue(value)))) gone.push(key);
        }
        const statements: string[] = [];
        for (let i = 0; i < gone.length; i += CHUNK) {
            statements.push(`DELETE FROM ${table} WHERE ${keyFilter(record, gone.slice(i, i + CHUNK))}`);
        }
        return { statements, restore: gone.length, skipped: record.rows.length - gone.length };
    }

    if (record.kind === 'delete') {
        // Back in only where the key is free: a reused key is someone else's row now.
        const missing = record.rows.filter((row) => !now.has(keyText(at.map((k) => decodeValue(row[k])))));
        const statements: string[] = [];
        const columns = record.columns.map(ident).join(', ');
        for (let i = 0; i < missing.length; i += CHUNK) {
            const values = missing
                .slice(i, i + CHUNK)
                .map((row) => `(${row.map((v) => lit(decodeValue(v))).join(', ')})`)
                .join(', ');
            statements.push(`INSERT INTO ${table} (${columns}) VALUES ${values}`);
        }
        return { statements, restore: missing.length, skipped: record.rows.length - missing.length };
    }

    // UPDATE: back to the old value only where the row still holds what the write put there.
    const assigned = record.assigned ?? [];
    const before = assigned.map((column) => record.columns.indexOf(column));
    if (before.some((i) => i < 0)) return { statements: [], restore: 0, skipped: record.rows.length };
    const statements: string[] = [];
    let skipped = 0;
    record.rows.forEach((row, r) => {
        const key = at.map((k) => decodeValue(row[k]));
        const held = now.get(keyText(key));
        const wrote = (record.after?.[r] ?? []).map(decodeValue);
        if (!held || !wrote.every((value, i) => sameValue(held[i], value))) {
            skipped++;
            return;
        }
        const set = assigned.map((column, i) => `${ident(column)} = ${lit(decodeValue(row[before[i]]))}`).join(', ');
        const where = record.key.map((k, i) => `${ident(k)} = ${lit(key[i])}`).join(' AND ');
        statements.push(`UPDATE ${table} SET ${set} WHERE ${where}`);
    });
    return { statements, restore: statements.length, skipped };
}

// --- CREATE and DROP -------------------------------------------------------------

const OBJECT_WORD: Record<UndoObject, string> = { table: 'TABLE', index: 'INDEX', view: 'VIEW' };

/** What there is now, for a CREATE or DROP record. `schemaStateQueries` finds out. */
export interface SchemaState {
    /** Whether an object of that kind and name exists now. */
    exists: boolean;
    /** A created table that exists: how many rows it holds now. */
    rows: number | null;
}

/**
 * Reads that say what is there now. `exists` returns one value, true or a
 * count above zero when the object is there. `rows`, for a created table, is
 * to be run only when it exists, since it reads the table.
 */
export function schemaStateQueries(record: UndoRecord): { exists: string; rows: string | null } {
    const lit = (v: unknown) => sqlLiteral(v, record.dialect);
    const object = record.object ?? 'table';
    const master = record.schema ? `${quoteIdent(record.schema, 'column')}.sqlite_master` : 'sqlite_master';
    const exists =
        record.dialect === 'postgres'
            ? `SELECT to_regclass(${lit(record.table)}) IS NOT NULL`
            : `SELECT COUNT(*) FROM ${master} WHERE type = ${lit(object)} AND name = ${lit(record.lookup ?? record.table)} COLLATE NOCASE`;
    const rows = record.kind === 'create' && object === 'table' ? `SELECT COUNT(*) FROM ${record.table}` : null;
    return { exists, rows };
}

/** The value `schemaStateQueries().exists` returned, as a yes or no. */
export function existsAnswer(value: unknown): boolean {
    return value === true || value === 't' || value === 'true' || Number(value) > 0;
}

/** The writes that undo a CREATE or DROP record, given what is there now. */
export function planSchemaUndo(record: UndoRecord, state: SchemaState): UndoPlan {
    const object = record.object ?? 'table';
    const none = (reason: string): UndoPlan => ({ statements: [], restore: 0, skipped: 0, reason });

    if (record.kind === 'create') {
        if (!state.exists) return none(`${record.table} is already gone.`);
        const expected = record.expectRows ?? 0;
        if (object === 'table' && state.rows !== null && state.rows !== expected) {
            const now = `${state.rows.toLocaleString('en-US')} row${state.rows === 1 ? '' : 's'}`;
            return none(
                `${record.table} holds ${now} now, not the ${expected.toLocaleString('en-US')} it had just after it was made, so dropping it would lose newer rows.`,
            );
        }
        return { statements: [`DROP ${OBJECT_WORD[object]} ${record.table}`], restore: 1, skipped: 0 };
    }

    if (record.kind === 'drop') {
        if (state.exists) return none(`Something named ${record.table} exists again, so it is left as it is.`);
        const definition = record.definition ?? [];
        if (definition.length === 0) return none(`The definition of ${record.table} was not saved.`);
        const statements = [definition[0]];
        if (object === 'table' && record.rows.length > 0) {
            const lit = (v: unknown) => sqlLiteral(v, record.dialect);
            const columns = record.columns.map(ident).join(', ');
            for (let i = 0; i < record.rows.length; i += CHUNK) {
                const values = record.rows
                    .slice(i, i + CHUNK)
                    .map((row) => `(${row.map((v) => lit(decodeValue(v))).join(', ')})`)
                    .join(', ');
                statements.push(`INSERT INTO ${record.table} (${columns}) VALUES ${values}`);
            }
        }
        statements.push(...definition.slice(1));
        return { statements, restore: 1, skipped: 0 };
    }

    return none('Only a CREATE or DROP record is planned here.');
}
