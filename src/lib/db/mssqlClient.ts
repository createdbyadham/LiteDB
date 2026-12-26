// SQL Server's catalog: the sys views, for the database the connection opened.
//
// Names are quoted with brackets, which work whatever QUOTED_IDENTIFIER says.
// A table without a key is addressed by where the row lies on disk, together
// with a checksum of what it holds, since a place is used again once its row
// is gone.

import { quoteIdent } from '@/lib/types';
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ReferencingKey } from '@/lib/types';
import { isComparable } from './client';
import {
    isBytesType, isClrType, isDateType, isIncomparable, isNarrowText, isNumberType, isOldDateType, isWideText, mssqlText, mssqlTypeName, oldDateText,
    withoutOuterBrackets,
} from './mssqlTypes';
import { quoteName } from '../sqlDialect';
import { cell, isYes, SchemaClient } from './schemaClient';
import { isPlainNumber, sqlLiteral } from './sqlLiteral';

const lit = (text: string) => sqlLiteral(text, 'mssql');

/** `0x5001000001000000:635092076`: file, page and slot as bytes, and the row's checksum. */
const ROW_ADDRESS = /^(0x[0-9A-F]{16}):(-?\d{1,10})$/i;

/** WHERE naming the one row an address was read from, while it still holds the same values. */
export function mssqlLocatorWhere(value: unknown): string {
    const match = typeof value === 'string' ? ROW_ADDRESS.exec(value) : null;
    if (!match) throw new Error('This row has no usable address.');
    return `%%physloc%% = ${match[1]} AND BINARY_CHECKSUM(*) = ${match[2]}`;
}

export const MSSQL_ROW_LOCATOR = "CONVERT(varchar(18), %%physloc%%, 1) + ':' + CONVERT(varchar(12), BINARY_CHECKSUM(*))";

/** Type columns of sys.columns c and sys.types t, in the order `typeOf` reads them. */
const TYPE_COLUMNS = 't.name, c.max_length, c.precision, c.scale, t.is_user_defined, SCHEMA_NAME(t.schema_id), t.is_assembly_type';

function typeOf(row: unknown[], at: number): string {
    // A type somebody made is known by its own name, in its schema.
    if (isYes(row[at + 4]) && !isYes(row[at + 6])) return `${cell(row, at + 5)}.${cell(row, at)}`;
    return mssqlTypeName(cell(row, at), Number(row[at + 1]), Number(row[at + 2]), Number(row[at + 3]));
}

// What the catalog says about tables, for `lookup`.

const COLUMNS = (tables: string) =>
    `SELECT w.n, c.column_id, c.name, c.is_nullable, d.definition, c.is_identity, c.is_computed, c.generated_always_type,
            (SELECT ic.key_ordinal FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
             WHERE i.object_id = c.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id),
            ${TYPE_COLUMNS}
     FROM ${tables} JOIN sys.columns c ON c.object_id = w.id JOIN sys.types t ON t.user_type_id = c.user_type_id
     LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id ORDER BY c.column_id`;

const FOREIGN_KEYS = (tables: string) =>
    `SELECT w.n, f.name, k.constraint_column_id, OBJECT_SCHEMA_NAME(f.referenced_object_id), OBJECT_NAME(f.referenced_object_id),
            COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id),
            f.update_referential_action_desc, f.delete_referential_action_desc
     FROM ${tables} JOIN sys.foreign_keys f ON f.parent_object_id = w.id
     JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY f.name, k.constraint_column_id`;

const INDEXES = (tables: string) =>
    `SELECT w.n, i.name, i.is_unique, i.is_primary_key, i.is_unique_constraint, COL_NAME(ic.object_id, ic.column_id)
     FROM ${tables} JOIN sys.indexes i ON i.object_id = w.id
     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     WHERE i.type > 0 AND i.is_hypothetical = 0 AND (ic.is_included_column = 0 OR i.type IN (5, 6))
     ORDER BY i.name, ic.key_ordinal, ic.index_column_id`;

const REFERENCING_KEYS = (tables: string) =>
    `SELECT w.n, f.name, OBJECT_SCHEMA_NAME(f.parent_object_id), OBJECT_NAME(f.parent_object_id),
            COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id)
     FROM ${tables} JOIN sys.foreign_keys f ON f.referenced_object_id = w.id
     JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY 3, 4, 2, k.constraint_column_id`;

export class MsSqlClient extends SchemaClient {
    readonly dialect = 'mssql' as const;
    defaultSchema = 'dbo';
    /** The database the connection opened. */
    database = '';
    /** 16 for SQL Server 2022; 12 for Azure SQL, which has what the newest has. */
    majorVersion = 0;

