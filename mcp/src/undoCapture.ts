// Saving what a write is about to change, so Undo can put it back.
//
// The file format and the restore plan are in src/lib/undoWrite.ts. This runs
// just before the statement: it reads what the statement will touch and hands
// a record to the host's writer once the statement has run. The npm server
// writes a file next to the audit log (undo.ts); the app writes the same file
// through its own filesystem access, for agents (src/lib/mcp/host.ts) and for
// everything you do yourself (src/lib/db/undoCapture.ts).
//
// What it covers:
//   UPDATE, DELETE, TRUNCATE   the rows they touch, by primary key (or rowid)
//   INSERT                     SQLite: the new rowids. Postgres: the new rows,
//                              when the caller runs it with RETURNING added
//   CREATE TABLE/INDEX/VIEW    the name, to drop it again
//   DROP INDEX/VIEW            the definition, to make it again
//   DROP TABLE (SQLite)        the definition, indexes, triggers and rows
// Anything else gets a reason instead, in a sentence the Audit panel shows.
//
// Each statement is captured on its own, just before it runs. A host running
// a script captures statement by statement as it goes, since a snapshot taken
// before the first statement is wrong for the second.

import { buildDiffQuery } from '../../src/lib/agentApproval';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { tokenize, type SqlToken } from '../../src/lib/sqlTokenizer';
import {
    encodeValue,
    UNDO_MAX_ROWS,
    UNDO_VERSION,
    type Encoded,
    type UndoObject,
    type UndoRecord,
} from '../../src/lib/undoWrite';
import { UnknownTableError, type Database, type QueryResult } from './catalog';

export interface PreparedUndo {
    /**
     * Run this instead of the statement, when set: the same statement with
     * `RETURNING *` added, so the rows a Postgres INSERT makes can be found
     * again. Pass what it returned to `save`.
     */
    sql?: string;
    /** Write the record once the statement has run. Returns the audit entry's link, or null. */
    save(result?: { columns: string[]; rows: unknown[][] }): Promise<string | null>;
}

/** Stores a record and returns its link, relative to the audit folder. */
export type UndoWriter = (record: UndoRecord) => Promise<string>;

/** What capture reads through: the catalog of the connection the write runs on. */
export type UndoSource = Pick<Database, 'dialect' | 'read' | 'columns'>;

export interface CaptureOptions {
    /** Add RETURNING * to a Postgres INSERT; the caller runs `sql` and passes its result to `save`. */
    returning?: boolean;
}

export interface CaptureResult {
    undo: PreparedUndo | null;
    /** Why it cannot be undone. Null when there is nothing to undo (a read, BEGIN, a no-op). */
    reason: string | null;
}

const MAX = UNDO_MAX_ROWS.toLocaleString('en-US');

function encodeRows(rows: unknown[][]): Encoded[][] | null {
    const out: Encoded[][] = [];
    for (const row of rows) {
        const encoded: Encoded[] = [];
        for (const value of row) {
            const e = encodeValue(value);
            if (e === undefined) return null; // an array column: not put back faithfully
            encoded.push(e);
        }
        out.push(encoded);
    }
    return out;
}

const topWords = (tokens: SqlToken[]) => tokens.filter((t) => t.depth === 0 && t.kind === 'word');

/** An upsert or REPLACE overwrites rows a snapshot of the new ones cannot restore. */
function overwrites(sql: string): boolean {
    const tokens = tokenize(sql);
    return tokens.some(
        (t, i) =>
            t.depth === 0 &&
            t.kind === 'word' &&
            (t.value === 'REPLACE' || (t.value === 'ON' && tokens[i + 1]?.value === 'CONFLICT')),
    );
}

/**
 * The statement with ` RETURNING *` after its last token, before any trailing
 * comment (which would otherwise swallow it). Null when it already returns
 * something of its own.
 */
export function withReturning(sql: string): string | null {
    const tokens = tokenize(sql);
    if (topWords(tokens).some((t) => t.value === 'RETURNING')) return null;
    const last = tokens[tokens.length - 1];
    if (!last) return null;
    return `${sql.slice(0, last.end)} RETURNING *${sql.slice(last.end)}`;
}

