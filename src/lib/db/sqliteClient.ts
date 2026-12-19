// SQLite's catalog: sqlite_master and the table_info family of pragmas.

import { quoteIdent } from '@/lib/types';
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ReferencingKey, TableInfo } from '@/lib/types';
import { isReadOnlyLocked } from '@/lib/queryGate';
import { DbClient } from './client';
import { SAVE_COPY_STATEMENT, saveCopyStatements } from './dataFiles';
import type { StructureContext } from './structure';
import { sqlLiteral } from './sqlLiteral';

export class SqliteClient extends DbClient {
    readonly dialect = 'sqlite' as const;
    readonly defaultSchema = 'main';
    private rowidCache = new Map<string, boolean>();

    constructor(
        id: string,
        policyId: string,
        public readonly path: string,
    ) {
        super(id, policyId);
    }

    protected async loadTables(): Promise<TableInfo[]> {
        this.rowidCache.clear();
        const result = await this.query(
            "SELECT name, sql, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name COLLATE NOCASE",
        );
        return result.rows.map((row) => ({
            name: String(row[0]),
            table: String(row[0]),
            sql: row[1] == null ? '' : String(row[1]),
            type: row[2] === 'view' ? ('view' as const) : ('table' as const),
        }));
    }

    async getColumns(table: string): Promise<ColumnInfo[]> {
        // table_xinfo also lists generated columns (hidden 2 and 3); hidden 1 is
        // a virtual table's internal column and stays out.
        const result = await this.query(`PRAGMA table_xinfo(${quoteIdent(table, 'table')})`);
        const columns = result.rows
            .filter((row) => Number(row[6] ?? 0) !== 1)
            .map((row) => ({
                cid: Number(row[0]),
                name: String(row[1]),
                type: String(row[2] ?? ''),
                notnull: Number(row[3] ?? 0),
                defaultValue: row[4] == null ? null : String(row[4]),
                pk: Number(row[5] ?? 0),
                generated: Number(row[6] ?? 0) >= 2,
                computed: Number(row[6] ?? 0) >= 2,
            }));
        // A lone INTEGER PRIMARY KEY is the rowid: SQLite fills it in.
        const keys = columns.filter((c) => c.pk > 0);
        if (keys.length === 1 && keys[0].type.toUpperCase() === 'INTEGER') keys[0].generated = true;
        return columns;
    }

    async getForeignKeys(table: string): Promise<ForeignKeyInfo[]> {
        try {
            const result = await this.query(`PRAGMA foreign_key_list(${quoteIdent(table, 'table')})`);
            return result.rows.map((row) => ({
                id: Number(row[0]),
                seq: Number(row[1]),
                table: this.canonicalTable(String(row[2])),
                from: String(row[3]),
                // NULL "to" means the parent's primary key.
                to: row[4] == null ? '' : String(row[4]),
                on_update: String(row[5] ?? ''),
                on_delete: String(row[6] ?? ''),
                match: String(row[7] ?? ''),
            }));
        } catch {
            return [];
        }
    }

    /** SQLite matches table names case-insensitively; use the name as declared. */
    private canonicalTable(name: string): string {
        return this.tables.find((t) => t.name.toLowerCase() === name.toLowerCase())?.name ?? name;
    }

    async getIndexes(table: string): Promise<IndexInfo[]> {
        try {
            const list = await this.query(`PRAGMA index_list(${quoteIdent(table, 'table')})`);
            const indexes: IndexInfo[] = [];
            for (const row of list.rows) {
                const name = String(row[1]);
                const info = await this.query(`PRAGMA index_info(${quoteIdent(name)})`);
                indexes.push({
                    name,
                    unique: Number(row[2]) === 1,
                    columns: info.rows.map((r) => String(r[2] ?? '')),
                    origin: row[3] === 'pk' ? 'primary' : row[3] === 'u' ? 'unique' : 'index',
                });
            }
            return indexes;
        } catch {
            return [];
        }
    }

    async getReferencingKeys(table: string): Promise<ReferencingKey[]> {
        const target = table.toLowerCase();
        const found: ReferencingKey[] = [];
        for (const other of this.tables) {
            if (other.type === 'view') continue;
            const keys = await this.getForeignKeys(other.name);
            const byId = new Map<number, ReferencingKey>();
            for (const fk of keys) {
                if (fk.table.toLowerCase() !== target) continue;
                const entry = byId.get(fk.id) ?? { table: other.name, columns: [], refColumns: [] };
                entry.columns.push(fk.from);
                entry.refColumns.push(fk.to);
                byId.set(fk.id, entry);
            }
            found.push(...byId.values());
        }
        // A NULL target column means the parent's primary key.
        if (found.some((k) => k.refColumns.some((c) => !c))) {
            const pk = (await this.getColumns(table)).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
            for (const key of found) key.refColumns = key.refColumns.map((c, i) => c || pk[i] || c);
        }
        return found;
    }

