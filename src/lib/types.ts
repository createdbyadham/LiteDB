// Shared database types used by every engine's client.

import { quoteName } from './sqlDialect';
import type { SqlDialect } from './schemaTypes';

export interface TableInfo {
    /**
     * Unique key for the table in this connection, and what the UI shows.
     * In Postgres, tables outside the default schema are `schema.table`.
     */
    name: string;
    sql: string;
    /** Views are listed but read-only. Absent means table. */
    type?: 'table' | 'view';
    /** Postgres schema. Absent for SQLite. */
    schema?: string;
    /** The bare table name, without its schema. */
    table?: string;
}

/**
 * Hidden column carrying a row's physical address (SQLite rowid, or Postgres
 * `tableoid` and `ctid`) for tables with no primary key, so their rows can
 * still be edited and deleted one at a time. Never shown, never exported.
 */
export const ROW_LOCATOR = '__litedb_row__';

export interface ColumnInfo {
    cid: number;
    name: string;
    type: string;
    notnull: number;
    /** Position in the primary key, 1-based. 0 when not part of it. */
    pk: number;
    /** The column's default expression, as the database spells it. */
    defaultValue?: string | null;
    /**
     * Filled in by the database when left out of an INSERT: identity, serial,
     * SQLite's INTEGER PRIMARY KEY, or a generated column.
     */
    generated?: boolean;
    /** Computed from other columns (GENERATED ALWAYS AS): never written, not even when copying the table. */
    computed?: boolean;
}

/** Every primary-key column, in key order. SQLite numbers them 1..n; pg marks each 1. */
export function primaryKeyColumns(columns: ColumnInfo[]): ColumnInfo[] {
    return columns.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk || a.cid - b.cid);
}

export type FilterOp = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'is null' | 'is not null';

export const FILTER_OPS: { value: FilterOp; label: string; needsValue: boolean }[] = [
    { value: '=', label: 'equals', needsValue: true },
    { value: '!=', label: 'does not equal', needsValue: true },
    { value: 'contains', label: 'contains', needsValue: true },
    { value: '>', label: 'greater than', needsValue: true },
    { value: '>=', label: 'at least', needsValue: true },
    { value: '<', label: 'less than', needsValue: true },
    { value: '<=', label: 'at most', needsValue: true },
    { value: 'is null', label: 'is NULL', needsValue: false },
    { value: 'is not null', label: 'is not NULL', needsValue: false },
];

/** One condition on one column, ANDed with the others. */
export interface ColumnFilter {
    column: string;
    op: FilterOp;
    /** Typed text, or the exact value when following a foreign key. */
    value?: unknown;
}

/** One page of a table, as the grid asks for it. */
export interface TableQuery {
    limit: number;
    offset: number;
    /** Case-insensitive substring match against every column. */
    search?: string;
    sortColumn?: string | null;
    sortDirection?: 'asc' | 'desc';
    filters?: ColumnFilter[];
}

export interface TablePage {
    columns: string[];
    rows: RowData[];
    /** Rows matching the search, across all pages. */
    total: number;
    /** Set when rows are addressed by ROW_LOCATOR instead of a primary key. */
    rowLocator?: string;
    /** Views: shown, never written. */
    readOnly?: boolean;
    /** `total` is the planner's estimate: the table is too large to count on every page. */
    totalEstimated?: boolean;
}

/** `100%_off` → `100\%\_off`, for LIKE … ESCAPE '\'. */
export function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, ch => `\\${ch}`);
}

export interface ForeignKeyInfo {
    id: number;
    /** The constraint's name, where the engine names it (not SQLite). */
    name?: string;
    seq: number;
    table: string;
    from: string;
    to: string;
    on_update: string;
    on_delete: string;
    match: string;
}

/** A foreign key in another table that points at this one. */
export interface ReferencingKey {
    /** The referencing table's key. */
    table: string;
    /** Its columns, in key order. */
    columns: string[];
    /** The columns of this table they point at, in the same order. */
    refColumns: string[];
}

export interface IndexInfo {
    name: string;
    unique: boolean;
    columns: string[];
    /**
     * What made it: CREATE INDEX, or a PRIMARY KEY or UNIQUE constraint, which
     * own their index (it goes when the constraint goes). Absent means index.
     */
    origin?: 'index' | 'unique' | 'primary';
    /** Postgres: the constraint that owns it, when that name differs. */
    constraint?: string;
}