/** `"public"."Orders"` as ['public', 'Orders']. Unquoted words as written; Postgres folds them to lower case. */
export function nameParts(written: string, dialect: Database['dialect']): string[] {
    return tokenize(written)
        .filter((t) => t.kind === 'word' || t.kind === 'ident')
        .map((t) => (t.kind === 'ident' ? t.value : dialect === 'postgres' ? written.slice(t.start, t.end).toLowerCase() : written.slice(t.start, t.end)));
}

/**
 * The table's columns, from the name as the statement wrote it. The catalog
 * lists bare names (and `schema.table` outside Postgres's default schema), so
 * `"orders"`, `main.orders` and `"public"."orders"` are tried in those forms too.
 */
async function columnsOf(db: UndoSource, written: string) {
    const parts = nameParts(written, db.dialect);
    const tries = [written];
    if (parts.length === 1) tries.push(parts[0]);
    if (parts.length === 2) {
        tries.push(`${parts[0]}.${parts[1]}`);
        if (db.dialect === 'sqlite' && parts[0].toLowerCase() === 'main') tries.push(parts[1]);
        if (db.dialect === 'postgres') {
            const current = String((await db.read('SELECT current_schema()')).rows[0]?.[0] ?? '');
            if (current === parts[0]) tries.push(parts[1]);
        }
    }
    let lastError: unknown = null;
    for (const name of [...new Set(tries)]) {
        try {
            return await db.columns(name);
        } catch (error) {
            if (!(error instanceof UnknownTableError)) throw error;
            lastError = error;
        }
    }
    throw lastError ?? new Error(`No table named ${written}`);
}

const OBJECTS: Record<string, UndoObject> = { TABLE: 'table', INDEX: 'index', VIEW: 'view' };

interface ObjectTarget {
    object: UndoObject | null;
    /** The word after CREATE or DROP that names the kind, for the reason. */
    word: string;
    /** Names, as written. A DROP can list several. */
    names: string[];
    ifClause: boolean;
    orReplace: boolean;
    cascade: boolean;
    materialized: boolean;
}

/** What a CREATE or DROP is about: the kind of object and its name. */
function objectTarget(sql: string): ObjectTarget {
    const tokens = tokenize(sql);
    const target: ObjectTarget = { object: null, word: '', names: [], ifClause: false, orReplace: false, cascade: false, materialized: false };
    let i = 1;
    const skip = new Set(['TEMP', 'TEMPORARY', 'UNIQUE', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'OR', 'REPLACE', 'MATERIALIZED', 'RECURSIVE']);
    while (i < tokens.length && tokens[i].kind === 'word' && skip.has(tokens[i].value)) {
        if (tokens[i].value === 'REPLACE') target.orReplace = true;
        if (tokens[i].value === 'MATERIALIZED') target.materialized = true;
        i++;
    }
    target.word = tokens[i]?.value ?? '';
    target.object = OBJECTS[target.word] ?? null;
    i++;
    while (i < tokens.length && tokens[i].kind === 'word' && ['CONCURRENTLY', 'IF', 'NOT', 'EXISTS'].includes(tokens[i].value)) {
        if (tokens[i].value === 'IF') target.ifClause = true;
        i++;
    }
    // Names: a, schema.b, "c" ... separated by commas, up to ON, AS, ( or the end.
    while (i < tokens.length) {
        const t = tokens[i];
        if (t.kind !== 'word' && t.kind !== 'ident') break;
        if (t.kind === 'word' && ['ON', 'AS', 'CASCADE', 'RESTRICT', 'USING'].includes(t.value)) break;
        const first = i;
        while (tokens[i + 1]?.kind === 'punct' && tokens[i + 1].value === '.' && (tokens[i + 2]?.kind === 'word' || tokens[i + 2]?.kind === 'ident')) i += 2;
        target.names.push(sql.slice(tokens[first].start, tokens[i].end));
        i++;
        if (tokens[i]?.kind === 'punct' && tokens[i].value === ',') i++;
        else break;
    }
    target.cascade = topWords(tokens).some((t) => t.value === 'CASCADE');
    return target;
}

/** A SQLite name's schema prefix (other than main) and bare name, for sqlite_master. */
function sqliteLookup(db: UndoSource, written: string): { schema: string | null; lookup: string } {
    const parts = nameParts(written, db.dialect);
    const lookup = parts[parts.length - 1] ?? written;
    const schema = parts.length > 1 && parts[0].toLowerCase() !== 'main' ? parts[0] : null;
    return { schema, lookup };
}

