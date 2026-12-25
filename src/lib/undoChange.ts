// What a change did, as the difference between two pictures of the tables it
// could touch, and how to put that difference back.
//
// The pictures are taken in mcp/src/undoImage.ts. Every value in them is SQL
// text the database itself wrote (quote(), quote_nullable(), QUOTE()), never a
// driver's number or date: what goes back is exactly what was there, whichever
// driver read it, and two values are the same when their text is.
//
// Free of Node, browser and Tauri imports: the server, the app and the
// self-tests share it.

import { longOracleLiteral, withBytesHint } from './db/sqlLiteral';
import type { SqlDialect } from './schemaTypes';
import { quoteName, textLiteral } from './sqlDialect';

/** A row: one SQL literal per column. */
export type Row = string[];

export interface TableShape {
    /** Quoted and qualified, as SQL. */
    name: string;
    /** What finds a row again. Empty: only the whole row does. */
    key: string[];
    /** Columns that can be written, key included, in `exprs` order. */
    columns: string[];
    /** Each column read as a literal. */
    exprs: string[];
    /** Triggers of the user's that putting rows back must not fire. */
    triggers: { name: string; sql: string }[];
    /** Foreign keys out of it, to order the restoring writes by. */
    parents: string[];
    /** Foreign keys into it whose rule changes or deletes the rows that refer to it. */
    children: { table: string; columns: string[]; refs: string[] }[];
    /** Foreign keys to itself. MySQL checks them row by row, so there rows have an order. */
    self: { columns: string[]; refs: string[] }[];
    /** A column that counts by itself and takes no other value unless told to: GENERATED ALWAYS, or SQL Server's IDENTITY. */
    identity?: boolean;
    /** Which one, where the way around it names it (SQL Server, Oracle). */
    identityColumn?: string;
}

export interface TableChange extends TableShape {
    added: Row[];
    removed: Row[];
    changed: { before: Row; after: Row }[];
}

/**
 * What a change did to the schema, with the statements that reverse it and the
 * questions that say whether they still may: each `guards` query has to answer
 * what it answered just after the change.
 */
export interface SchemaChange {
    statements: string[];
    guards: { sql: string; answer: string }[];
    /** SQLite: foreign keys off while tables are rebuilt. */
    foreignKeysOff?: boolean;
    /** Make this again when a later statement fails (MySQL commits each one). */
    summary: string;
}

export interface Change {
    tables: TableChange[];
    schema?: SchemaChange;
    /** Something it did that is not in here, in a sentence. */
    partial?: string;
}

export { quoteName };

const CHUNK = 200;
const SEP = '\u0000';
const at = (table: TableShape, row: Row) => table.key.map((k) => row[table.columns.indexOf(k)]).join(SEP);

// --- the difference ---------------------------------------------------------------

/** What turned `before` into `after`. */
export function diffRows(shape: TableShape, before: Row[], after: Row[]): TableChange {
    const change: TableChange = { ...shape, added: [], removed: [], changed: [] };
    if (shape.key.length === 0) {
        const left = new Map<string, Row[]>();
        for (const row of before) left.set(row.join(SEP), [...(left.get(row.join(SEP)) ?? []), row]);
        for (const row of after) {
            const same = left.get(row.join(SEP));
            if (same?.length) same.pop();
            else change.added.push(row);
        }
        for (const rows of left.values()) change.removed.push(...rows);
        return change;
    }
    const were = new Map(before.map((row) => [at(shape, row), row]));
    for (const row of after) {
        const key = at(shape, row);
        const was = were.get(key);
        were.delete(key);
        if (!was) change.added.push(row);
        else if (was.some((v, i) => v !== row[i])) change.changed.push({ before: was, after: row });
    }
    change.removed.push(...were.values());
    return change;
}

export const isEmpty = (t: TableChange): boolean => t.added.length + t.removed.length + t.changed.length === 0;

/** The change that undoing `change` makes: undoing that does it again. */
export function inverse(change: Change): Change {
    return {
        tables: change.tables.map((t) => ({
            ...t,
            added: t.removed,
            removed: t.added,
            changed: t.changed.map((c) => ({ before: c.after, after: c.before })),
        })),
    };
}

// --- what is there now -------------------------------------------------------------

function chunks<T>(items: T[]): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
    return out;
}

