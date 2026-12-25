// Undo for a write, whoever made it: you in the editor or the grid, an
// import, Text to SQL, or an agent. This is the file it is saved in, next to
// the audit log, and the plan that puts it back.
//
// A record of kind 'change' holds the difference between two pictures of the
// tables (undoChange.ts), and is what nearly every write is saved as. The other
// kinds hold the rows one statement named: they are for tables too large to
// picture, and for files written by older versions.
//
// Undo restores only what is still as the write left it, so it never
// overwrites newer work. The one exception is a SQLite import too large to
// keep a copy of: its rows go by rowid, edited since or not.
//
// Free of Node, browser and Tauri imports: the server, the app and the
// self-test share it.

import type { SqlDialect } from './schemaTypes';
import { sqlLiteral } from './db/sqlLiteral';
import { quoteIdent } from './types';
import { inverse, planChange, stateQueries, type Change } from './undoChange';

export const UNDO_VERSION = 1;
/** Next to the audit log: `<audit folder>/undo/<id>.json`. */
export const UNDO_FOLDER = 'undo';
/** Above this, a write is not saved for undo: the file would be a database of its own. */
export const UNDO_MAX_ROWS = 5000;
/** Keys per check, and rows per restoring INSERT. */
const CHUNK = 200;

/** What an entry says when one Undo, on the script's last change, covers it too. */
export const UNDO_TOGETHER = 'Undo on the last change of this script puts all of it back.';

/** What an audit entry says about undo: a link to what was saved, or why nothing was. */
export interface UndoNote {
    link: string | null;
    reason: string | null;
}

export type Encoded = null | number | string | boolean | { $blob: string } | { $bigint: string };

export type UndoKind = 'delete' | 'update' | 'insert' | 'create' | 'drop' | 'change';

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
     * A SQLite INSERT of more than UNDO_MAX_ROWS rows: the new rowids are
     * greater than `after` and at most `upTo`. Otherwise an INSERT record holds
     * the new rows themselves in `rows`, keyed by `key`.
     */
    rowids?: { after: number; upTo: number };
    /** CREATE INDEX and DROP INDEX on MySQL: the table the index is on. */
    onTable?: string;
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
    /** kind 'change': what it did to every table it touched, and to the schema. See undoChange.ts. */
    change?: Change;
    capturedAt: string;
    /** Set by the app once undone, so it cannot be undone twice. */
    undoneAt?: string;
    /** The transaction it ran in was rolled back, so there is nothing to undo. */
    rolledBackAt?: string;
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
    if (!['delete', 'update', 'insert', 'create', 'drop', 'change'].includes(r.kind as string)) return null;
    if (!['sqlite', 'postgres', 'mysql', 'mssql', 'oracle'].includes(r.dialect as string)) return null;
    if (!Array.isArray(r.key) || !Array.isArray(r.columns) || !Array.isArray(r.rows)) return null;
    return raw as UndoRecord;
}

// --- planning -------------------------------------------------------------------

/** What `currentStateQueries` selects after the key. */
const comparedColumns = (record: UndoRecord): string[] =>
    record.kind === 'update' ? (record.assigned ?? []) : record.kind === 'insert' ? record.columns : [];

/**
 * Up to 2.13.0 the app read MySQL text with a `_bin` collation as bytes, and
 * so did the records it saved. Where such a column reads as text now, so does
 * what the record holds of it.
 */
function asReadNow(record: UndoRecord, current: unknown[][]): UndoRecord {
    if (record.dialect !== 'mysql') return record;
    const selected = [...record.key, ...comparedColumns(record)];
    const text = new Set(selected.filter((_, i) => current.some((row) => typeof row[i] === 'string')));
    const read = (columns: string[]) => (row: Encoded[]) =>
        row.map((v, i) => (v !== null && typeof v === 'object' && '$blob' in v && text.has(columns[i]) ? new TextDecoder().decode(fromBase64(v.$blob)) : v));
    return { ...record, rows: record.rows.map(read(record.columns)), after: record.after?.map(read(record.assigned ?? [])) };
}