const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;

async function exists(db: UndoSource, object: UndoObject, written: string): Promise<boolean> {
    if (db.dialect === 'postgres') {
        const value = (await db.read(`SELECT to_regclass(${literal(written)}) IS NOT NULL`)).rows[0]?.[0];
        return value === true || value === 't';
    }
    const { schema, lookup } = sqliteLookup(db, written);
    const master = schema ? `"${schema.replace(/"/g, '""')}".sqlite_master` : 'sqlite_master';
    const value = (await db.read(`SELECT COUNT(*) FROM ${master} WHERE type = '${object}' AND name = ${literal(lookup)} COLLATE NOCASE`)).rows[0]?.[0];
    return Number(value) > 0;
}

/**
 * Read what `statement` will change and return how to save it, or the reason
 * it cannot be undone.
 */
export async function prepareUndoFor(
    db: UndoSource,
    statement: StatementClassification,
    connectionId: string,
    write: UndoWriter,
    options: CaptureOptions = {},
): Promise<CaptureResult> {
    const none = (reason: string | null): CaptureResult => ({ undo: null, reason });
    if (statement.kind === 'read' || statement.kind === 'session') return none(null);

    const base = {
        version: UNDO_VERSION,
        id: globalThis.crypto.randomUUID(),
        dialect: db.dialect,
        connectionId,
        sql: statement.sql,
        capturedAt: new Date().toISOString(),
    } as const;
    const table = statement.table;

    try {
        switch (statement.verb) {
            case 'INSERT':
                if (!table) return none('LiteDB could not tell which table it writes to.');
                if (overwrites(statement.sql)) return none('An upsert overwrites rows that undo cannot tell apart from new ones.');
                return await insertUndo(db, statement, table, base, write, options);
            case 'UPDATE':
            case 'DELETE':
            case 'TRUNCATE':
                if (!table) return none('LiteDB could not tell which table it writes to.');
                if (overwrites(statement.sql)) return none('An upsert overwrites rows that undo cannot tell apart from new ones.');
                return await rowsUndo(db, statement, table, base, write);
            case 'CREATE':
                return await createUndo(db, statement, base, write);
            case 'DROP':
                return await dropUndo(db, statement, base, write);
            case 'REPLACE':
                return none('REPLACE overwrites rows that undo cannot tell apart from new ones.');
            case 'ALTER':
                return none('Changes to a table made with ALTER cannot be undone.');
            case 'GRANT':
            case 'REVOKE':
                return none('Permission changes cannot be undone.');
            case 'WITH':
                return none('LiteDB cannot tell which rows a write inside WITH changes.');
            default:
                return none(`LiteDB cannot undo ${statement.verb || 'this statement'}.`);
        }
    } catch {
        return none('LiteDB could not read what it changes beforehand.');
    }
}

type Base = Pick<UndoRecord, 'version' | 'id' | 'dialect' | 'connectionId' | 'sql' | 'capturedAt'>;

async function insertUndo(
    db: UndoSource,
    statement: StatementClassification,
    table: string,
    base: Base,
    write: UndoWriter,
    options: CaptureOptions,
): Promise<CaptureResult> {
    if (db.dialect === 'sqlite') {
        // New rows get rowids above the current largest. Fails, and so opts
        // out, for a WITHOUT ROWID table.
        const largest = async () => Number((await db.read(`SELECT max(rowid) FROM ${table}`)).rows[0]?.[0] ?? 0);
        let after: number;
        try {
            after = await largest();
        } catch {
            return { undo: null, reason: 'A WITHOUT ROWID table has no row address to find the new rows by.' };
        }
        return {
            reason: null,
            undo: {
                save: async () => {
                    const upTo = await largest();
                    if (upTo <= after) return null;
                    return write({ ...base, table, kind: 'insert', key: ['rowid'], columns: [], rows: [], rowids: { after, upTo } });
                },
            },
        };
    }

    // Postgres has no row address to find new rows by: they come back from RETURNING.
    if (!options.returning) return { undo: null, reason: 'Rows a Postgres INSERT adds can only be found again from what it returns.' };
    // Its rows come back over the wire: only an INSERT of listed rows, whose
    // count is known, is rewritten. One fed by a SELECT could return millions.
    if (!topWords(tokenize(statement.sql)).some((t) => t.value === 'VALUES')) {
        return { undo: null, reason: 'A Postgres INSERT fed by a SELECT is not saved: it could add any number of rows.' };
    }
    const sql = withReturning(statement.sql);
    if (!sql) return { undo: null, reason: 'It has a RETURNING clause of its own, so the new rows are not saved.' };
    const key = (await columnsOf(db, table)).filter((c) => c.isPrimaryKey).map((c) => c.name);
    if (key.length === 0) return { undo: null, reason: 'The table has no primary key to find the new rows by.' };
    return {
        reason: null,
        undo: {
            sql,
            save: async (result) => {
                if (!result || result.rows.length === 0 || result.rows.length > UNDO_MAX_ROWS) return null;
                if (key.some((k) => !result.columns.includes(k))) return null;
                const rows = encodeRows(result.rows);
                if (!rows) return null;
                return write({ ...base, table, kind: 'insert', key, columns: result.columns, rows });
            },
        },
    };
}