/** `columns` IN these values. Each value is already a literal. */
export function inList(columns: string[], values: string[][], dialect: SqlDialect): string {
    const names = columns.map((c) => (dialect === 'sqlite' && c === 'rowid' ? c : quoteName(c, dialect)));
    // Before 23, Oracle takes a thousand values in a list.
    if (dialect === 'oracle' && values.length > 1000) {
        const parts: string[] = [];
        for (let i = 0; i < values.length; i += 1000) parts.push(inList(columns, values.slice(i, i + 1000), dialect));
        return `(${parts.join(' OR ')})`;
    }
    // SQL Server compares one value at a time.
    if (dialect === 'mssql' && columns.length > 1) return `(${values.map((v) => `(${names.map((n, i) => `${n} = ${v[i]}`).join(' AND ')})`).join(' OR ')})`;
    if (columns.length === 1) return `${names[0]} IN (${values.map((v) => v[0]).join(', ')})`;
    const tuples = values.map((v) => `(${v.join(', ')})`).join(', ');
    // Row values: SQLite wants VALUES, where Postgres would call the literals text.
    return `(${names.join(', ')}) IN (${dialect === 'sqlite' ? `VALUES ${tuples}` : tuples})`;
}

const wholeRow = (t: TableShape, row: Row, dialect: SqlDialect) =>
    t.exprs
        .map((e, i) => {
            const text = asText(row[i], dialect);
            // `=` takes no CLOB.
            return dialect === 'oracle' && e.includes('TO_CLOB(') ? `DBMS_LOB.COMPARE(${e}, ${text}) = 0` : `${e} = ${text}`;
        })
        .join(' AND ');

/** A literal as the text it is, to compare with what its expression returns. */
function asText(literal: string, dialect: SqlDialect): string {
    if (dialect === 'mssql' || dialect === 'oracle') return textLiteral(literal, dialect);
    return `'${(dialect === 'mysql' ? literal.replace(/\\/g, '\\\\') : literal).replace(/'/g, "''")}'`;
}

/**
 * A value as it goes into a write. The database spells it as one literal,
 * which two of them do not always take back: SQL Server joins a line that ends
 * in a backslash to the next, and Oracle's literals have a length.
 */
