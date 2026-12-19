// MySQL's and MariaDB's catalog: information_schema.
//
// Like Postgres, every schema (MySQL's word for a database) the user can see
// is listed. Tables in the database the connection opened keep their bare
// name; elsewhere they are `schema.table`. Names are quoted with backticks,
// since double quotes are strings in MySQL unless ANSI_QUOTES is on.

import { quoteIdent } from '@/lib/types';
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ReferencingKey, TableInfo } from '@/lib/types';
import { DbClient, isComparable } from './client';
import { sqlLiteral } from './sqlLiteral';
import type { StructureContext } from './structure';

const SYSTEM_SCHEMAS = ['mysql', 'information_schema', 'performance_schema', 'sys'];

function text(row: unknown[], i: number): string {
    const value = row[i];
    return value == null ? '' : String(value);
}

export class MySqlClient extends DbClient {
    readonly dialect = 'mysql' as const;
    /** The database the connection opened, or null when none was named. */
    defaultSchema: string | null = null;
    /** MariaDB rather than MySQL: the server's own version string says. */
    mariadb = false;

    private lit(value: string): string {
        return sqlLiteral(value, 'mysql');
    }

    async init(): Promise<void> {
        const result = await this.query('SELECT DATABASE(), VERSION()');
        const db = result.rows[0]?.[0];
        this.defaultSchema = db == null || db === '' ? null : String(db);
        this.mariadb = text(result.rows[0] ?? [], 1).toLowerCase().includes('mariadb');
    }

    /** `schema.table` or a bare name, back to its schema and table. */
    location(name: string): { schema: string; table: string } {
        const info = this.tables.find((t) => t.name === name);
        if (info?.schema) return { schema: info.schema, table: info.table ?? name };
        const dot = name.indexOf('.');
        if (dot > 0 && !this.defaultSchema) return { schema: name.slice(0, dot), table: name.slice(dot + 1) };
        return { schema: this.defaultSchema ?? '', table: name };
    }

    private where(name: string, schemaColumn = 'TABLE_SCHEMA', tableColumn = 'TABLE_NAME'): string {
        const { schema, table } = this.location(name);
        const schemaTest = schema ? `${schemaColumn} = ${this.lit(schema)}` : `${schemaColumn} = DATABASE()`;
        return `${schemaTest} AND ${tableColumn} = ${this.lit(table)}`;
    }

    protected async loadTables(): Promise<TableInfo[]> {
        const result = await this.query(
            `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
             WHERE TABLE_SCHEMA NOT IN (${SYSTEM_SCHEMAS.map((s) => this.lit(s)).join(', ')})
             ORDER BY TABLE_SCHEMA = DATABASE() DESC, TABLE_SCHEMA, TABLE_NAME`,
        );
        return result.rows.map((row) => {
            const schema = text(row, 0);
            const table = text(row, 1);
            const name = schema === this.defaultSchema ? table : `${schema}.${table}`;
            return {
                name,
                table,
                schema,
                sql: '',
                type: text(row, 2) === 'VIEW' ? ('view' as const) : ('table' as const),
            };
        });
    }

    /** The schemas tables were found in, for the sidebar's picker. */
    schemas(): string[] {
        return [...new Set(this.tables.map((t) => t.schema).filter((s): s is string => !!s))];
    }

    async getColumns(table: string): Promise<ColumnInfo[]> {
        const result = await this.query(
            `SELECT c.ORDINAL_POSITION, c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.EXTRA,
                    (SELECT s.SEQ_IN_INDEX FROM information_schema.STATISTICS s
                     WHERE s.TABLE_SCHEMA = c.TABLE_SCHEMA AND s.TABLE_NAME = c.TABLE_NAME
                       AND s.INDEX_NAME = 'PRIMARY' AND s.COLUMN_NAME = c.COLUMN_NAME) AS pk
             FROM information_schema.COLUMNS c
             WHERE ${this.where(table, 'c.TABLE_SCHEMA', 'c.TABLE_NAME')}
             ORDER BY c.ORDINAL_POSITION`,
        );
        return result.rows.map((row) => {
            const extra = text(row, 5).toLowerCase();
            return {
                cid: Number(row[0]),
                name: text(row, 1),
                type: text(row, 2),
                notnull: text(row, 3) === 'NO' ? 1 : 0,
                defaultValue: row[4] == null ? null : String(row[4]),
                pk: row[6] == null ? 0 : Number(row[6]),
                generated: extra.includes('auto_increment') || extra.includes('generated') && !extra.includes('default_generated'),
                computed: /\b(virtual|stored) generated\b/.test(extra),
            };
        });
    }