async function rowsUndo(
    db: UndoSource,
    statement: StatementClassification,
    table: string,
    base: Base,
    write: UndoWriter,
): Promise<CaptureResult> {
    if (statement.verb === 'TRUNCATE') {
        const target = objectTarget(statement.sql.replace(/^\s*truncate\s+(table\s+)?/i, 'TRUNCATE TABLE '));
        if (target.names.length > 1) return { undo: null, reason: 'It empties more than one table.' };
        if (target.cascade) return { undo: null, reason: 'CASCADE also empties the tables that refer to it, which undo cannot put back.' };
    }
    const query = buildDiffQuery(statement, UNDO_MAX_ROWS);
    if (!query) return { undo: null, reason: 'LiteDB could not work out which rows it changes.' };

    let key = (await columnsOf(db, table)).filter((c) => c.isPrimaryKey).map((c) => c.name);
    let sql = query.sql;
    if (key.length === 0) {
        if (db.dialect !== 'sqlite') return { undo: null, reason: 'The table has no primary key, so its rows cannot be found again.' };
        key = ['rowid'];
        sql = sql.replace(/^SELECT \*/, 'SELECT rowid, *');
    }

    const result: QueryResult = await db.read(sql);
    if (result.rows.length === 0) return { undo: null, reason: null };
    if (result.rows.length > UNDO_MAX_ROWS) return { undo: null, reason: `It changes more than ${MAX} rows, too many to keep a copy of.` };
    const assignedCount = query.assigned?.length ?? 0;
    const width = result.columns.length - assignedCount;
    const rows = encodeRows(result.rows.map((row) => row.slice(0, width)));
    const after = assignedCount ? encodeRows(result.rows.map((row) => row.slice(width))) : [];
    if (!rows || !after) return { undo: null, reason: 'An array column cannot be put back exactly.' };
    const record: UndoRecord = {
        ...base,
        table,
        kind: statement.verb === 'UPDATE' ? 'update' : 'delete',
        key,
        columns: result.columns.slice(0, width),
        rows,
        ...(assignedCount ? { assigned: query.assigned, after } : {}),
    };
    return { reason: null, undo: { save: () => write(record) } };
}

async function createUndo(db: UndoSource, statement: StatementClassification, base: Base, write: UndoWriter): Promise<CaptureResult> {
    const target = objectTarget(statement.sql);
    if (!target.object || target.materialized) {
        return { undo: null, reason: `Undo covers tables, views and indexes, not ${target.word ? `a ${target.word.toLowerCase()}` : 'this'}.` };
    }
    if (target.orReplace) return { undo: null, reason: 'CREATE OR REPLACE may replace something that existed, which undo cannot bring back.' };
    const name = target.names[0];
    if (!name) return { undo: null, reason: 'It has no name to drop it by.' };
    // With IF NOT EXISTS and the name taken, it makes nothing.
    if (await exists(db, target.object, name)) return { undo: null, reason: null };
    const object = target.object;
    const lookup = db.dialect === 'sqlite' ? sqliteLookup(db, name) : { schema: null, lookup: undefined };
    return {
        reason: null,
        undo: {
            save: async () => {
                if (!(await exists(db, object, name))) return null;
                const expectRows = object === 'table' ? Number((await db.read(`SELECT COUNT(*) FROM ${name}`)).rows[0]?.[0] ?? 0) : undefined;
                return write({
                    ...base,
                    kind: 'create',
                    table: name,
                    object,
                    ...(lookup.lookup ? { lookup: lookup.lookup, schema: lookup.schema } : {}),
                    ...(expectRows !== undefined ? { expectRows } : {}),
                    key: [],
                    columns: [],
                    rows: [],
                });
            },
        },
    };
}