/** A column name as SQL for the record's database. SQLite's rowid stays bare. */
const identFor = (dialect: SqlDialect) => (name: string) => (name === 'rowid' && dialect === 'sqlite' ? 'rowid' : quoteIdent(name, 'column', dialect));

/** Where the saved rows' keys are in `columns`. */
function keyIndexes(record: UndoRecord): number[] {
    return record.key.map((k) => record.columns.indexOf(k));
}

/** `k IN (…)`, or `(k1, k2) IN (VALUES (…), …)` for a composite key. */
function keyFilter(record: UndoRecord, keys: unknown[][]): string {
    const lit = (v: unknown) => sqlLiteral(v, record.dialect);
    const ident = identFor(record.dialect);
    if (record.key.length === 1) {
        return `${ident(record.key[0])} IN (${keys.map((k) => lit(k[0])).join(', ')})`;
    }
    const tuples = keys.map((k) => `(${k.map(lit).join(', ')})`).join(', ');
    // MySQL has no VALUES list in that position; a list of row values works there.
    if (record.dialect === 'mysql') return `(${record.key.map(ident).join(', ')}) IN (${tuples})`;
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
    const select = [...record.key, ...comparedColumns(record)].map(identFor(record.dialect)).join(', ');
    const queries: string[] = [];
    for (let i = 0; i < record.rows.length; i += CHUNK) {
        const keys = record.rows.slice(i, i + CHUNK).map((row) => at.map((k) => decodeValue(row[k])));
        queries.push(`SELECT ${select} FROM ${record.table} WHERE ${keyFilter(record, keys)}`);
    }
    return queries;
}

/** Reads for a `change` record; their results go to `planChangeUndo`, in order. */
export const changeQueries = (record: UndoRecord) => stateQueries(record.change ?? { tables: [] }, record.dialect);

export const planChangeUndo = (record: UndoRecord, results: unknown[][][]): UndoPlan =>
    planChange(record.change ?? { tables: [] }, record.dialect, changeQueries(record), results);