    async init(): Promise<void> {
        const { rows } = await this.query("SELECT DB_NAME(), SCHEMA_NAME(), CAST(SERVERPROPERTY('ProductMajorVersion') AS int)");
        this.database = cell(rows[0] ?? [], 0);
        this.defaultSchema = cell(rows[0] ?? [], 1) || 'dbo';
        this.majorVersion = Number(rows[0]?.[2] ?? 0);
    }

    /** `OBJECT_ID(N'[dbo].[orders]')`, the catalog's handle on a table. */
    private objectId(table: string): string {
        return `OBJECT_ID(${lit(this.qualified(table))})`;
    }

    protected listed(tables: { schema: string; table: string }[]): string {
        const each = tables.map((t, n) => `(OBJECT_ID(${lit(`${quoteName(t.schema, 'mssql')}.${quoteName(t.table, 'mssql')}`)}), ${n})`);
        return `(VALUES ${each.join(', ')}) w (id, n)`;
    }

    protected async readTables() {
        const { rows } = await this.query(
            `SELECT s.name, o.name, o.type FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
             WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
             ORDER BY CASE WHEN s.name = ${lit(this.defaultSchema)} THEN 0 ELSE 1 END, s.name, o.name`,
        );
        return rows.map((row) => ({ schema: cell(row, 0), table: cell(row, 1), view: cell(row, 2).trim() === 'V' }));
    }

    async getColumns(table: string): Promise<ColumnInfo[]> {
        const rows = await this.lookup(table, COLUMNS);
        return rows.map((row) => {
            const type = typeOf(row, 8);
            // The server writes these, and refuses anybody else's value.
            const computed = isYes(row[5]) || Number(row[6]) > 0 || type === 'rowversion';
            return {
                cid: Number(row[0]),
                name: cell(row, 1),
                type,
                notnull: isYes(row[2]) ? 0 : 1,
                defaultValue: row[3] == null ? null : withoutOuterBrackets(String(row[3])),
                pk: Number(row[7] ?? 0),
                generated: isYes(row[4]) || computed,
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
                on_update: cell(row, 6).replace(/_/g, ' '),
                on_delete: cell(row, 7).replace(/_/g, ' '),
                match: '',
            };
        });
    }

    async getIndexes(table: string): Promise<IndexInfo[]> {
        const rows = await this.lookup(table, INDEXES);
        const byName = new Map<string, IndexInfo>();
        for (const row of rows) {
            const name = cell(row, 0);
            const constraint = isYes(row[2]) || isYes(row[3]);
            const index: IndexInfo = byName.get(name) ?? {
                name,
                unique: isYes(row[1]),
                columns: [],
                origin: isYes(row[2]) ? 'primary' : isYes(row[3]) ? 'unique' : 'index',
                ...(constraint ? { constraint: name } : {}),
            };
            index.columns.push(cell(row, 4));
            byName.set(name, index);
        }
        return [...byName.values()];
    }

    async getReferencingKeys(table: string): Promise<ReferencingKey[]> {
        const rows = await this.lookup(table, REFERENCING_KEYS);
        const byKey = new Map<string, ReferencingKey>();
        for (const row of rows) {
            const owner = this.keyFor(cell(row, 1), cell(row, 2));
            const id = `${owner}\u0000${cell(row, 0)}`;
            const entry = byKey.get(id) ?? { table: owner, columns: [], refColumns: [] };
            entry.columns.push(cell(row, 3));
            entry.refColumns.push(cell(row, 4));
            byKey.set(id, entry);
        }
        return [...byKey.values()];
    }

