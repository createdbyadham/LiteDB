// Oracle's catalog: the ALL_ views, for every schema the user can see into.
//
// A user in Oracle is a schema. Names are kept as the catalog has them, in
// upper case unless somebody quoted them, and always written quoted. Schemas
// that came with the database are left out, unless one is the user's own.

import { quoteIdent } from '@/lib/types';
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ReferencingKey } from '@/lib/types';
import { isComparable } from './client';
import { oracleDateLiteral, oracleKind, oracleText, oracleTypeName } from './oracleTypes';
import { cell, isYes, SchemaClient } from './schemaClient';
import { isPlainNumber, oracleBytes, quoteString, sqlLiteral, withBytesHint } from './sqlLiteral';

const TYPE_COLUMNS = 'c.data_type, c.data_type_owner, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale';

function typeOf(row: unknown[], at: number): string {
    const number = (i: number) => (row[i] == null ? null : Number(row[i]));
    return oracleTypeName({
        type: cell(row, at),
        owner: cell(row, at + 1),
        length: Number(row[at + 2] ?? 0),
        chars: Number(row[at + 3] ?? 0),
        charUsed: cell(row, at + 4),
        precision: number(at + 5),
        scale: number(at + 6),
    });
}

/** The address of a row, for WHERE. ROWIDs are letters, digits, + and /; one of an index-organized table starts with *. */
export function oracleLocatorWhere(value: unknown): string {
    if (typeof value !== 'string' || !/^[*A-Za-z0-9+/=]{1,4000}$/.test(value)) throw new Error('This row has no usable address.');
    return `ROWID = ${quoteString(value)}`;
}

// What the catalog says about tables, for `lookup`.

const COLUMNS = (tables: string) =>
    `SELECT w.n, c.column_id, c.column_name, c.nullable, c.data_default, c.identity_column, c.virtual_column, ${TYPE_COLUMNS}
     FROM ${tables} JOIN all_tab_cols c ON c.owner = w.o AND c.table_name = w.t WHERE c.hidden_column = 'NO' ORDER BY c.column_id`;

const PRIMARY_KEYS = (tables: string) =>
    `SELECT w.n, k.column_name, k.position FROM ${tables} JOIN all_constraints p ON p.owner = w.o AND p.table_name = w.t
     JOIN all_cons_columns k ON k.owner = p.owner AND k.constraint_name = p.constraint_name WHERE p.constraint_type = 'P'`;

const FOREIGN_KEYS = (tables: string) =>
    `SELECT w.n, f.constraint_name, a.position, r.owner, r.table_name, a.column_name, b.column_name, f.delete_rule
     FROM ${tables} JOIN all_constraints f ON f.owner = w.o AND f.table_name = w.t
     JOIN all_constraints r ON r.owner = f.r_owner AND r.constraint_name = f.r_constraint_name
     JOIN all_cons_columns a ON a.owner = f.owner AND a.constraint_name = f.constraint_name
     JOIN all_cons_columns b ON b.owner = r.owner AND b.constraint_name = r.constraint_name AND b.position = a.position
     WHERE f.constraint_type = 'R' ORDER BY f.constraint_name, a.position`;

const INDEXES = (tables: string) =>
    `SELECT w.n, i.index_name, i.uniqueness, k.column_name, c.constraint_type, c.constraint_name
     FROM ${tables} JOIN all_indexes i ON i.table_owner = w.o AND i.table_name = w.t
     JOIN all_ind_columns k ON k.index_owner = i.owner AND k.index_name = i.index_name
     LEFT JOIN all_constraints c ON c.owner = i.table_owner AND c.table_name = i.table_name AND c.index_name = i.index_name AND c.constraint_type IN ('P', 'U')
     WHERE i.index_type <> 'LOB' ORDER BY i.index_name, k.column_position`;