export function written(literal: string, dialect: SqlDialect): string {
    if (dialect === 'oracle') return longOracleLiteral(literal);
    if (dialect === 'mssql' && /^N'/.test(literal) && /\\[\r\n]/.test(literal)) return textLiteral(literal.slice(2, -1).replace(/''/g, "'"), 'mssql');
    return literal;
}

/** Literals a CASE can choose between, all of them short. */
const PLAIN_VALUE = /^(NULL$|-?[\d.]|N?'|TO_DATE\(|TO_TIMESTAMP|TO_[DY]\w+INTERVAL\(|HEXTORAW\(|UTL_RAW\.)/;

/**
 * The UPDATEs that set columns of single rows, `where` being their keys. One
 * by one is a trip to the server each, which for thousands of rows is minutes
 * on SQL Server and Oracle: one gets several statements at once, the other
 * one statement for several rows.
 */
export function updateRows(name: string, rows: { set: [string, string][]; where: string }[], dialect: SqlDialect): string[] {
    const quote = (c: string) => (dialect === 'sqlite' && c === 'rowid' ? c : quoteName(c, dialect));
    const one = (r: (typeof rows)[number]) => withBytesHint(`UPDATE ${name} SET ${r.set.map(([c, v]) => `${quote(c)} = ${written(v, dialect)}`).join(', ')} WHERE ${r.where}`);
    if (dialect !== 'oracle') return rows.map(one);
    const alone: string[] = [];
    const alike = new Map<string, typeof rows>();
    for (const r of rows) {
        const columns = r.set.map(([c]) => c).join(SEP);
        if (r.set.every(([, v]) => PLAIN_VALUE.test(v) && written(v, dialect) === v)) alike.set(columns, [...(alike.get(columns) ?? []), r]);
        else alone.push(one(r));
    }
    for (const list of alike.values()) {
        for (const part of chunks(list)) {
            if (part.length === 1) alone.push(one(part[0]));
            else {
                const set = part[0].set.map(([c, first], i) => {
                    // The same for all of them, NULL among others, of which a CASE cannot tell the type.
                    const same = part.every((r) => r.set[i][1] === first);
                    return `${quote(c)} = ${same ? first : `CASE ${part.map((r) => `WHEN ${r.where} THEN ${r.set[i][1]}`).join(' ')} END`}`;
                });
                alone.push(`UPDATE ${name} SET ${set.join(', ')} WHERE ${part.map((r) => (r.where.includes(' AND ') ? `(${r.where})` : r.where)).join(' OR ')}`);
            }
        }
    }
    return alone;
}

/** SQL Server takes many statements in one trip. */
function inBatches(statements: string[]): string[] {
    const out: string[] = [];
    let held: string[] = [];
    let size = 0;
    const flush = () => {
        if (held.length) out.push(held.join(';\n'));
        held = [];
        size = 0;
    };
    for (const sql of statements) {
        const short = /^(UPDATE|DELETE TOP) /.test(sql) && sql.length < 100_000;
        if (!short || held.length >= CHUNK || size + sql.length > 500_000) flush();
        if (!short) out.push(sql);
        else {
            held.push(sql);
            size += sql.length;
        }
    }
    flush();
    return out;
}

/** The INSERTs that make `rows`. */
export function insertRows(t: Pick<TableShape, 'name' | 'identity'>, columns: string[], rows: Row[], dialect: SqlDialect): string[] {
    const names = columns.map((c) => (dialect === 'sqlite' && c === 'rowid' ? c : quoteName(c, dialect))).join(', ');
    const into = `INSERT INTO ${t.name} (${names})${dialect === 'postgres' && t.identity ? ' OVERRIDING SYSTEM VALUE' : ''}`;
    return chunks(rows).flatMap((part) => {
        const values = part.map((r) => r.map((v) => written(v, dialect)).join(', '));
        if (dialect === 'oracle') {
            // Before 23, VALUES takes one row. A long value has another type than a short one, so such rows go in one by one.
            if (part.length === 1 || part.some((r) => r.some((v) => written(v, dialect) !== v))) return values.map((v) => withBytesHint(`${into} VALUES (${v})`));
            return [`${into} ${values.map((v) => `SELECT ${v} FROM dual`).join(' UNION ALL ')}`];
        }
        const insert = `${into} VALUES ${values.map((v) => `(${v})`).join(', ')}`;
        return [dialect === 'mssql' && t.identity ? `SET IDENTITY_INSERT ${t.name} ON; ${insert}; SET IDENTITY_INSERT ${t.name} OFF` : insert];
    });
}

export interface StateQuery {
    sql: string;
    table: number;
    /** 'rows': its rows as they are now. 'child': rows elsewhere that a delete would take along. */
    kind: 'rows' | 'child' | 'guard';
    /** For 'child': which. For 'guard': which. */
    index: number;
}

/** Reads to run before planning. Their results go to `planChange`, in order. */
export function stateQueries(change: Change, dialect: SqlDialect): StateQuery[] {
    const out: StateQuery[] = [];
    change.schema?.guards.forEach((g, index) => out.push({ sql: g.sql, table: -1, kind: 'guard', index }));
    change.tables.forEach((t, table) => {
        const rows = [...t.added, ...t.removed, ...t.changed.map((c) => c.after)];
        if (t.key.length === 0) {
            // Several at a time where a trip to the server is long, each kind of row once.
            const size = dialect === 'mssql' || dialect === 'oracle' ? 50 : 1;
            const asked = size === 1 ? rows : [...new Map(rows.map((row) => [row.join(SEP), row])).values()];
            for (let i = 0; i < asked.length; i += size) {
                const where = asked.slice(i, i + size).map((row) => wholeRow(t, row, dialect));
                const sql = `SELECT ${t.exprs.join(', ')} FROM ${t.name} WHERE ${where.length === 1 ? where[0] : where.map((w) => `(${w})`).join(' OR ')}`;
                out.push({ sql, table, kind: 'rows', index: 0 });
            }
            return;
        }
        for (const part of chunks(rows)) {
            const keys = part.map((row) => t.key.map((k) => row[t.columns.indexOf(k)]));
            out.push({ sql: `SELECT ${t.exprs.join(', ')} FROM ${t.name} WHERE ${inList(t.key, keys, dialect)}`, table, kind: 'rows', index: 0 });
        }
        t.children.forEach((child, index) => {
            const refs = child.refs.map((r) => t.columns.indexOf(r));
            if (refs.some((r) => r < 0)) return;
            for (const part of chunks(t.added)) {
                const values = part.map((row) => refs.map((r) => row[r])).filter((v) => !v.includes('NULL'));
                if (!values.length) continue;
                const shape = change.tables.find((x) => x.name === child.table);
                const cols = shape ? shape.exprs.join(', ') : 'COUNT(*)';
                out.push({ sql: `SELECT ${cols} FROM ${child.table} WHERE ${inList(child.columns, values, dialect)}`, table, kind: 'child', index });
            }
        });
    });
    return out;
}

// --- putting it back ----------------------------------------------------------------

export interface ChangePlan {
    statements: string[];
    restore: number;
    skipped: number;
    /** Run once the rest is over, whether it worked or not. */
    after?: string[];
    /** Rows put back, changed back and taken out, for the dialog. */
    counts: { table: string; back: number; reset: number; out: number }[];
    reason?: string;
    /** What this plan undoes: part of the record, when some rows changed since. */
    applied: Change;
}

/** Tables with the ones others refer to first. */
function parentsFirst(tables: TableChange[]): TableChange[] {
    const done = new Set<string>();
    const out: TableChange[] = [];
    const visit = (t: TableChange, path: Set<string>) => {
        if (done.has(t.name) || path.has(t.name)) return;
        path.add(t.name);
        for (const p of t.parents) {
            const parent = tables.find((x) => x.name === p);
            if (parent) visit(parent, path);
        }
        done.add(t.name);
        out.push(t);
    };
    for (const t of tables) visit(t, new Set());
    return out;
}

/** A table's rows, the ones others in it refer to first. */
function rowsInOrder(t: TableChange, rows: Row[]): Row[] {
    if (!t.self.length) return rows;
    const value = (row: Row, columns: string[]) => columns.map((c) => row[t.columns.indexOf(c)]).join(SEP);
    const found = t.self.map((fk) => new Map(rows.map((r) => [value(r, fk.refs), r])));
    const done = new Set<Row>();
    const out: Row[] = [];
    for (const start of rows) {
        // Up the chain from each row, then back down: a list, since a chain may be long.
        const chain: Row[] = [];
        for (let row: Row | undefined = start; row && !done.has(row) && !chain.includes(row); ) {
            chain.push(row);
            const at: Row = row;
            row = t.self.map((fk, i) => found[i].get(value(at, fk.columns))).find((r) => r && !done.has(r) && !chain.includes(r));
        }
        for (const row of chain.reverse()) {
            done.add(row);
            out.push(row);
        }
    }
    return out;
}

export function planChange(change: Change, dialect: SqlDialect, queries: StateQuery[], results: unknown[][][]): ChangePlan {
    const refuse = (reason: string): ChangePlan => ({ statements: [], restore: 0, skipped: 0, counts: [], reason, applied: { tables: [] } });
    for (const [q, query] of queries.entries()) {
        if (query.kind !== 'guard') continue;
        if (answerOf(results[q]) !== change.schema?.guards[query.index].answer) {
            return refuse('What it changed has been changed again since, so undoing it would overwrite newer work.');
        }
    }

    const now = change.tables.map(() => [] as Row[]);
    queries.forEach((q, i) => {
        if (q.kind === 'rows') now[q.table].push(...results[i].map((r) => r.map(String)));
    });
    let skipped = 0;
    const applied: TableChange[] = change.tables.map((t, i) => {
        const held = new Map<string, Row>();
        const spare = new Map<string, number>();
        for (const row of now[i]) {
            if (t.key.length) held.set(at(t, row), row);
        }
        if (!t.key.length) {
            // Each copy of a row was asked for once per copy saved.
            for (const [q, query] of queries.entries()) {
                if (query.kind !== 'rows' || query.table !== i) continue;
                const found = new Map<string, number>();
                for (const row of results[q]) found.set(row.map(String).join(SEP), (found.get(row.map(String).join(SEP)) ?? 0) + 1);
                for (const [row, copies] of found) spare.set(row, copies);
            }
        }
        const keep = <T,>(list: T[], still: (item: T) => boolean) =>
            list.filter((item) => {
                const yes = still(item);
                if (!yes) skipped++;
                return yes;
            });
        const take = (row: Row) => {
            const left = spare.get(row.join(SEP)) ?? 0;
            if (left > 0) spare.set(row.join(SEP), left - 1);
            return left > 0;
        };
        const added = keep(t.added, (row) => (t.key.length ? held.get(at(t, row))?.join(SEP) === row.join(SEP) : take(row)));
        const out = new Set(added.map((row) => at(t, row)));
        return {
            ...t,
            added,
            removed: keep(t.removed, (row) => !t.key.length || !held.has(at(t, row)) || out.has(at(t, row))),
            changed: keep(t.changed, (c) => {
                const row = held.get(at(t, c.after));
                return !!row && c.after.every((v, n) => v === c.before[n] || v === row[n]);
            }),
        };
    });

    // Deleting a row may take others with it. Only ones this change made may go.
    for (const [q, query] of queries.entries()) {
        if (query.kind !== 'child') continue;
        const child = change.tables[query.table].children[query.index];
        const own = applied.find((x) => x.name === child.table);
        const mine = new Set([...(own?.added ?? []), ...(own?.changed.map((c) => c.after) ?? [])].map((r) => (own?.key.length ? at(own, r) : r.join(SEP))));
        const others = own
            ? results[q].filter((r) => {
                  const row = r.map(String);
                  return !mine.has(own.key.length ? at(own, row) : row.join(SEP));
              }).length
            : Number(results[q][0]?.[0] ?? 0);
        if (others > 0) {
            return refuse(`${others} newer row${others === 1 ? '' : 's'} in ${child.table} now depend${others === 1 ? 's' : ''} on what it added, and would be deleted too.`);
        }
    }

    const statements: string[] = [];
    const ident = (n: string) => (dialect === 'sqlite' && n === 'rowid' ? n : quoteName(n, dialect));
    const live = applied.filter((t) => !isEmpty(t));
    const order = parentsFirst(live);

    // MySQL cannot switch its triggers off, and Oracle not without ending the transaction.
    const triggersRun = dialect === 'mysql' || dialect === 'oracle';
    const muted = triggersRun ? [] : live.filter((t) => t.triggers.length > 0);
    if (dialect === 'sqlite' && live.length) statements.push('PRAGMA defer_foreign_keys = ON');
    for (const t of muted) {
        if (dialect === 'postgres') statements.push(`ALTER TABLE ${t.name} DISABLE TRIGGER USER`);
        else if (dialect === 'mssql') statements.push(`ALTER TABLE ${t.name} DISABLE TRIGGER ${t.triggers.map((x) => quoteName(x.name, dialect)).join(', ')}`);
        else for (const trigger of t.triggers) statements.push(`DROP TRIGGER ${quoteName(trigger.name, dialect)}`);
    }

    const where = (t: TableChange, row: Row) =>
        t.key.length ? t.key.map((k) => `${ident(k)} = ${row[t.columns.indexOf(k)]}`).join(' AND ') : wholeRow(t, row, dialect);
    const differing = (t: TableChange, from: Row, to: Row) => t.columns.flatMap((c, i): [string, string][] => (from[i] === to[i] ? [] : [[c, to[i]]]));

    // A row whose key was changed: changed back as one row, so that what
    // refers to it follows rather than being orphaned or deleted.
    const moved = new Map<TableChange, { added: Set<Row>; removed: Set<Row> }>();
    for (const t of order) {
        const pairs = { added: new Set<Row>(), removed: new Set<Row>() };
        moved.set(t, pairs);
        if (!t.key.length || !t.added.length || t.added.length > CHUNK) continue;
        // Its own number is the one thing about a row that never changes there.
        if (t.identityColumn && t.key.includes(t.identityColumn)) continue;
        const rest = (row: Row) => row.filter((_, i) => !t.key.includes(t.columns[i])).join(SEP);
        for (const gone of t.removed) {
            const same = t.added.filter((a) => rest(a) === rest(gone));
            const twins = t.removed.filter((r) => rest(r) === rest(gone));
            // A lone pair is one row moved even when only its key is left to tell.
            if (same.length !== 1 || twins.length !== 1) continue;
            pairs.added.add(same[0]);
            pairs.removed.add(gone);
            statements.push(...updateRows(t.name, [{ set: differing(t, same[0], gone), where: where(t, same[0]) }], dialect));
        }
    }

    for (const t of [...order].reverse()) {
        // A row that refers to another in the same table goes before it.
        const rows = rowsInOrder(t, t.added.filter((r) => !moved.get(t)?.added.has(r))).reverse();
        if (t.key.length) {
            const parts = dialect === 'mysql' && t.self.length ? rows.map((r) => [r]) : chunks(rows);
            for (const part of parts) {
                statements.push(`DELETE FROM ${t.name} WHERE ${inList(t.key, part.map((r) => t.key.map((k) => r[t.columns.indexOf(k)])), dialect)}`);
            }
        } else {
            for (const row of rows) {
                const whole = wholeRow(t, row, dialect);
                if (dialect === 'mssql') statements.push(`DELETE TOP (1) FROM ${t.name} WHERE ${whole}`);
                else if (dialect === 'oracle') statements.push(`DELETE FROM ${t.name} WHERE ${whole} AND ROWNUM = 1`);
                else statements.push(dialect === 'mysql' ? `DELETE FROM ${t.name} WHERE ${whole} LIMIT 1` : `DELETE FROM ${t.name} WHERE ctid = (SELECT ctid FROM ${t.name} WHERE ${whole} LIMIT 1)`);
            }
        }
    }
    const after: string[] = [];
    for (const t of order) {
        const rows = rowsInOrder(t, t.removed.filter((r) => !moved.get(t)?.removed.has(r)));
        if (rows.length && dialect === 'oracle' && t.identityColumn) {
            // The one way to give such a column a number: for a moment it is one that may also be given.
            const modify = (when: string) => `ALTER TABLE ${t.name} MODIFY ${ident(t.identityColumn ?? '')} GENERATED ${when} AS IDENTITY`;
            statements.unshift(modify('BY DEFAULT'));
            after.push(modify('ALWAYS'));
        }
        statements.push(...insertRows(t, t.columns, rows, dialect));
        if (dialect !== 'oracle' || !t.triggers.length || !t.key.length) continue;
        // A trigger that numbers new rows would give these another key than the one they had.
        for (const part of chunks(rows)) {
            statements.push(
                `DECLARE n NUMBER; BEGIN SELECT COUNT(*) INTO n FROM ${t.name} WHERE ${inList(t.key, part.map((r) => t.key.map((k) => r[t.columns.indexOf(k)])), dialect)}; ` +
                    `IF n <> ${part.length} THEN RAISE_APPLICATION_ERROR(-20000, ${textLiteral(`A trigger on ${t.name} gives the rows other keys than they had, so they cannot be put back.`, dialect)}); END IF; END`,
            );
        }
    }
    for (const t of order) {
        statements.push(...updateRows(t.name, t.changed.map((c) => ({ set: differing(t, c.after, c.before), where: where(t, c.after) })), dialect));
    }
    // Where triggers ran: rows they changed on the way are set to what they
    // were once more, now that nothing else is to come.
    if (triggersRun && live.some((t) => t.triggers.length)) {
        for (const t of live.filter((x) => !x.triggers.length)) {
            const all = (c: { before: Row }) => t.columns.flatMap((n, i): [string, string][] => (n === t.identityColumn ? [] : [[n, c.before[i]]]));
            statements.push(...updateRows(t.name, t.changed.map((c) => ({ set: all(c), where: where(t, c.after) })), dialect));
        }
    }

    for (const t of muted) {
        if (dialect === 'postgres') statements.push(`ALTER TABLE ${t.name} ENABLE TRIGGER USER`);
        else if (dialect === 'mssql') statements.push(`ALTER TABLE ${t.name} ENABLE TRIGGER ${t.triggers.map((x) => quoteName(x.name, dialect)).join(', ')}`);
        else for (const trigger of t.triggers) statements.push(trigger.sql);
    }
    const counts = live.map((t) => {
        const pairs = moved.get(t)?.added.size ?? 0;
        return { table: t.name, back: t.removed.length - pairs, reset: t.changed.length + pairs, out: t.added.length - pairs };
    });
    const restore = counts.reduce((n, c) => n + c.back + c.reset + c.out, 0);
    const schema = change.schema;
    if (schema) {
        if (skipped > 0) return refuse('Rows it touched have changed since, so undoing it would overwrite newer work.');
        statements.push(...schema.statements);
    }
    const run = dialect === 'mssql' ? inBatches(statements) : statements;
    return { statements: restore || schema ? run : [], restore: restore + (schema ? 1 : 0), skipped, counts, ...(after.length ? { after } : {}), applied: { tables: live, ...(schema ? { schema } : {}) } };
}

/** A guard's result as text. */
export const answerOf = (rows: unknown[][]): string => rows.map((r) => r.map((v) => String(v ?? '')).join('\u0001')).join('\u0002');