/** Ask the database what `changeQueries` wants to know, and plan. */
export async function planChangeFrom(record: UndoRecord, read: (sql: string) => Promise<{ rows: unknown[][] }>): Promise<UndoPlan> {
    const results: unknown[][][] = [];
    for (const { sql, kind } of changeQueries(record)) {
        try {
            results.push((await read(sql)).rows);
        } catch (error) {
            // What it looked at is gone or has another shape: no answer is the same as a different one.
            if (kind === 'guard') results.push([['gone']]);
            else throw new Error(`The table is not as it was: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return planChangeUndo(record, results);
}

/** The record that undoes an undo: what `plan` is about to do, the other way round. */
export function redoRecord(record: UndoRecord, plan: UndoPlan, id: string, sql: string): UndoRecord | null {
    if (record.kind !== 'change' || !plan.applied || plan.applied.schema || !plan.applied.tables.length) return null;
    return { ...record, id, sql, change: inverse(plan.applied), capturedAt: new Date().toISOString(), undoneAt: undefined };
}

export interface UndoPlan {
    /** kind 'change': what is undone, and how many rows of which table. */
    applied?: Change;
    counts?: { table: string; back: number; reset: number; out: number }[];
    statements: string[];
    /** Run once the rest is over, whether it worked or not. */
    after?: string[];
    /** Rows that will be put back (an estimate for INSERT); 1 for a CREATE or DROP. */
    restore: number;
    /** Rows left alone because they changed after the write. */
    skipped: number;
    /** Why nothing can be put back, in a sentence, when that is the case. */
    reason?: string;
}

const keyText = (values: unknown[]) => JSON.stringify(values.map((v) => (v instanceof Uint8Array ? Array.from(v) : typeof v === 'bigint' ? v.toString() : v)));

/**
 * The writes that undo `saved`, given what `currentStateQueries` found.
 * `current` holds their rows, all chunks together: key columns first, then
 * for an UPDATE the columns it set.
 */
export function planUndo(saved: UndoRecord, current: unknown[][]): UndoPlan {
    const record = asReadNow(saved, current);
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
    const ident = identFor(record.dialect);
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
    const lookup = record.lookup ?? record.table;
    const inSchema = record.schema ? `TABLE_SCHEMA = ${lit(record.schema)}` : 'TABLE_SCHEMA = DATABASE()';
    const exists =
        record.dialect === 'postgres'
            ? `SELECT to_regclass(${lit(record.table)}) IS NOT NULL`
            : record.dialect === 'mysql'
              ? object === 'index'
                  ? `SELECT COUNT(*) FROM information_schema.STATISTICS WHERE ${inSchema} AND TABLE_NAME = ${lit(record.onTable ?? '')} AND INDEX_NAME = ${lit(lookup)}`
                  : `SELECT COUNT(*) FROM information_schema.TABLES WHERE ${inSchema} AND TABLE_NAME = ${lit(lookup)} AND TABLE_TYPE ${object === 'view' ? "= 'VIEW'" : "<> 'VIEW'"}`
              : `SELECT COUNT(*) FROM ${master} WHERE type = ${lit(object)} AND name = ${lit(lookup)} COLLATE NOCASE`;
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
        // MySQL drops an index from its table.
        const on = record.dialect === 'mysql' && object === 'index' && record.onTable ? ` ON ${record.onTable}` : '';
        return { statements: [`DROP ${OBJECT_WORD[object]} ${record.table}${on}`], restore: 1, skipped: 0 };
    }

    if (record.kind === 'drop') {
        if (state.exists) return none(`Something named ${record.table} exists again, so it is left as it is.`);
        const definition = record.definition ?? [];
        if (definition.length === 0) return none(`The definition of ${record.table} was not saved.`);
        const statements = [definition[0]];
        if (object === 'table' && record.rows.length > 0) {
            const lit = (v: unknown) => sqlLiteral(v, record.dialect);
            const columns = record.columns.map(identFor(record.dialect)).join(', ');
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

export interface UndoStep {
    statements: string[];
    /** All of it or none of it. */
    transaction: boolean;
}

/**
 * How to run a plan. One transaction, except to rebuild a dropped table on
 * MySQL, where each CREATE commits on its own: the table, then its rows
 * together, then each trigger. If a later step fails, `cleanup` takes the
 * half-built table away again, so the undo can be tried once more.
 */
export function undoSteps(record: UndoRecord, plan: UndoPlan): { steps: UndoStep[]; cleanup: string | null } {
    if (plan.statements.length === 0) return { steps: [], cleanup: null };
    if (record.kind === 'change' && (record.dialect === 'oracle' || (record.dialect === 'mysql' && record.change?.schema))) {
        // DDL commits by itself, so one at a time; the rows between go in together.
        const steps: UndoStep[] = [];
        for (const sql of plan.statements) {
            const transaction = /^(INSERT|UPDATE|DELETE|DECLARE)\b/.test(sql);
            const last = steps[steps.length - 1];
            if (transaction && last?.transaction) last.statements.push(sql);
            else steps.push({ statements: [sql], transaction });
        }
        return { steps, cleanup: null };
    }
    if (record.kind === 'change' && record.change?.schema?.foreignKeysOff) {
        // Takes effect only outside a transaction.
        return {
            steps: [
                { statements: ['PRAGMA foreign_keys = OFF'], transaction: false },
                { statements: plan.statements, transaction: true },
            ],
            cleanup: 'PRAGMA foreign_keys = ON',
        };
    }
    if (record.dialect !== 'mysql' || record.kind !== 'drop' || plan.statements.length === 1) {
        return { steps: [{ statements: plan.statements, transaction: true }], cleanup: null };
    }
    const triggers = Math.max(0, (record.definition?.length ?? 1) - 1);
    const [create, ...rest] = plan.statements;
    const rows = rest.slice(0, rest.length - triggers);
    const steps: UndoStep[] = [{ statements: [create], transaction: false }];
    if (rows.length) steps.push({ statements: rows, transaction: true });
    for (const sql of rest.slice(rest.length - triggers)) steps.push({ statements: [sql], transaction: false });
    return { steps, cleanup: `DROP TABLE ${record.table}` };
}