const REFERENCING_KEYS = (tables: string) =>
    `SELECT w.n, f.owner, f.table_name, f.constraint_name, a.column_name, b.column_name
     FROM ${tables} JOIN all_constraints r ON r.owner = w.o AND r.table_name = w.t
     JOIN all_constraints f ON f.r_owner = r.owner AND f.r_constraint_name = r.constraint_name AND f.constraint_type = 'R'
     JOIN all_cons_columns a ON a.owner = f.owner AND a.constraint_name = f.constraint_name
     JOIN all_cons_columns b ON b.owner = r.owner AND b.constraint_name = r.constraint_name AND b.position = a.position
     WHERE r.constraint_type IN ('P', 'U') ORDER BY f.owner, f.table_name, f.constraint_name, a.position`;

export class OracleClient extends SchemaClient {
    readonly dialect = 'oracle' as const;
    defaultSchema = '';

    async init(): Promise<void> {
        const { rows } = await this.query("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM dual");
        this.defaultSchema = cell(rows[0] ?? [], 0);
    }

    /** `owner = 'HR' AND table_name = 'JOBS'` for a table. */
    private where(table: string, alias: string): string {
        const at = this.location(table);
        return `${alias}.owner = ${quoteString(at.schema)} AND ${alias}.table_name = ${quoteString(at.table)}`;
    }

    /**
     * ROWNUM keeps the names in here. Next to the catalog's own columns, Oracle plans
     * anew for every name, two seconds each.
     */
    protected listed(tables: { schema: string; table: string }[]): string {
        const each = tables.map(({ schema, table }, n) => `SELECT ${quoteString(schema)} o, ${quoteString(table)} t, ${n} n FROM dual`);
        return `(SELECT o, t, n FROM (${each.join(' UNION ALL ')}) WHERE ROWNUM > 0) w`;
    }

    /** Schemas worth listing. */
    private users(column: string): string {
        return `(${column} = ${quoteString(this.defaultSchema)} OR ${column} IN (SELECT username FROM all_users WHERE oracle_maintained = 'N'))`;
    }

    protected async readTables() {
        // A materialized view is a table to ALL_TABLES as well.
        const { rows } = await this.query(
            `SELECT t.owner, t.table_name, CASE WHEN m.mview_name IS NULL THEN 'T' ELSE 'V' END
             FROM all_tables t LEFT JOIN all_mviews m ON m.owner = t.owner AND m.mview_name = t.table_name
             WHERE ${this.users('t.owner')} AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO'
               AND (t.iot_type IS NULL OR t.iot_type = 'IOT') AND t.table_name NOT LIKE 'MLOG$\\_%' ESCAPE '\\' AND t.table_name NOT LIKE 'RUPD$\\_%' ESCAPE '\\'
             UNION ALL
             SELECT v.owner, v.view_name, 'V' FROM all_views v WHERE ${this.users('v.owner')}`,
        );
        const own = (schema: string) => (schema === this.defaultSchema ? 0 : 1);
        return rows
            .map((row) => ({ schema: cell(row, 0), table: cell(row, 1), view: cell(row, 2) === 'V' }))
            .sort((a, b) => own(a.schema) - own(b.schema) || a.schema.localeCompare(b.schema) || a.table.localeCompare(b.table));
    }

    async getColumns(table: string): Promise<ColumnInfo[]> {
        const [columns, keys] = await Promise.all([this.lookup(table, COLUMNS), this.lookup(table, PRIMARY_KEYS)]);
        const pk = new Map(keys.map((row) => [cell(row, 0), Number(row[1])]));
        return columns.map((row) => {
            const name = cell(row, 1);
            const type = typeOf(row, 6);
            const identity = isYes(row[4]);
            const written = row[3] == null ? '' : String(row[3]).trim();
            // An XML column is stored apart, which the catalog calls virtual. It can be written.
            const computed = isYes(row[5]) && oracleKind(type) !== 'xml' && oracleKind(type) !== 'other';
            return {
                cid: Number(row[0]),
                name,
                type,
                notnull: cell(row, 2) === 'N' ? 1 : 0,
                defaultValue: identity || written === '' ? null : written,
                pk: pk.get(name) ?? 0,
                generated: identity || computed || /\.nextval$/i.test(written),
                computed,
            };
        });
    }