    async getAllColumns(): Promise<Map<string, { name: string; type: string }[]>> {
        const { rows } = await this.query(
            `SELECT s.name, o.name, c.name, ${TYPE_COLUMNS}
             FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
             JOIN sys.types t ON t.user_type_id = c.user_type_id
             WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY s.name, o.name, c.column_id`,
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

    protected async columnExtras(table: string) {
        const { rows } = await this.query(
            `SELECT c.name, d.name, c.collation_name FROM sys.columns c LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id
             WHERE c.object_id = ${this.objectId(table)}`,
        );
        const named = (at: number) => Object.fromEntries(rows.filter((row) => row[at] != null).map((row) => [cell(row, 0), cell(row, at)]));
        return { defaults: named(1), collations: named(2) };
    }

    /** Tables kept in memory or by column have no place on disk to name a row by. */
    protected async rowLocator(table: string): Promise<string | null> {
        const { rows } = await this.query(
            `SELECT COUNT(*) FROM sys.tables t WHERE t.object_id = ${this.objectId(table)} AND t.is_memory_optimized = 0 AND t.is_external = 0
             AND NOT EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = t.object_id AND i.type = 5)`,
        );
        return Number(rows[0]?.[0]) === 1 ? MSSQL_ROW_LOCATOR : null;
    }

    protected locatorWhere(value: unknown): string {
        return mssqlLocatorWhere(value);
    }

    protected containsExpr(column: string, pattern: string, info: ColumnInfo): string {
        const text = mssqlText(column, info.type);
        if (text === null) return '1 = 0';
        // [ starts a set of characters in a T-SQL pattern. The collation finds `Ada` by `ada` in a database that would not.
        return `${text} COLLATE Latin1_General_100_CI_AS LIKE ${pattern.replace(/\[/g, '\\[')} ESCAPE '\\'`;
    }

    protected literal(value: unknown, column?: ColumnInfo): string {
        if (typeof value !== 'string' || !column) return sqlLiteral(value, 'mssql');
        if (isNumberType(column.type) && isPlainNumber(value)) return value.trim();
        if (isOldDateType(column.type)) return lit(oldDateText(value));
        // N'...' against a varchar column makes SQL Server convert the column, and read all of it instead of its index.
        // eslint-disable-next-line no-control-regex -- ASCII, all of it.
        if (isNarrowText(column.type) && /^[\x01-\x7f]*$/.test(value) && !/\\[\r\n]/.test(value)) return `'${value.replace(/'/g, "''")}'`;
        if (isBytesType(column.type) && /^0x([0-9a-f]{2})*$/i.test(value)) return value;
        return lit(value);
    }

    protected unchangedExpr(info: ColumnInfo, value: unknown): string | null {
        if (!isComparable(value) || isIncomparable(info.type) || isBytesType(info.type)) return null;
        const column = quoteIdent(info.name, 'column', 'mssql');
        if (value === null) return `${column} IS NULL`;
        // A float read back as 0.1 is not equal to the decimal 0.1.
        if (typeof value === 'number' && !Number.isInteger(value) && /^(float|real)/i.test(info.type)) return null;
        if (typeof value !== 'string') return `${column} = ${sqlLiteral(value, 'mssql')}`;
        // `=` calls 'abc' and 'ABC' the same in most databases, and would save over somebody's change of case.
        if (isWideText(info.type) || isNarrowText(info.type)) return `${column} COLLATE Latin1_General_100_BIN2 = ${lit(value)}`;
        if (isDateType(info.type)) return `${column} = CAST(${this.literal(value, info)} AS ${info.type})`;
        const text = mssqlText(column, info.type);
        return text ? `${text} = ${lit(value)}` : null;
    }

    protected selectExpr(column: ColumnInfo): string {
        const name = quoteIdent(column.name, 'column', 'mssql');
        if (isClrType(column.type)) return `${name}.ToString() AS ${name}`;
        // Every value may be of another type; as text it can be shown.
        if (column.type === 'sql_variant') return `CONVERT(nvarchar(4000), ${name}, 121) AS ${name}`;
        return name;
    }

    protected insertMany(table: string, columns: string[], rows: string[][], info: ColumnInfo[]): string {
        const statements = this.withOwnNumbers(table, columns, info, [super.insertMany(table, columns, rows, info)]);
        return statements.map((sql) => sql.replace(/;$/, '')).join('; ');
    }

    /** A value for a column that counts by itself is refused unless asked for, table by table. */
    protected withOwnNumbers(table: string, columns: string[], info: ColumnInfo[], statements: string[]): string[] {
        if (!info.some((c) => c.generated && !c.computed && columns.includes(c.name))) return statements;
        const name = this.qualified(table);
        return [`SET IDENTITY_INSERT ${name} ON;`, ...statements, `SET IDENTITY_INSERT ${name} OFF;`];
    }

    /** Counting a large table reads all of it, and its partitions already know. */
    protected async countRows(from: string, where: string): Promise<{ total: number; estimated: boolean }> {
        if (!where) {
            const { rows } = await this.query(`SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = OBJECT_ID(${lit(from)}) AND p.index_id IN (0, 1)`).catch(() => ({ rows: [] as unknown[][] }));
            const n = Number(rows[0]?.[0] ?? -1);
            if (n > 1_000_000) return { total: n, estimated: true };
        }
        const { rows } = await this.query(`SELECT COUNT_BIG(*) FROM ${from}${where}`);
        return { total: Number(rows[0]?.[0] ?? 0), estimated: false };
    }
}
