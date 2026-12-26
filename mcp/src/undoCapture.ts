// Saving what a write is about to change, so Undo can put it back.
//
// The file format and the restore plan are in src/lib/undoWrite.ts. This runs
// just before the statement: it reads what the statement will touch and hands
// a record to the host's writer once the statement has run. The npm server
// writes a file next to the audit log (undo.ts); the app writes the same file
// through its own filesystem access, for agents (src/lib/mcp/host.ts) and for
// everything you do yourself (src/lib/db/undoCapture.ts).
//
// Almost everything goes through pictures of the tables it could touch, before
// and after (undoImage.ts): the difference is what Undo puts back. What follows
// here is for one INSERT, UPDATE or DELETE on a table too large to picture,
// saved by the rows the statement itself names. Anything neither can do gets a
// reason instead, in a sentence the Audit panel shows.
//
// A host that runs a script one statement at a time captures as it goes; one
// that runs it as a unit captures it as a unit.

import { buildDiffQuery } from '../../src/lib/agentApproval';
import { typeWords } from '../../src/lib/db/cellParse';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { openTransaction } from '../../src/lib/sqlDialect';
import { tokenize, type SqlToken } from '../../src/lib/sqlTokenizer';
import {
    encodeValue,
    UNDO_MAX_ROWS,
    UNDO_VERSION,
    type Encoded,
    type UndoObject,
    type UndoRecord,
} from '../../src/lib/undoWrite';
import { CannotUndo, imageFor, leavesNothing, setsKey, type Image, type ImageSource } from './undoImage';
import { UnknownTableError, type Database, type QueryResult } from './catalog';