    async getForeignKeys(table: string): Promise<ForeignKeyInfo[]> {
        const rows = await this.lookup(table, FOREIGN_KEYS);
        const ids = new Map<string, number>();
        return rows.map((row) => {
            const name = cell(row, 0);
            if (!ids.has(name)) ids.set(name, ids.size);
            return {
                id: ids.get(name)!,
                name,
                seq: Number(row[1]) - 1,
                table: this.keyFor(cell(row, 2), cell(row, 3)),
                from: cell(row, 4),
                to: cell(row, 5),
                // Oracle has nothing to do on an update of the parent's key.
                on_update: 'NO ACTION',
                on_delete: cell(row, 6) || 'NO ACTION',
                match: '',
            };
        });
    }

    async getIndexes(table: string): Promise<IndexInfo[]> {
        const rows = await this.lookup(table, INDEXES);
        const byName = new Map<string, IndexInfo>();
        for (const row of rows) {
            const name = cell(row, 0);
            const kind = cell(row, 3);
            const index: IndexInfo = byName.get(name) ?? {
                name,
                unique: cell(row, 1) === 'UNIQUE',
                columns: [],
                origin: kind === 'P' ? 'primary' : kind === 'U' ? 'unique' : 'index',
                ...(kind ? { constraint: cell(row, 4) } : {}),
            };
            index.columns.push(cell(row, 2));
            byName.set(name, index);
        }
        return [...byName.values()];
    }

    async getReferencingKeys(table: string): Promise<ReferencingKey[]> {
        const rows = await this.lookup(table, REFERENCING_KEYS);
        const byKey = new Map<string, ReferencingKey>();
        for (const row of rows) {
            const owner = this.keyFor(cell(row, 0), cell(row, 1));
            const id = `${owner}\u0000${cell(row, 2)}`;
            const entry = byKey.get(id) ?? { table: owner, columns: [], refColumns: [] };
            entry.columns.push(cell(row, 3));
            entry.refColumns.push(cell(row, 4));
            byKey.set(id, entry);
        }
        return [...byKey.values()];
    }

    async getAllColumns(): Promise<Map<string, { name: string; type: string }[]>> {
        const { rows } = await this.query(
            `SELECT c.owner, c.table_name, c.column_name, ${TYPE_COLUMNS}
             FROM all_tab_cols c WHERE ${this.users('c.owner')} AND c.hidden_column = 'NO' AND c.table_name NOT LIKE 'BIN$%'
             ORDER BY c.owner, c.table_name, c.column_id`,
        );
        const columns = new Map<string, { name: string; type: string }[]>();
        for (const row of rows) {
            const key = this.keyFor(cell(row, 0), cell(row, 1));
            const list = columns.get(key) ?? [];
            list.push({ name: cell(row, 2), type: typeOf(row, 3) });
            columns.set(key, list);
        }
        return columns;
    }

    protected async rowLocator(table: string): Promise<string | null> {
        const { rows } = await this.query(`SELECT COUNT(*) FROM all_external_tables t WHERE ${this.where(table, 't')}`).catch(() => ({ rows: [[0]] }));
        return Number(rows[0]?.[0]) === 0 ? 'ROWIDTOCHAR(ROWID)' : null;
    }

    protected locatorWhere(value: unknown): string {
        return oracleLocatorWhere(value);
    }

    protected containsExpr(column: string, pattern: string, info: ColumnInfo): string {
        const text = oracleText(column, info.type);
        return text === null ? '1 = 0' : `UPPER(${text}) LIKE UPPER(${pattern}) ESCAPE '\\'`;
    }