    async getForeignKeys(table: string): Promise<ForeignKeyInfo[]> {
        try {
            const result = await this.query(
                `SELECT k.CONSTRAINT_NAME, k.ORDINAL_POSITION, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME,
                        k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
                 FROM information_schema.KEY_COLUMN_USAGE k
                 JOIN information_schema.REFERENTIAL_CONSTRAINTS r
                   ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
                 WHERE ${this.where(table, 'k.TABLE_SCHEMA', 'k.TABLE_NAME')} AND k.REFERENCED_TABLE_NAME IS NOT NULL
                 ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
            );
            const ids = new Map<string, number>();
            return result.rows.map((row) => {
                const constraint = text(row, 0);
                if (!ids.has(constraint)) ids.set(constraint, ids.size);
                const schema = text(row, 2);
                const target = text(row, 3);
                return {
                    id: ids.get(constraint)!,
                    name: constraint,
                    seq: Number(row[1]) - 1,
                    table: schema === this.defaultSchema ? target : `${schema}.${target}`,
                    from: text(row, 4),
                    to: text(row, 5),
                    on_update: text(row, 6),
                    on_delete: text(row, 7),
                    match: '',
                };
            });
        } catch {
            return [];
        }
    }

    async getIndexes(table: string): Promise<IndexInfo[]> {
        try {
            const result = await this.query(
                `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS
                 WHERE ${this.where(table)} ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
            );
            const byName = new Map<string, IndexInfo>();
            for (const row of result.rows) {
                const name = text(row, 0);
                const index: IndexInfo = byName.get(name) ?? { name, unique: Number(row[1]) === 0, columns: [], origin: name === 'PRIMARY' ? 'primary' : 'index' };
                index.columns.push(text(row, 2));
                byName.set(name, index);
            }
            return [...byName.values()];
        } catch {
            return [];
        }
    }

    async getReferencingKeys(table: string): Promise<ReferencingKey[]> {
        const { schema, table: name } = this.location(table);
        const schemaTest = schema ? `k.REFERENCED_TABLE_SCHEMA = ${this.lit(schema)}` : 'k.REFERENCED_TABLE_SCHEMA = DATABASE()';
        const result = await this.query(
            `SELECT k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME
             FROM information_schema.KEY_COLUMN_USAGE k
             WHERE ${schemaTest} AND k.REFERENCED_TABLE_NAME = ${this.lit(name)}
             ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        );
        const byKey = new Map<string, ReferencingKey>();
        for (const row of result.rows) {
            const owner = text(row, 0) === this.defaultSchema ? text(row, 1) : `${text(row, 0)}.${text(row, 1)}`;
            const id = `${owner}\u0000${text(row, 2)}`;
            const entry = byKey.get(id) ?? { table: owner, columns: [], refColumns: [] };
            entry.columns.push(text(row, 3));
            entry.refColumns.push(text(row, 4));
            byKey.set(id, entry);
        }
        return [...byKey.values()];
    }

    async getAllColumns(): Promise<Map<string, { name: string; type: string }[]>> {
        const result = await this.query(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA NOT IN (${SYSTEM_SCHEMAS.map((s) => this.lit(s)).join(', ')})
             ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        );
        const columns = new Map<string, { name: string; type: string }[]>();
        for (const row of result.rows) {
            const key = text(row, 0) === this.defaultSchema ? text(row, 1) : `${text(row, 0)}.${text(row, 1)}`;
            const list = columns.get(key) ?? [];
            list.push({ name: text(row, 2), type: text(row, 3) });
            columns.set(key, list);
        }
        return columns;
    }

    async structureContext(table: string | null, schema?: string): Promise<StructureContext> {
        const home = table === null ? (schema ?? this.defaultSchema ?? '') : this.location(table).schema;
        const quote = (name: string) => quoteIdent(name, 'identifier', 'mysql');
        const context: StructureContext = {
            dialect: 'mysql',
            quote,
            named: (bare) => (home && home !== this.defaultSchema ? `${quote(home)}.${quote(bare)}` : quote(bare)),
            qualified: (key) => this.qualified(key),
        };
        if (table !== null) {
            const shown = await this.query(`SHOW CREATE TABLE ${this.qualified(table)}`);
            const sql = shown.rows[0]?.[1];
            context.createSql = sql == null ? undefined : String(sql);
        }
        return context;
    }

    protected bareName(table: string): string {
        return this.location(table).table;
    }

    qualified(table: string): string {
        const { schema, table: name } = this.location(table);
        const bare = quoteIdent(name, 'table', 'mysql');
        return schema && schema !== this.defaultSchema ? `${quoteIdent(schema, 'identifier', 'mysql')}.${bare}` : bare;
    }

    /** MySQL has no stable row address; a table without a key is edited in the SQL editor. */
    protected async rowLocator(): Promise<string | null> {
        return null;
    }

    protected locatorWhere(): string {
        throw new Error('This table has no primary key, so a single row cannot be addressed. Use the SQL editor.');
    }

    protected containsExpr(column: string, pattern: string): string {
        return `CAST(${column} AS CHAR) LIKE ${pattern} ESCAPE '\\\\'`;
    }

    protected unchangedExpr(info: ColumnInfo, value: unknown): string | null {
        if (!isComparable(value)) return null;
        const column = quoteIdent(info.name, 'column', 'mysql');
        // A FLOAT read back as 0.1 is not equal to 0.1 in MySQL: leave fractions out.
        if (typeof value === 'number' && !Number.isInteger(value)) return null;
        // Byte by byte: the connection's own collation calls 'abc' and 'ABC' the same,
        // and would save over someone else's change of case.
        const left = typeof value === 'string' ? `CAST(${column} AS CHAR) COLLATE utf8mb4_bin` : column;
        return `${left} <=> ${sqlLiteral(value, 'mysql')}`;
    }

    protected selectExpr(column: ColumnInfo): string {
        return quoteIdent(column.name, 'column', 'mysql');
    }
}