export interface PreparedUndo {
    /**
     * Run these reads in the write's own transaction, right before and right
     * after it, and pass both to `taken` instead of calling `save`. Absent
     * when the pictures were taken by `prepareUndoFor` itself.
     */
    around?: { queries: string[]; kept?: string[]; taken(before: unknown[][][], after: unknown[][][]): Promise<string | null> };
    /** After `save` or `taken` returned null: why, when there was something to undo. */
    reason?(): string | null;
    /** What Undo will not put back, when it is not all of it. */
    partial?: string;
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
export type UndoSource = Pick<Database, 'dialect' | 'read' | 'columns'> & Pick<ImageSource, 'kept' | 'readAll'>;

export interface CaptureOptions {
    /** Add RETURNING * to a Postgres INSERT; the caller runs `sql` and passes its result to `save`. */
    returning?: boolean;
    /** An import's rows, when the statement is only its summary. */
    inserted?: { columns: string[]; rows: unknown[][] };
    /** The host runs the `around` reads in the write's transaction. */
    around?: boolean;
    /** That transaction is the user's own, which may stay open for long: nothing is to be locked for its sake. */
    open?: boolean;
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
function overwrites(sql: string, dialect: Database['dialect']): boolean {
    const tokens = tokenize(sql, dialect);
    return tokens.some(
        (t, i) =>
            t.depth === 0 &&
            t.kind === 'word' &&
            (t.value === 'REPLACE' ||
                (t.value === 'ON' && tokens[i + 1]?.value === 'CONFLICT') ||
                (t.value === 'ON' && tokens[i + 1]?.value === 'DUPLICATE' && tokens[i + 2]?.value === 'KEY')),
    );
}

/**
 * The statement with ` RETURNING *` after its last token, before any trailing
 * comment (which would otherwise swallow it). Null when it already returns
 * something of its own.
 */
export function withReturning(sql: string): string | null {
    const tokens = tokenize(sql, 'postgres');
    if (topWords(tokens).some((t) => t.value === 'RETURNING')) return null;
    const last = tokens[tokens.length - 1];
    if (!last) return null;
    return `${sql.slice(0, last.end)} RETURNING *${sql.slice(last.end)}`;
}

/** `"public"."Orders"` as ['public', 'Orders']. Unquoted words as written; Postgres folds them to lower case. */
export function nameParts(written: string, dialect: Database['dialect']): string[] {
    return tokenize(written, dialect)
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
        if (db.dialect === 'mysql') {
            const current = String((await db.read('SELECT DATABASE()')).rows[0]?.[0] ?? '');
            if (current.toLowerCase() === parts[0].toLowerCase()) tries.push(parts[1]);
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
    /** CREATE INDEX and DROP INDEX: the table after ON, as written. */
    onTable: string | null;
    ifClause: boolean;
    orReplace: boolean;
    cascade: boolean;
    materialized: boolean;
}

/** What a CREATE or DROP is about: the kind of object and its name. */
function objectTarget(sql: string, dialect: Database['dialect']): ObjectTarget {
    const tokens = tokenize(sql, dialect);
    const target: ObjectTarget = { object: null, word: '', names: [], onTable: null, ifClause: false, orReplace: false, cascade: false, materialized: false };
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
    if (tokens[i]?.kind === 'word' && tokens[i].value === 'ON') {
        const first = i + 1;
        let last = first;
        while (tokens[last + 1]?.kind === 'punct' && tokens[last + 1].value === '.' && tokens[last + 2]) last += 2;
        if (tokens[first]) target.onTable = sql.slice(tokens[first].start, tokens[last].end);
    }
    return target;
}

/** A SQLite name's schema prefix (other than main) and bare name, for sqlite_master. */
function sqliteLookup(db: UndoSource, written: string): { schema: string | null; lookup: string } {
    const parts = nameParts(written, db.dialect);
    const lookup = parts[parts.length - 1] ?? written;
    const schema = parts.length > 1 && (db.dialect === 'mysql' || parts[0].toLowerCase() !== 'main') ? parts[0] : null;
    return { schema, lookup };
}

const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
/** A literal for the source's dialect: MySQL also doubles a backslash. */
const literalFor = (db: UndoSource, text: string) => (db.dialect === 'mysql' ? `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'` : literal(text));

/** MySQL: `TABLE_SCHEMA = …` for a name's database, or the connection's own. */
function mysqlSchema(db: UndoSource, written: string): string {
    const { schema } = sqliteLookup(db, written);
    return schema ? `TABLE_SCHEMA = ${literalFor(db, schema)}` : 'TABLE_SCHEMA = DATABASE()';
}

async function exists(db: UndoSource, object: UndoObject, written: string, onTable?: string | null): Promise<boolean> {
    if (db.dialect === 'mysql') {
        const { lookup } = sqliteLookup(db, written);
        const sql =
            object === 'index'
                ? `SELECT COUNT(*) FROM information_schema.STATISTICS WHERE ${mysqlSchema(db, onTable ?? '')} AND TABLE_NAME = ${literalFor(db, sqliteLookup(db, onTable ?? '').lookup)} AND INDEX_NAME = ${literalFor(db, lookup)}`
                : `SELECT COUNT(*) FROM information_schema.TABLES WHERE ${mysqlSchema(db, written)} AND TABLE_NAME = ${literalFor(db, lookup)} AND TABLE_TYPE ${object === 'view' ? "= 'VIEW'" : "<> 'VIEW'"}`;
        return Number((await db.read(sql)).rows[0]?.[0]) > 0;
    }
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
    statement: StatementClassification | StatementClassification[],
    connectionId: string,
    write: UndoWriter,
    options: CaptureOptions = {},
): Promise<CaptureResult> {
    const statements = Array.isArray(statement) ? statement : [statement];
    if (statements.every(leavesNothing)) return { undo: null, reason: null };
    let refused: string;
    try {
        const image = await imageFor(db, statements, { imported: options.inserted, lock: options.around === true && !options.open });
        if (!image) return { undo: null, reason: null };
        return { reason: null, undo: await imageUndo(db, image, statements, connectionId, write, options.around === true) };
    } catch (error) {
        refused = error instanceof CannotUndo ? error.message : 'LiteDB could not read what it changes beforehand.';
    }
    // A table too large to picture: one statement may still say which rows.
    const only = statements.length === 1 && db.dialect !== 'mssql' && db.dialect !== 'oracle' ? statements[0] : null;
    if (!only || !['INSERT', 'UPDATE', 'DELETE'].includes(only.verb) || !/too many/.test(refused)) return { undo: null, reason: refused };
    const precise = await statementUndo(db, only, connectionId, write, options);
    if (!precise.undo) return { undo: null, reason: refused };
    precise.undo.partial = 'Rows changed by cascades or triggers are not put back.';
    return precise;
}

async function imageUndo(
    db: UndoSource,
    image: Image,
    statements: StatementClassification[],
    connectionId: string,
    write: UndoWriter,
    around: boolean,
): Promise<PreparedUndo> {
    let why: string | null = null;
    const keep = async (before: unknown, after: unknown): Promise<string | null> => {
        try {
            const change = await image.compare(before, after);
            if (!change) {
                const schema = statements.some((s) => s.kind === 'ddl' || s.verb === 'DROP');
                // IF EXISTS that found nothing to drop changed nothing.
                if (schema && !statements.some((s) => /\bEXISTS\b/i.test(s.sql))) why = 'LiteDB does not see what it changed.';
                return null;
            }
            const { partial = image.partial } = change;
            return await write({
                version: UNDO_VERSION,
                id: globalThis.crypto.randomUUID(),
                dialect: db.dialect,
                connectionId,
                sql: statements.map((s) => s.sql).join(';\n'),
                capturedAt: new Date().toISOString(),
                kind: 'change',
                table: change.tables[0]?.name ?? statements[0].table ?? '',
                key: [],
                columns: [],
                rows: [],
                change: partial ? { ...change, partial } : change,
            });
        } catch (error) {
            why = error instanceof CannotUndo ? error.message : 'What it changed could not be saved.';
            return null;
        }
    };
    // MySQL and Oracle commit at TRUNCATE, so its pictures cannot share a transaction with it.
    const apart = (db.dialect === 'mysql' || db.dialect === 'oracle') && statements.some((s) => s.verb === 'TRUNCATE');
    if (around && image.queries.length && !apart) {
        return { around: { queries: image.queries, kept: image.kept, taken: keep }, save: async () => null, reason: () => why, partial: image.partial };
    }
    const before = await image.look();
    return {
        save: async () => {
            let after: unknown;
            try {
                after = await image.look();
            } catch (error) {
                why = error instanceof CannotUndo ? error.message : 'What it changed could not be read afterwards.';
                return null;
            }
            return keep(before, after);
        },
        reason: () => why,
        partial: image.partial,
    };
}

/** What lets a transaction's two pictures differ by its own work alone. */
export function isolationFor(dialect: Database['dialect'], attempt = 0): string[] {
    if (dialect === 'postgres') return ['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'];
    if (dialect !== 'oracle') return [];
    return [attempt < ISOLATED_TRIES ? 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' : 'SET TRANSACTION READ WRITE'];
}

/**
 * How often such a write is tried again. The last time, Oracle goes without:
 * it also refuses the first rows of a new table that way, with nobody about.
 */
export const ISOLATED_TRIES = 4;

/** The statements that open a transaction for one write and its pictures. In Oracle the isolation is what opens it. */
export const beginFor = (dialect: Database['dialect'], attempt: number): string[] =>
    dialect === 'oracle' ? isolationFor(dialect, attempt) : [openTransaction(dialect), ...isolationFor(dialect, attempt)];

/** The server refused because someone changed the same row meanwhile, or two waited for each other. Nothing ran. */
export const isSerializationFailure = (message: string): boolean => /could not serialize access|can't serialize access|ORA-08177|deadlock victim/i.test(message);

/**
 * Run statements with their pictures around them, all in one transaction.
 * Returns the statements' own results and the saved record's link.
 */
export async function runPictured(
    db: Pick<Database, 'dialect' | 'writeAll'>,
    around: NonNullable<PreparedUndo['around']>,
    sqls: string[],
    options?: Parameters<Database['writeAll']>[1],
): Promise<{ results: QueryResult[]; link: string | null }> {
    const { queries, taken } = around;
    for (let attempt = 0; ; attempt++) {
        const isolation = isolationFor(db.dialect, attempt);
        const all = [...isolation, ...queries, ...sqls, ...queries];
        const from = isolation.length;
        try {
            const results = await db.writeAll(all, options);
            const rows = (start: number) => results.slice(start, start + queries.length).map((r) => r.rows);
            const link = await taken(rows(from), rows(from + queries.length + sqls.length));
            return { results: results.slice(from + queries.length, from + queries.length + sqls.length), link };
        } catch (error) {
            if (attempt >= ISOLATED_TRIES || !isSerializationFailure(error instanceof Error ? error.message : '')) throw error;
        }
    }
}

/** One statement, by the rows it names. For tables too large to picture. */
async function statementUndo(
    db: UndoSource,
    statement: StatementClassification,
    connectionId: string,
    write: UndoWriter,
    options: CaptureOptions,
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
                if (overwrites(statement.sql, db.dialect)) return none('An upsert overwrites rows that undo cannot tell apart from new ones.');
                return await insertUndo(db, statement, table, base, write, options);
            case 'UPDATE':
            case 'DELETE':
            case 'TRUNCATE':
                if (!table) return none('LiteDB could not tell which table it writes to.');
                if (overwrites(statement.sql, db.dialect)) return none('An upsert overwrites rows that undo cannot tell apart from new ones.');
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
                    // The rows themselves, so undo can tell one edited since.
                    const added = await db.read(`SELECT rowid AS rowid, * FROM ${table} WHERE rowid > ${after} AND rowid <= ${upTo} LIMIT ${UNDO_MAX_ROWS + 1}`);
                    const rows = added.rows.length <= UNDO_MAX_ROWS ? encodeRows(added.rows) : null;
                    if (rows) return write({ ...base, table, kind: 'insert', key: ['rowid'], columns: added.columns, rows });
                    return write({ ...base, table, kind: 'insert', key: ['rowid'], columns: [], rows: [], rowids: { after, upTo } });
                },
            },
        };
    }