    protected literal(value: unknown, column?: ColumnInfo): string {
        if (!column || value === null || value === undefined) return sqlLiteral(value, 'oracle');
        const kind = oracleKind(column.type);
        if (kind === 'boolean' && (typeof value === 'boolean' || typeof value === 'number')) return value ? 'TRUE' : 'FALSE';
        if (value instanceof Uint8Array && value.length === 0) return kind === 'blob' ? 'EMPTY_BLOB()' : 'NULL';
        if (typeof value !== 'string') return kind === 'clob' ? `TO_CLOB(${sqlLiteral(value, 'oracle')})` : sqlLiteral(value, 'oracle');
        if ((kind === 'number' || kind === 'float') && isPlainNumber(value)) return value.trim();
        if (kind === 'date' || kind === 'timestamp' || kind === 'timestamptz') return value.trim() === '' ? 'NULL' : oracleDateLiteral(value, column.type);
        if ((kind === 'raw' || kind === 'blob') && /^([0-9a-f]{2})+$/i.test(value)) return oracleBytes(value);
        if (kind === 'vector') return `TO_VECTOR(${sqlLiteral(value, 'oracle')})`;
        const text = sqlLiteral(value, 'oracle');
        // Every row of an import must give a column the same type.
        if (kind === 'clob') return text.startsWith('(') ? text : `TO_CLOB(${text})`;
        // The database's own character set may not have the letter; the national one does.
        return kind === 'ntext' && text.startsWith("'") ? `N${text}` : text;
    }

    protected unchangedExpr(info: ColumnInfo, value: unknown): string | null {
        if (!isComparable(value)) return null;
        const column = quoteIdent(info.name, 'column', 'oracle');
        if (value === null) return `${column} IS NULL`;
        const kind = oracleKind(info.type);
        if (kind === 'float' || (typeof value === 'number' && !Number.isInteger(value) && /^FLOAT/i.test(info.type))) return null;
        if (!['text', 'ntext', 'number', 'date', 'timestamp', 'timestamptz', 'boolean'].includes(kind)) return null;
        // Shown in the session's time zone, which the text does not say.
        if (/LOCAL TIME ZONE/i.test(info.type)) return null;
        return `${column} = ${this.literal(value, info)}`;
    }

    protected selectExpr(column: ColumnInfo): string {
        const name = quoteIdent(column.name, 'column', 'oracle');
        const kind = oracleKind(column.type);
        if (kind === 'json' || kind === 'xml' || kind === 'vector') return `${oracleText(name, column.type)} AS ${name}`;
        if (/SDO_GEOMETRY$/i.test(column.type)) return `SDO_UTIL.TO_WKTGEOMETRY(${name}) AS ${name}`;
        if (/^BFILE$/i.test(column.type)) return `NULL AS ${name}`;
        return name;
    }

    /** VALUES takes one row before Oracle 23, so several come from a SELECT each. */
    protected insertMany(table: string, columns: string[], rows: string[][], info: ColumnInfo[]): string {
        if (rows.length === 1) return super.insertMany(table, columns, rows, info);
        const names = columns.map((c) => quoteIdent(c, 'column', 'oracle')).join(', ');
        return `INSERT INTO ${this.qualified(table)} (${names}) ${rows.map((row) => `SELECT ${row.join(', ')} FROM dual`).join(' UNION ALL ')}`;
    }

    protected finished(sql: string): string {
        return withBytesHint(sql);
    }

    /** Oracle has no DEFAULT VALUES. */
    protected insertDefaults(table: string, info: ColumnInfo[]): string {
        const column = info.find((c) => !c.computed);
        if (!column) throw new Error('The table has no column to give a default to.');
        return `INSERT INTO ${this.qualified(table)} (${quoteIdent(column.name, 'column', 'oracle')}) VALUES (DEFAULT)`;
    }

    /** Counting a large table reads all of it. Oracle keeps a count from when it last gathered statistics. */
    protected async countRows(from: string, where: string): Promise<{ total: number; estimated: boolean }> {
        if (!where) {
            const at = this.tables.find((t) => this.qualified(t.name) === from);
            if (at) {
                const { rows } = await this.query(`SELECT t.num_rows FROM all_tables t WHERE ${this.where(at.name, 't')}`).catch(() => ({ rows: [] as unknown[][] }));
                const n = Number(rows[0]?.[0] ?? -1);
                if (n > 1_000_000) return { total: n, estimated: true };
            }
        }
        return super.countRows(from, where);
    }
}