export interface RowData {
    [key: string]: unknown;
}

// Table/column names interpolated into SQL. SQL.js and our pg path don't
// support parameterized identifiers, so names are always written through
// quoteIdent: wrapped in double quotes with embedded quotes doubled, which is
// the standard escape in both SQLite and Postgres. That keeps real names like
// "Order Details", "line-items" or "Orders" (mixed case in pg) working, where
// an allowlist of [A-Za-z0-9_] rejected them.
type IdentKind = 'table' | 'column' | 'identifier';

export function assertIdent(name: string, kind: IdentKind = 'identifier'): string {
    if (typeof name !== 'string' || name.length === 0 || name.length > 1024 || name.includes('\0')) {
        throw new Error(`Invalid ${kind} name: ${String(name)}`);
    }
    return name;
}

/**
 * `Order Details` → `"Order Details"`, `a"b` → `"a""b"`. MySQL quotes names
 * with backticks and SQL Server with brackets, so pass the dialect wherever
 * the SQL may run on either.
 */
export function quoteIdent(name: string, kind: IdentKind = 'identifier', dialect: SqlDialect = 'sqlite'): string {
    return quoteName(assertIdent(name, kind), dialect);
}

/** A table the AI features know (schemaTypes.ts), as a statement names it. */
export function tableSql(table: { name: string; sqlName?: string }, dialect: SqlDialect): string {
    return table.sqlName ?? quoteIdent(table.name, 'table', dialect);
}

/**
 * Names that need quotes to be names at all: words the engine keeps for
 * itself that people do call a table or column. Not the full lists, which
 * run to hundreds; a completion for one left out is quoted by hand.
 */
const RESERVED: Partial<Record<SqlDialect, Set<string>>> = {
    mssql: new Set('add all alter and any as asc authorization backup begin between break browse bulk by cascade case check checkpoint close clustered coalesce collate column commit compute constraint contains continue convert create cross current cursor database dbcc declare default delete deny desc disk distinct distributed double drop dump else end errlvl escape except exec execute exists exit external fetch file fillfactor for foreign from full function goto grant group having holdlock identity if in index inner insert intersect into is join key kill left like lineno load merge national nocheck nonclustered not null nullif of off offsets on open option or order outer over percent pivot plan precision primary print proc procedure public raiserror read readtext reconfigure references replication restore restrict return revert revoke right rollback rowcount rowguidcol rule save schema select session_user set setuser shutdown some statistics system_user table tablesample textsize then to top tran transaction trigger truncate try_convert tsequal union unique unpivot update updatetext use user values varying view waitfor when where while with within writetext'.split(' ')),
    oracle: new Set('access add all alter and any as asc audit between by char check cluster column comment compress connect create current date decimal default delete desc distinct drop else exclusive exists file float for from grant group having identified immediate in increment index initial insert integer intersect into is level like lock long maxextents minus mlslabel mode modify noaudit nocompress not nowait null number of offline on online option or order pctfree prior public raw rename resource revoke row rowid rownum rows select session set share size smallint start successful synonym sysdate table then to trigger uid union unique update user validate values varchar varchar2 view whenever where with'.split(' ')),
};

/**
 * A name as an editor completion inserts it: bare when the database reads it
 * back unchanged, quoted otherwise. Postgres folds unquoted names to lower
 * case, so `createdAt` goes in as `"createdAt"`; Oracle folds them to upper
 * case, so `ORDERS` goes in as `orders` and `Orders` as `"Orders"`. SQLite
 * does not fold, so `Suppliers` goes in as written. Spaces and other
 * characters always quote.
 */
export function completionName(name: string, dialect: SqlDialect): string {
    if (RESERVED[dialect]?.has(name.toLowerCase())) return quoteName(name, dialect);
    if (dialect === 'oracle') return /^[A-Z][A-Z0-9_$#]*$/.test(name) ? name.toLowerCase() : quoteName(name, dialect);
    const plain = dialect === 'postgres' ? /^[a-z_][a-z0-9_]*$/ : /^[a-z_][a-z0-9_]*$/i;
    return plain.test(name) ? name : quoteName(name, dialect);
}

/** A SQL string literal: `it's` → `'it''s'`. */
export function quoteLiteral(value: string): string {
    if (value.includes('\0')) throw new Error('Invalid string literal');
    return `'${value.replace(/'/g, "''")}'`;
}