    async getAllColumns(): Promise<Map<string, { name: string; type: string }[]>> {
        const result = await this.query(
            "SELECT m.name, p.name, p.type FROM sqlite_master m JOIN pragma_table_info(m.name) p " +
                "WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid",
        );
        const columns = new Map<string, { name: string; type: string }[]>();
        for (const row of result.rows) {
            const table = String(row[0]);
            const list = columns.get(table) ?? [];
            list.push({ name: String(row[1]), type: String(row[2] ?? '') });
            columns.set(table, list);
        }
        return columns;
    }

    qualified(table: string): string {
        return quoteIdent(table, 'table');
    }

    /**
     * Write a CSV, Excel or JSON file's read-only copy to a new SQLite
     * database at `target` (dataFiles.ts has the statements and why they are
     * safe). Only for such a copy: on any other database the last statement
     * would leave it read-only.
     */
    async saveCopy(target: string): Promise<void> {
        if (!isReadOnlyLocked(this.policyId)) {
            throw new Error('Only a CSV, Excel or JSON file open as a read-only copy is saved this way.');
        }
        const response = await this.run(saveCopyStatements(target), { continueOnError: true }).finally(() => this.lockCopy());
        // A statement after the VACUUM only restores the copy, which lockCopy checked.
        const failed = response.errors.find((e) => e.statement <= SAVE_COPY_STATEMENT);
        if (failed) throw new Error(`SQLite could not write the new database: ${failed.message}`);
    }

    /**
     * Make sure SQLite refuses writes to the copy again. The save does that
     * as its last statement, but a cancel meant for a query waiting behind
     * it interrupts whatever this connection is running, that one included.
     */
    private async lockCopy(): Promise<void> {
        for (let attempt = 0; attempt < 3; attempt++) {
            const state = await this.query('PRAGMA query_only').catch(() => null);
            if (Number(state?.rows[0]?.[0]) === 1) return;
            await this.run(['PRAGMA query_only = ON']).catch(() => undefined);
        }
        throw new Error('SQLite did not make the copy read-only again. Close it and open the file again.');
    }

    async structureContext(table: string | null): Promise<StructureContext> {
        const context: StructureContext = {
            dialect: 'sqlite',
            quote: (name) => quoteIdent(name),
            named: (bare) => quoteIdent(bare),
            qualified: (key) => quoteIdent(key, 'table'),
        };
        if (table === null) return context;
        const name = sqlLiteral(table, 'sqlite');
        const create = await this.query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${name}`);
        context.createSql = create.rows[0]?.[0] == null ? undefined : String(create.rows[0][0]);
        const dependents = await this.query(
            `SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ${name} COLLATE NOCASE AND sql IS NOT NULL ORDER BY type, name`,
        );
        context.dependents = dependents.rows.map((row) => ({ type: row[0] === 'trigger' ? 'trigger' : 'index', name: String(row[1]), sql: String(row[2]) }));
        return context;
    }

    /** WITHOUT ROWID tables always have a primary key, so they never get here. */
    protected async rowLocator(table: string): Promise<string | null> {
        let has = this.rowidCache.get(table);
        if (has === undefined) {
            try {
                await this.query(`SELECT rowid FROM ${this.qualified(table)} LIMIT 0`);
                has = true;
            } catch {
                has = false;
            }
            this.rowidCache.set(table, has);
        }
        return has ? 'rowid' : null;
    }

    protected locatorWhere(value: unknown): string {
        // Rowids past 2^53 arrive as strings so they stay exact.
        if (typeof value === 'number' && Number.isInteger(value)) return `rowid = ${value}`;
        if (typeof value === 'string' && /^-?\d+$/.test(value)) return `rowid = ${value}`;
        throw new Error('This row has no usable rowid.');
    }

    protected containsExpr(column: string, pattern: string): string {
        return `CAST(${column} AS TEXT) LIKE ${pattern} ESCAPE '\\'`;
    }

    protected selectExpr(column: ColumnInfo): string {
        return quoteIdent(column.name, 'column');
    }
}