async function dropUndo(db: UndoSource, statement: StatementClassification, base: Base, write: UndoWriter): Promise<CaptureResult> {
    const target = objectTarget(statement.sql);
    if (!target.object || target.materialized) {
        return { undo: null, reason: `Undo covers tables, views and indexes, not ${target.word ? `a ${target.word.toLowerCase()}` : 'this'}.` };
    }
    if (target.names.length !== 1) return { undo: null, reason: 'It drops more than one object.' };
    if (target.cascade) return { undo: null, reason: 'CASCADE also drops what depends on it, which undo cannot rebuild.' };
    const name = target.names[0];
    const object = target.object;
    // With IF EXISTS and nothing there, it drops nothing.
    if (!(await exists(db, object, name))) return { undo: null, reason: null };

    const record = (definition: string[], columns: string[] = [], rows: Encoded[][] = [], extra: Partial<UndoRecord> = {}): UndoRecord => ({
        ...base,
        kind: 'drop',
        table: name,
        object,
        definition,
        key: [],
        columns,
        rows,
        ...extra,
    });

    if (db.dialect === 'postgres') {
        if (object === 'table') {
            return { undo: null, reason: "Postgres does not give back a table's full definition, so a dropped table cannot be rebuilt. Export it first." };
        }
        const sql =
            object === 'index'
                ? `SELECT pg_get_indexdef(to_regclass(${literal(name)}))`
                : `SELECT pg_get_viewdef(to_regclass(${literal(name)}), true)`;
        const definition = String((await db.read(sql)).rows[0]?.[0] ?? '').trim().replace(/;$/, '');
        if (!definition) return { undo: null, reason: `LiteDB could not read the definition of ${name}.` };
        const create = object === 'index' ? definition : `CREATE VIEW ${name} AS ${definition}`;
        const saved = record([create]);
        return { reason: null, undo: { save: () => write(saved) } };
    }

    const { schema, lookup } = sqliteLookup(db, name);
    const master = schema ? `"${schema.replace(/"/g, '""')}".sqlite_master` : 'sqlite_master';
    const where = object === 'table' ? `tbl_name = ${literal(lookup)} COLLATE NOCASE` : `type = '${object}' AND name = ${literal(lookup)} COLLATE NOCASE`;
    const found = await db.read(
        `SELECT type, sql FROM ${master} WHERE ${where} AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`,
    );
    const definition = found.rows.map((r) => String(r[1]));
    if (definition.length === 0) return { undo: null, reason: `LiteDB could not read the definition of ${name}.` };
    const extra = { lookup, schema };
    if (object !== 'table') return { reason: null, undo: { save: () => write(record(definition, [], [], extra)) } };

    const data = await db.read(`SELECT * FROM ${name} LIMIT ${UNDO_MAX_ROWS + 1}`);
    if (data.rows.length > UNDO_MAX_ROWS) return { undo: null, reason: `It holds more than ${MAX} rows, too many to keep a copy of.` };
    const rows = encodeRows(data.rows);
    if (!rows) return { undo: null, reason: 'A value in it cannot be put back exactly.' };
    const saved = record(definition, data.columns, rows, extra);
    return { reason: null, undo: { save: () => write(saved) } };
}

/**
 * The agents' entry point: what `statement` will change, or null when it
 * cannot be undone. Agents' statements run exactly as approved, so a
 * Postgres INSERT is not rewritten to return its rows.
 */
export async function captureUndo(
    db: UndoSource,
    statement: StatementClassification,
    connectionId: string,
    write: UndoWriter,
): Promise<PreparedUndo | null> {
    return (await prepareUndoFor(db, statement, connectionId, write)).undo;
}