    if (db.dialect === 'mysql') {
        return mysqlInsertUndo(db, statement, table, base, write, options);
    }

    // Postgres has no row address to find new rows by: they come back from RETURNING.
    if (!options.returning) return { undo: null, reason: 'Rows a Postgres INSERT adds can only be found again from what it returns.' };
    // Its rows come back over the wire: only an INSERT of listed rows, whose
    // count is known, is rewritten. One fed by a SELECT could return millions.
    if (!topWords(tokenize(statement.sql, 'postgres')).some((t) => t.value === 'VALUES')) {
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

interface MySqlInsert {
    /** The statement's column list, or null when it names none. */
    columns: string[] | null;
    /** Each tuple's expressions, as written. */
    rows: string[][];
}

/** The tuples of a MySQL `INSERT ... VALUES`, or null for any other form. */
function mysqlTuples(sql: string): MySqlInsert | null {
    const tokens = tokenize(sql, 'mysql');
    const at = tokens.findIndex((t) => t.depth === 0 && t.kind === 'word' && (t.value === 'VALUES' || t.value === 'VALUE'));
    if (at === -1) return null;
    const groups = (from: number, to: number): string[][] => {
        const out: string[][] = [];
        for (let i = from; i < to; i++) {
            if (tokens[i].value !== '(' || tokens[i].depth !== 0) continue;
            const items: string[] = [];
            let start = i + 1;
            for (i += 1; i < to; i++) {
                const close = tokens[i].kind === 'punct' && tokens[i].value === ')' && tokens[i].depth === 0;
                const comma = tokens[i].kind === 'punct' && tokens[i].value === ',' && tokens[i].depth === 1;
                if (!close && !comma) continue;
                if (i > start) items.push(sql.slice(tokens[start].start, tokens[i - 1].end));
                start = i + 1;
                if (close) break;
            }
            out.push(items);
        }
        return out;
    };
    const list = groups(0, at)[0] ?? null;
    return { columns: list && list.length ? list.map((c) => nameParts(c, 'mysql').pop() ?? c) : null, rows: groups(at + 1, tokens.length) };
}

/**
 * MySQL returns no new rows, so they are read back by key: the keys the
 * statement lists, or those above the largest there was before. What comes
 * back has to be exactly as many rows as the statement lists; anything else
 * means someone else wrote too, and then nothing is saved.
 */
async function mysqlInsertUndo(
    db: UndoSource,
    statement: StatementClassification,
    table: string,
    base: Base,
    write: UndoWriter,
    options: CaptureOptions,
): Promise<CaptureResult> {
    const none = (reason: string): CaptureResult => ({ undo: null, reason });
    if (topWords(tokenize(statement.sql, 'mysql')).some((t) => t.value === 'IGNORE')) {
        return none('INSERT IGNORE may skip rows, so undo cannot tell which ones it added.');
    }
    const all = await columnsOf(db, table);
    const key = all.filter((c) => c.isPrimaryKey);
    if (key.length !== 1 || !/int/.test(typeWords(key[0].type))) {
        return none('MySQL gives back no new rows, so undo needs a single integer primary key to find them by.');
    }
    const column = key[0].name;
    const given = options.inserted;
    const tuples = given
        ? { columns: given.columns, rows: given.rows.map((row) => row.map((v) => (v === null || v === undefined ? 'NULL' : String(v)))) }
        : mysqlTuples(statement.sql);
    if (!tuples || tuples.rows.length === 0) return none('Only a MySQL INSERT that lists its rows in VALUES is saved.');
    if (tuples.rows.length > UNDO_MAX_ROWS) return none(`It adds more than ${MAX} rows, too many to keep a copy of.`);
    const names = tuples.columns ?? all.map((c) => c.name);
    const at = names.findIndex((n) => n.toLowerCase() === column.toLowerCase());
    const values = tuples.rows.map((row) => (at === -1 || row.length === 0 ? 'NULL' : (row[at] ?? '').trim()));
    const literalKey = (v: string) => /^'?-?\d+'?$/.test(v) && !/^'?-?0+'?$/.test(v);
    const listed = values.every(literalKey);
    if (!listed && !values.every((v) => /^(null|default)$/i.test(v))) {
        return none('Its key values are computed, so undo cannot tell which rows it added.');
    }
    const quoted = `\`${column.replace(/`/g, '``')}\``;
    const largest = async () => Number((await db.read(`SELECT COALESCE(MAX(${quoted}), 0) FROM ${table}`)).rows[0]?.[0] ?? 0);
    const after = listed ? 0 : await largest();
    if (!Number.isSafeInteger(after)) return none('Its key is too large to compare exactly.');
    const keys = values.map((v) => v.replace(/'/g, ''));
    return {
        reason: null,
        undo: {
            save: async () => {
                const where = listed ? `${quoted} IN (${keys.join(', ')})` : `${quoted} > ${after}`;
                const added = await db.read(`SELECT * FROM ${table} WHERE ${where} LIMIT ${UNDO_MAX_ROWS + 1}`);
                if (added.rows.length !== tuples.rows.length) return null;
                const rows = encodeRows(added.rows);
                if (!rows) return null;
                return write({ ...base, table, kind: 'insert', key: [column], columns: added.columns, rows });
            },
        },
    };
}

/** MySQL's generated columns, which cannot be written back: the server computes them. */
async function mysqlGenerated(db: UndoSource, table: string): Promise<Set<string>> {
    const { rows } = await db.read(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE ${mysqlSchema(db, table)} AND TABLE_NAME = ${literalFor(db, sqliteLookup(db, table).lookup)} AND COALESCE(GENERATION_EXPRESSION, '') <> ''`,
    );
    return new Set(rows.map((r) => String(r[0])));
}

/** The same rows without the columns named. */
function withoutColumns(columns: string[], rows: Encoded[][], drop: Set<string>): { columns: string[]; rows: Encoded[][] } {
    if (drop.size === 0) return { columns, rows };
    const keep = columns.map((c) => !drop.has(c));
    return { columns: columns.filter((_, i) => keep[i]), rows: rows.map((row) => row.filter((_, i) => keep[i])) };
}

/** Whether a MySQL UPDATE or DELETE names more than one table. */
function mysqlManyTables(statement: StatementClassification): boolean {
    const tokens = tokenize(statement.sql, 'mysql').filter((t) => t.depth === 0);
    const end = tokens.findIndex((t) => t.kind === 'word' && (t.value === 'SET' || t.value === 'WHERE'));
    return tokens
        .slice(0, end === -1 ? tokens.length : end)
        .some((t) => (t.kind === 'word' && (t.value === 'JOIN' || t.value === 'USING')) || (t.kind === 'punct' && t.value === ','));
}

async function rowsUndo(
    db: UndoSource,
    statement: StatementClassification,
    table: string,
    base: Base,
    write: UndoWriter,
): Promise<CaptureResult> {
    if (statement.verb === 'TRUNCATE') {
        const target = objectTarget(statement.sql.replace(/^\s*truncate\s+(table\s+)?/i, 'TRUNCATE TABLE '), db.dialect);
        if (target.names.length > 1) return { undo: null, reason: 'It empties more than one table.' };
        if (target.cascade) return { undo: null, reason: 'CASCADE also empties the tables that refer to it, which undo cannot put back.' };
    }
    if (db.dialect === 'mysql' && statement.verb !== 'TRUNCATE' && mysqlManyTables(statement)) {
        return { undo: null, reason: 'It changes or joins more than one table, which undo cannot put back.' };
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

    // Undo would look for its rows under the key they had.
    if (setsKey({ key, columns: key }, statement, db.dialect)) return { undo: null, reason: 'It gives rows a new key, so they could not be found again.' };

    const result: QueryResult = await db.read(sql);
    if (result.rows.length === 0) return { undo: null, reason: null };
    if (result.rows.length > UNDO_MAX_ROWS) return { undo: null, reason: `It changes more than ${MAX} rows, too many to keep a copy of.` };
    const assignedCount = query.assigned?.length ?? 0;
    const width = result.columns.length - assignedCount;
    const rows = encodeRows(result.rows.map((row) => row.slice(0, width)));
    const after = assignedCount ? encodeRows(result.rows.map((row) => row.slice(width))) : [];
    if (!rows || !after) return { undo: null, reason: 'An array column cannot be put back exactly.' };
    const kept = withoutColumns(
        result.columns.slice(0, width),
        rows,
        db.dialect === 'mysql' ? await mysqlGenerated(db, table) : new Set<string>(),
    );
    const record: UndoRecord = {
        ...base,
        table,
        kind: statement.verb === 'UPDATE' ? 'update' : 'delete',
        key,
        columns: kept.columns,
        rows: kept.rows,
        ...(assignedCount ? { assigned: query.assigned, after } : {}),
    };
    return { reason: null, undo: { save: () => write(record) } };
}

async function createUndo(db: UndoSource, statement: StatementClassification, base: Base, write: UndoWriter): Promise<CaptureResult> {
    const target = objectTarget(statement.sql, db.dialect);
    if (!target.object || target.materialized) {
        return { undo: null, reason: `Undo covers tables, views and indexes, not ${target.word ? `a ${target.word.toLowerCase()}` : 'this'}.` };
    }
    if (target.orReplace) return { undo: null, reason: 'CREATE OR REPLACE may replace something that existed, which undo cannot bring back.' };
    const name = target.names[0];
    if (!name) return { undo: null, reason: 'It has no name to drop it by.' };
    const onTable = target.object === 'index' && db.dialect === 'mysql' ? target.onTable : null;
    if (target.object === 'index' && db.dialect === 'mysql' && !onTable) return { undo: null, reason: 'LiteDB could not tell which table the index is on.' };
    // With IF NOT EXISTS and the name taken, it makes nothing.
    if (await exists(db, target.object, name, onTable)) return { undo: null, reason: null };
    const object = target.object;
    const lookup = db.dialect !== 'postgres' ? sqliteLookup(db, name) : { schema: null, lookup: undefined };
    return {
        reason: null,
        undo: {
            save: async () => {
                if (!(await exists(db, object, name, onTable))) return null;
                const expectRows = object === 'table' ? Number((await db.read(`SELECT COUNT(*) FROM ${name}`)).rows[0]?.[0] ?? 0) : undefined;
                return write({
                    ...base,
                    kind: 'create',
                    table: name,
                    object,
                    ...(lookup.lookup ? { lookup: lookup.lookup, schema: lookup.schema } : {}),
                    ...(expectRows !== undefined ? { expectRows } : {}),
                    ...(onTable ? { onTable } : {}),
                    key: [],
                    columns: [],
                    rows: [],
                });
            },
        },
    };
}

async function dropUndo(db: UndoSource, statement: StatementClassification, base: Base, write: UndoWriter): Promise<CaptureResult> {
    const target = objectTarget(statement.sql, db.dialect);
    if (!target.object || target.materialized) {
        return { undo: null, reason: `Undo covers tables, views and indexes, not ${target.word ? `a ${target.word.toLowerCase()}` : 'this'}.` };
    }
    if (target.names.length !== 1) return { undo: null, reason: 'It drops more than one object.' };
    if (target.cascade) return { undo: null, reason: 'CASCADE also drops what depends on it, which undo cannot rebuild.' };
    const name = target.names[0];
    const object = target.object;
    const onTable = object === 'index' && db.dialect === 'mysql' ? target.onTable : null;
    // With IF EXISTS and nothing there, it drops nothing.
    if (!(await exists(db, object, name, onTable))) return { undo: null, reason: null };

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

    if (db.dialect === 'mysql') return mysqlDropUndo(db, name, object, onTable, record, write);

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

/** MySQL's DEFINER clause names an account the restore may not be allowed to act as. */
function withoutDefiner(sql: string): string {
    return sql.replace(/\sDEFINER\s*=\s*(`[^`]*`|'[^']*'|\S+)@(`[^`]*`|'[^']*'|\S+)/i, '');
}

async function mysqlDropUndo(
    db: UndoSource,
    name: string,
    object: UndoObject,
    onTable: string | null,
    record: (definition: string[], columns?: string[], rows?: Encoded[][], extra?: Partial<UndoRecord>) => UndoRecord,
    write: UndoWriter,
): Promise<CaptureResult> {
    const { schema, lookup } = sqliteLookup(db, name);
    const extra = { lookup, schema };
    if (object === 'index') {
        if (!onTable) return { undo: null, reason: 'LiteDB could not tell which table the index is on.' };
        const { rows } = await db.read(
            `SELECT NON_UNIQUE, COLUMN_NAME, SUB_PART, INDEX_TYPE FROM information_schema.STATISTICS
             WHERE ${mysqlSchema(db, onTable)} AND TABLE_NAME = ${literalFor(db, sqliteLookup(db, onTable).lookup)} AND INDEX_NAME = ${literalFor(db, lookup)}
             ORDER BY SEQ_IN_INDEX`,
        );
        if (rows.length === 0 || rows.some((r) => r[1] === null)) return { undo: null, reason: `LiteDB could not read the definition of ${name}.` };
        const q = (n: string) => `\`${n.replace(/`/g, '``')}\``;
        const columns = rows.map((r) => (r[2] === null ? q(String(r[1])) : `${q(String(r[1]))}(${r[2]})`)).join(', ');
        const kind = Number(rows[0][0]) === 0 ? 'UNIQUE ' : String(rows[0][3]) === 'FULLTEXT' ? 'FULLTEXT ' : String(rows[0][3]) === 'SPATIAL' ? 'SPATIAL ' : '';
        const saved = record([`CREATE ${kind}INDEX ${name} ON ${onTable} (${columns})`], [], [], { ...extra, onTable });
        return { reason: null, undo: { save: () => write(saved) } };
    }
    if (object === 'view') {
        const shown = await db.read(`SHOW CREATE VIEW ${name}`);
        const definition = String(shown.rows[0]?.[1] ?? '');
        if (!definition) return { undo: null, reason: `LiteDB could not read the definition of ${name}.` };
        const saved = record([withoutDefiner(definition)], [], [], extra);
        return { reason: null, undo: { save: () => write(saved) } };
    }
    const shown = await db.read(`SHOW CREATE TABLE ${name}`);
    const create = String(shown.rows[0]?.[1] ?? '');
    if (!create) return { undo: null, reason: `LiteDB could not read the definition of ${name}.` };
    const triggers = await db.read(
        `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE ${mysqlSchema(db, name).replace('TABLE_SCHEMA', 'EVENT_OBJECT_SCHEMA')} AND EVENT_OBJECT_TABLE = ${literalFor(db, lookup)}`,
    );
    const definition = [create];
    for (const row of triggers.rows) {
        const trigger = String(row[0]);
        const prefix = schema ? `\`${schema.replace(/`/g, '``')}\`.` : '';
        const shownTrigger = await db.read(`SHOW CREATE TRIGGER ${prefix}\`${trigger.replace(/`/g, '``')}\``);
        const sql = String(shownTrigger.rows[0]?.[2] ?? '');
        if (sql) definition.push(withoutDefiner(sql));
    }
    const data = await db.read(`SELECT * FROM ${name} LIMIT ${UNDO_MAX_ROWS + 1}`);
    if (data.rows.length > UNDO_MAX_ROWS) return { undo: null, reason: `It holds more than ${MAX} rows, too many to keep a copy of.` };
    const rows = encodeRows(data.rows);
    if (!rows) return { undo: null, reason: 'A value in it cannot be put back exactly.' };
    const kept = withoutColumns(data.columns, rows, await mysqlGenerated(db, name));
    const saved = record(definition, kept.columns, kept.rows, extra);
    return { reason: null, undo: { save: () => write(saved) } };
}

/**
 * The agents' entry point: one record for everything an approval runs.
 */
export function captureUndo(
    db: UndoSource,
    statements: StatementClassification[],
    connectionId: string,
    write: UndoWriter,
): Promise<CaptureResult> {
    return prepareUndoFor(db, statements, connectionId, write, { around: true });
}
