// One open database, whichever engine it is.
//
// The grid, the editor, the schema view and the importers talk to a DbClient
// and never to an engine directly. The engine-specific parts, catalog
// queries, quoting, how a row without a key is addressed, are the abstract
// methods; everything built on them (paging, filters, edits, import, export)
// is written once here, so every engine behaves the same.

import { quoteIdent, primaryKeyColumns, escapeLike, ROW_LOCATOR } from '@/lib/types';
import type {
    ColumnFilter,
    ColumnInfo,
    ForeignKeyInfo,
    IndexInfo,
    ReferencingKey,
    RowData,
    TableInfo,
    TablePage,
    TableQuery,
} from '@/lib/types';
import type { SqlDialect } from '@/lib/schemaTypes';
import { pageClause } from '@/lib/sqlDialect';
import { classifyStatement } from '@/lib/sqlClassifier';
import { assertWritable } from '@/lib/queryGate';
import { UNDO_MAX_ROWS } from '@/lib/undoWrite';
import { dbClose, dbRun, QueryError, type RunOptions, type RunResponse, type StatementResult } from './native';
import { formatRows, sqlLiteral } from './sqlLiteral';
import { isolationFor, isSerializationFailure, ISOLATED_TRIES } from '../../../mcp/src/undoCapture';
import { withReturning, type PreparedWrite, type UndoCollector } from './undoCapture';
import { columnDefinition, definitionDefault, type ForeignKeyShape, type StructureContext, type TableShape } from './structure';

const EMPTY_RESULT: StatementResult = {
    statement: 0,
    columns: [],
    columnTypes: [],
    rows: [],
    returnsRows: false,
    rowsAffected: 0,
    truncated: false,
    elapsedMs: 0,
};

/** Rows per INSERT when importing. SQLite caps a VALUES list at 500 terms. */
const IMPORT_CHUNK_ROWS = 200;

/**
 * What the grid says when a write would change more rows than the user
 * picked. The engine's own text is "Rolled back, nothing changed: this would
 * change N rows, more than the M allowed."
 */
export function refusedEditMessage(engineMessage: string): string {
    const count = /would change (\d+) rows/.exec(engineMessage)?.[1];
    return count
        ? `This edit would change ${count} rows, so nothing was changed.`
        : 'This edit would change more rows than intended, so nothing was changed.';
}

export function rowsToObjects(result: StatementResult): RowData[] {
    return result.rows.map((row) => {
        const obj: RowData = {};
        result.columns.forEach((column, i) => {
            obj[column] = row[i];
        });
        return obj;
    });
}

/** A value read from the database that compares exactly when written back as a literal. */
export function isComparable(value: unknown): value is string | number | bigint | boolean | null {
    return value === null || ['string', 'number', 'bigint', 'boolean'].includes(typeof value);
}

export abstract class DbClient {
    abstract readonly dialect: SqlDialect;
    /** Where a bare table name is looked for; null when the connection has none. */
    abstract defaultSchema: string | null;
    /** Every table and view, refreshed by `refreshTables`. */
    tables: TableInfo[] = [];

    /**
     * @param id Runtime id of the connection in Rust.
     * @param policyId Key the safety policy is stored under for this database.
     */
    constructor(
        public readonly id: string,
        public readonly policyId: string,
    ) {}

    // --- engine-specific ----------------------------------------------------

    protected abstract loadTables(): Promise<TableInfo[]>;
    abstract getColumns(table: string): Promise<ColumnInfo[]>;
    /** The columns of several tables, in their order. One after the other, unless the engine reads them together. */
    async columnsOf(tables: string[]): Promise<ColumnInfo[][]> {
        const columns: ColumnInfo[][] = [];
        for (const table of tables) columns.push(await this.getColumns(table));
        return columns;
    }
    abstract getForeignKeys(table: string): Promise<ForeignKeyInfo[]>;
    abstract getIndexes(table: string): Promise<IndexInfo[]>;
    abstract getReferencingKeys(table: string): Promise<ReferencingKey[]>;
    /** Every column of every table in one catalog query, for autocomplete. */
    abstract getAllColumns(): Promise<Map<string, { name: string; type: string }[]>>;
    /** The table as SQL: quoted, and schema-qualified where that applies. */
    abstract qualified(table: string): string;
    /** Expression selecting a row's physical address, or null if it has none. */
    protected abstract rowLocator(table: string): Promise<string | null>;
    /** WHERE condition naming one row by the address `rowLocator` returned. */
    protected abstract locatorWhere(value: unknown): string;
    /** A column read as text and matched case-insensitively against a LIKE pattern. */
    protected abstract containsExpr(column: string, pattern: string, info: ColumnInfo): string;
    /** How a column is selected for display (pgvector needs a cast). */
    protected abstract selectExpr(column: ColumnInfo): string;
    /**
     * A condition that holds while a column still has the value the grid read,
     * or null when that value cannot be compared reliably (a blob, an object).
     * It may let a change through, never refuse an edit nobody else made.
     */
    /**
     * A value as SQL for this column. Where a plain literal would be read by
     * the login's language or lose letters, the column's type says how to write it.
     */
    protected literal(value: unknown, _column?: ColumnInfo): string {
        return sqlLiteral(value, this.dialect);
    }
    /** Whether `literal` needs the column to be right, so an insert reads the columns first. */
    protected readonly typedLiterals: boolean = false;
    /** One INSERT of several rows. `rows` are literals already. */
    protected insertMany(table: string, columns: string[], rows: string[][], _info: ColumnInfo[]): string {
        const names = columns.map((c) => quoteIdent(c, 'column', this.dialect)).join(', ');
        return `INSERT INTO ${this.qualified(table)} (${names}) VALUES ${rows.map((row) => `(${row.join(', ')})`).join(', ')}`;
    }
    /** A write as it is sent, once its values are in it. */
    protected finished(sql: string): string {
        return sql;
    }
    /** An INSERT of a row that is all defaults. */
    protected insertDefaults(table: string, _info: ColumnInfo[]): string {
        return `INSERT INTO ${this.qualified(table)} DEFAULT VALUES`;
    }
    protected unchangedExpr(column: ColumnInfo, value: unknown): string | null {
        // SQLite: `IS` is equality that treats two NULLs as equal.
        if (!isComparable(value)) return null;
        return `${quoteIdent(column.name, 'column', this.dialect)} IS ${sqlLiteral(value, this.dialect)}`;
    }
    /**
     * What the structure editor needs to write SQL for a table: how names are
     * quoted, and the table's own definition where the engine keeps one.
     * `table` null is a new table, in `schema` or the default one.
     */
    abstract structureContext(table: string | null, schema?: string): Promise<StructureContext>;
    /** The table's name without its schema. */
    protected bareName(table: string): string {
        return this.tableInfo(table)?.table ?? table;
    }
    /** A row count that may be estimated when the table is large. */
    protected async countRows(from: string, where: string): Promise<{ total: number; estimated: boolean }> {
        const result = await this.query(`SELECT COUNT(*) FROM ${from}${where}`);
        return { total: Number(result.rows[0]?.[0] ?? 0), estimated: false };
    }

    // --- running SQL ----------------------------------------------------------

    run(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
        return dbRun(this.id, statements, options);
    }

    /** One read for the app's own use. Throws on error; returns the last result set. */
    async query(sql: string, options: RunOptions = {}): Promise<StatementResult> {
        const response = await this.run([sql], options);
        if (response.errors.length > 0) throw new QueryError(response.errors[0]);
        return response.results[response.results.length - 1] ?? EMPTY_RESULT;
    }

    async queryObjects(sql: string): Promise<RowData[]> {
        return rowsToObjects(await this.query(sql));
    }

    /**
     * Statements a person or a model wrote. A second line of defence behind
     * the gate: on a read-only connection anything but a read is refused here
     * too, whichever screen sent it.
     */
    execute(statements: string[], options: RunOptions = {}): Promise<RunResponse> {
        for (const sql of statements) {
            const classification = classifyStatement(sql, this.dialect);
            if (classification.kind !== 'read') {
                assertWritable(`the ${classification.verb || 'statement'}`, this.policyId);
            }
        }
        return this.run(statements, options);
    }

    async close(): Promise<void> {
        await dbClose(this.id);
    }

    // --- tables -----------------------------------------------------------------

    async refreshTables(): Promise<TableInfo[]> {
        this.tables = await this.loadTables();
        return this.tables;
    }

    tableInfo(table: string): TableInfo | undefined {
        return this.tables.find((t) => t.name === table);
    }

    isView(table: string): boolean {
        return this.tableInfo(table)?.type === 'view';
    }

    async getFullSchema(tables: TableInfo[] = this.tables): Promise<{
        tables: Array<{ name: string; columns: ColumnInfo[]; foreignKeys: ForeignKeyInfo[]; indexes: IndexInfo[] }>;
    }> {
        return {
            tables: await Promise.all(
                tables.map(async (t) => ({
                    name: t.name,
                    columns: await this.getColumns(t.name),
                    foreignKeys: await this.getForeignKeys(t.name),
                    indexes: await this.getIndexes(t.name),
                })),
            ),
        };
    }

    // --- the grid ---------------------------------------------------------------

    private filterExpr(filter: ColumnFilter, columns: ColumnInfo[]): string | null {
        const info = columns.find((c) => c.name === filter.column);
        if (!info) return null;
        const col = quoteIdent(filter.column, 'column', this.dialect);
        switch (filter.op) {
            case 'is null':
                return `${col} IS NULL`;
            case 'is not null':
                return `${col} IS NOT NULL`;
            case 'contains':
                return this.containsExpr(col, sqlLiteral(`%${escapeLike(String(filter.value ?? ''))}%`, this.dialect), info);
            default: {
                if (filter.value === null) return filter.op === '!=' ? `${col} IS NOT NULL` : `${col} IS NULL`;
                return `${col} ${filter.op} ${this.literal(filter.value, info)}`;
            }
        }
    }

    /**
     * One page of a table with search, filters and sort applied in SQL, plus
     * the matching row count, so every row is reachable, not just the first
     * thousand.
     */
    async queryTable(table: string, q: TableQuery): Promise<TablePage> {
        const columns = await this.getColumns(table);
        if (columns.length === 0) return { columns: [], rows: [], total: 0 };
        const names = columns.map((c) => c.name);
        const from = this.qualified(table);
        const readOnly = this.isView(table);
        const locator = !readOnly && primaryKeyColumns(columns).length === 0 ? await this.rowLocator(table) : null;

        const conditions: string[] = [];
        const search = q.search?.trim();
        if (search) {
            const pattern = sqlLiteral(`%${escapeLike(search)}%`, this.dialect);
            conditions.push(`(${columns.map((c) => this.containsExpr(quoteIdent(c.name, 'column', this.dialect), pattern, c)).join(' OR ')})`);
        }
        for (const filter of q.filters ?? []) {
            const expr = this.filterExpr(filter, columns);
            if (expr) conditions.push(expr);
        }
        const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';

        let order = '';
        if (q.sortColumn && names.includes(q.sortColumn)) {
            const col = quoteIdent(q.sortColumn, 'column', this.dialect);
            // The same order everywhere: the other engines put NULL below every value.
            if (this.dialect === 'postgres' || this.dialect === 'oracle') {
                order = q.sortDirection === 'desc' ? ` ORDER BY ${col} DESC NULLS LAST` : ` ORDER BY ${col} ASC NULLS FIRST`;
            } else {
                order = ` ORDER BY ${col} ${q.sortDirection === 'desc' ? 'DESC' : 'ASC'}`;
            }
        }

        const limit = Math.max(1, Math.trunc(q.limit));
        const offset = Math.max(0, Math.trunc(q.offset));
        const select = columns.map((c) => this.selectExpr(c)).join(', ') + (locator ? `, ${locator} AS ${quoteIdent(ROW_LOCATOR, 'identifier', this.dialect)}` : '');

        const [count, page] = await Promise.all([
            this.countRows(from, where),
            this.query(`SELECT ${select} FROM ${from}${where}${order}${pageClause(limit, offset, this.dialect, order !== '')}`),
        ]);

        return {
            columns: names,
            rows: rowsToObjects(page),
            total: count.total,
            totalEstimated: count.estimated,
            readOnly,
            rowLocator: locator ? ROW_LOCATOR : undefined,
        };
    }

    // --- writes -------------------------------------------------------------------

    private assertTableWritable(table: string, operation: string): void {
        assertWritable(operation, this.policyId);
        if (this.isView(table)) throw new Error(`${table} is a view, so it is read-only.`);
    }

    /**
     * WHERE clause naming exactly one row by its whole primary key, or by its
     * physical address when the table has none. Using only the first key
     * column once rewrote every row that shared it.
     */
    keyWhere(keyColumns: ColumnInfo[], row: RowData): string {
        if (keyColumns.length === 0) {
            const locator = row[ROW_LOCATOR];
            if (locator === undefined || locator === null) {
                throw new Error('This table has no primary key, so a single row cannot be addressed. Use the SQL editor.');
            }
            return this.locatorWhere(locator);
        }
        return keyColumns
            .map((col) => {
                const value = row[col.name];
                if (value === undefined) throw new Error(`The row is missing its key column ${col.name}.`);
                const quoted = quoteIdent(col.name, 'column', this.dialect);
                return value === null ? `${quoted} IS NULL` : `${quoted} = ${this.literal(value, col)}`;
            })
            .join(' AND ');
    }

    /**
     * Insert one row. Columns left out (undefined) take their default. Returns
     * the SQL that ran. With `undo`, the new row is saved so Undo can take it out.
     */
    async insertRow(table: string, values: RowData, undo?: UndoCollector): Promise<string> {
        this.assertTableWritable(table, `the insert into ${table}`);
        const entries = Object.entries(values).filter(([column, value]) => column !== ROW_LOCATOR && value !== undefined);
        const info = this.typedLiterals ? await this.getColumns(table) : [];
        const sql = entries.length === 0
            ? this.insertDefaults(table, info)
            : this.finished(this.insertMany(table, entries.map(([c]) => c), [entries.map(([c, v]) => this.literal(v, info.find((i) => i.name === c)))], info));
        const prepared = await undo?.prepare(sql, { returning: true, around: true });
        const response = await this.runPictured([prepared?.sql ?? sql], prepared);
        if (response.errors.length > 0) throw new QueryError(response.errors[0]);
        if (!prepared?.around) await prepared?.saved(response.results[response.results.length - 1] ?? EMPTY_RESULT);
        return sql;
    }

    /**
     * Write only the columns the edit changed. The grid refreshes under an
     * open edit when an agent writes, and writing back every column would
     * quietly revert the agent's other changes. Returns the SQL that ran.
     */
    async updateRow(table: string, oldRow: RowData, newRow: RowData, undo?: UndoCollector): Promise<string | null> {
        this.assertTableWritable(table, `the edit to ${table}`);
        const keyColumns = primaryKeyColumns(await this.getColumns(table));
        const changed = Object.entries(newRow).filter(
            ([column, value]) => column !== ROW_LOCATOR && value !== oldRow[column],
        );
        if (changed.length === 0) return null;
        const columns = await this.getColumns(table);
        const set = changed.map(([column, value]) => `${quoteIdent(column, 'column', this.dialect)} = ${this.literal(value, columns.find((c) => c.name === column))}`).join(', ');
        const where = this.keyWhere(keyColumns, oldRow);
        // Each edited cell must still hold what it held when the grid read it,
        // so saving never overwrites a value someone else wrote meanwhile.
        const unchanged = changed
            .map(([name]) => {
                const column = columns.find((c) => c.name === name);
                return column ? this.unchangedExpr(column, oldRow[name]) : null;
            })
            .filter((condition): condition is string => condition !== null);
        const sql = this.finished(`UPDATE ${this.qualified(table)} SET ${set} WHERE ${[where, ...unchanged].join(' AND ')}`);
        const prepared = await undo?.prepare(sql, { around: true });
        const response = await this.runRowWrites([sql], 1, prepared);
        const affected = response.results[response.results.length - 1]?.rowsAffected ?? 0;
        if (affected === 0) {
            prepared?.dropped();
            if (unchanged.length > 0 && keyColumns.length > 0) {
                const still = await this.query(`SELECT 1 FROM ${this.qualified(table)} WHERE ${where}`).catch(() => null);
                if (still && still.rows.length > 0) {
                    throw new Error('Not saved: someone else changed this value since you opened it. The grid now shows theirs.');
                }
            }
            throw new Error('The row no longer exists. It may have been changed or deleted elsewhere.');
        }
        if (!prepared?.around) await prepared?.saved();
        return sql;
    }

    /** Delete rows named by their whole key, in one transaction. Returns the statements. */
    async deleteRows(table: string, rows: RowData[], undo?: UndoCollector): Promise<string[]> {
        if (rows.length === 0) return [];
        this.assertTableWritable(table, `the row deletion from ${table}`);
        const keyColumns = primaryKeyColumns(await this.getColumns(table));
        const from = this.qualified(table);
        const statements = rows.map((row) => `DELETE FROM ${from} WHERE ${this.keyWhere(keyColumns, row)}`);
        const prepared = await undo?.prepare(statements, { around: true });
        await this.runRowWrites(statements, rows.length, prepared);
        if (!prepared?.around) await prepared?.saved();
        return statements;
    }

    /**
     * Grid writes that name rows with `keyWhere`. `expected` is how many rows
     * the user meant to change. Every engine rolls the transaction back when
     * more than that would change, so one address shared by every partition,
     * or a key that is not unique, cannot rewrite the rest.
     */
    private async runRowWrites(statements: string[], expected: number, prepared?: PreparedWrite): Promise<RunResponse> {
        const response = await this.runPictured(statements, prepared, { maxChanges: expected });
        const error = response.errors[0];
        if (error) {
            if (error.code === 'TooManyChanges') throw new Error(refusedEditMessage(error.message));
            throw new QueryError(error);
        }
        return response;
    }

    /** Statements with what Undo reads around them, as one transaction. The response is the statements' own. */
    private async runPictured(statements: string[], prepared?: PreparedWrite, options: RunOptions = {}): Promise<RunResponse> {
        const around = prepared?.around;
        if (!around) return this.run(statements, { ...options, transaction: true });
        const { queries, dialect, pictures } = around;
        for (let attempt = 0; ; attempt++) {
            const isolation = isolationFor(dialect, attempt);
            const first = isolation.length + queries.length;
            const response = await this.run([...isolation, ...queries, ...statements, ...queries], { ...options, transaction: true, maxRows: UNDO_MAX_ROWS * 2 });
            if (attempt < ISOLATED_TRIES && response.errors.some((e) => isSerializationFailure(e.message))) continue;
            const rows = (from: number) => queries.map((_, i) => response.results.filter((r) => r.statement === from + i).pop()?.rows ?? []);
            const own = (n: number) => Math.min(Math.max(n - first, 0), statements.length - 1);
            if (response.errors.length === 0) await pictures(rows(isolation.length), rows(first + statements.length));
            return {
                ...response,
                results: response.results.filter((r) => r.statement >= first && r.statement < first + statements.length).map((r) => ({ ...r, statement: own(r.statement) })),
                errors: response.errors.map((e) => ({ ...e, statement: own(e.statement) })),
            };
        }
    }

    /**
     * Insert many rows in one transaction, all or nothing. Values are written
     * as literals and the database converts them to each column's type, which
     * is what makes a CSV of text land in integer and date columns.
     */
    async importRows(
        table: string,
        columns: string[],
        rows: unknown[][],
        undo?: { collector: UndoCollector; auditSql: string },
    ): Promise<{ inserted: number; statements: number }> {
        this.assertTableWritable(table, `the import into ${table}`);
        if (rows.length === 0) return { inserted: 0, statements: 0 };
        const info = this.typedLiterals ? await this.getColumns(table) : [];
        const types = columns.map((c) => info.find((i) => i.name === c));
        let statements: string[] = [];
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK_ROWS) {
            const chunk = rows.slice(i, i + IMPORT_CHUNK_ROWS);
            statements.push(this.finished(this.insertMany(table, columns, chunk.map((row) => row.map((v, at) => this.literal(v, types[at]))), info)));
        }
        // One record for the whole import, saved under its audit entry: Postgres
        // keeps what the chunks return, the others read the rows back.
        let prepared = null;
        if (undo) {
            if (this.dialect !== 'sqlite' && rows.length > UNDO_MAX_ROWS) {
                undo.collector.refuse(undo.auditSql, `It adds more than ${UNDO_MAX_ROWS.toLocaleString('en-US')} rows, too many to keep a copy of.`);
            } else {
                prepared = await undo.collector.prepare(statements[0], {
                    returning: true,
                    around: true,
                    inserted: { columns, rows },
                    auditSql: undo.auditSql,
                    statement: classifyStatement(undo.auditSql, this.dialect),
                });
                if (prepared.rewritten) statements = statements.map((sql) => withReturning(sql) ?? sql);
            }
        }
        const response = await this.runPictured(statements, prepared ?? undefined, { maxRows: UNDO_MAX_ROWS + 1 });
        if (response.errors.length > 0) {
            prepared?.dropped();
            const error = response.errors[0];
            const firstRow = error.statement * IMPORT_CHUNK_ROWS + 1;
            throw new Error(`Nothing was imported. Rows ${firstRow.toLocaleString()}–${Math.min(firstRow + IMPORT_CHUNK_ROWS - 1, rows.length).toLocaleString()} failed: ${error.message}`);
        }
        const returned = prepared?.rewritten ? response.results.filter((r) => r.returnsRows) : [];
        if (prepared && !prepared.around) {
            await prepared.saved(
                prepared.rewritten ? { columns: returned[0]?.columns ?? [], rows: returned.flatMap((r) => r.rows) } : undefined,
            );
        }
        const inserted = prepared?.rewritten
            ? returned.reduce((n, r) => n + Math.max(r.rows.length, r.rowsAffected), 0)
            : response.results.reduce((n, r) => n + r.rowsAffected, 0);
        return { inserted, statements: statements.length };
    }

    /** Create a table for an import. Returns the statement that ran. With `undo`, Undo drops it while it is empty. */
    /** `saved` keeps the undo record; call it once the table holds what its Undo should drop. */
    async createTable(table: string, columns: { name: string; type: string }[], undo?: UndoCollector): Promise<{ sql: string; saved: () => Promise<void> }> {
        assertWritable(`creating ${table}`, this.policyId);
        const sql = `CREATE TABLE ${this.qualified(table)} (${columns.map((c) => `${quoteIdent(c.name, 'column', this.dialect)} ${c.type}`).join(', ')})`;
        const prepared = await undo?.prepare(sql);
        await this.query(sql);
        return { sql, saved: async () => prepared?.saved() };
    }

    // --- structure ---------------------------------------------------------------

    /** The table as the structure editor shows it, and what it needs to change it. */
    async structureOf(table: string): Promise<{ shape: TableShape; context: StructureContext }> {
        const [columns, indexes, keys, context] = await Promise.all([
            this.getColumns(table),
            this.getIndexes(table),
            this.getForeignKeys(table),
            this.structureContext(table),
        ]);
        // A default as the table's own definition writes it, so it reads back as SQL.
        const written = (name: string): string | null => {
            if (!context.createSql) return null;
            const definition = columnDefinition(context.createSql, this.dialect, name);
            return definition === null ? null : (definitionDefault(definition, this.dialect) ?? '');
        };
        const foreignKeys: ForeignKeyShape[] = [];
        for (const id of [...new Set(keys.map((k) => k.id))]) {
            const parts = keys.filter((k) => k.id === id).sort((a, b) => a.seq - b.seq);
            const first = parts[0];
            let refColumns = parts.map((k) => k.to);
            // SQLite: no column named means the parent's primary key.
            if (refColumns.some((c) => !c)) {
                const parent = await this.getColumns(first.table).catch(() => []);
                const pk = parent.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
                refColumns = refColumns.map((c, i) => c || pk[i] || '');
            }
            foreignKeys.push({
                name: first.name ?? '',
                columns: parts.map((k) => k.from),
                refTable: first.table,
                refColumns,
                onDelete: first.on_delete || 'NO ACTION',
                onUpdate: first.on_update || 'NO ACTION',
            });
        }
        return {
            context,
            shape: {
                name: this.bareName(table),
                columns: columns.map((c) => {
                    let value = (this.dialect === 'sqlite' || this.dialect === 'mysql' ? written(c.name) : null) ?? c.defaultValue ?? '';
                    if (this.dialect !== 'sqlite' && this.dialect !== 'postgres' && /^null\s*$/i.test(value)) value = '';
                    return {
                        name: c.name,
                        type: c.type,
                        nullable: c.notnull === 0,
                        defaultValue: value,
                        primaryKey: c.pk > 0,
                        generated: c.generated === true,
                        computed: c.computed === true,
                    };
                }),
                indexes: indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique, origin: i.origin ?? 'index', constraint: i.constraint })),
                foreignKeys,
            },
        };
    }

    /**
     * Statements from the structure editor, as one change: all or nothing
     * where the engine allows it, and one Undo for all of it.
     */
    async applyStructure(statements: string[], undo?: UndoCollector): Promise<void> {
        assertWritable('the change to the table', this.policyId);
        // SQLite rebuilds a table by dropping it. With foreign keys enforced,
        // that would delete or refuse the rows pointing at it.
        const rebuilds = this.dialect === 'sqlite' && statements.some((s) => /^PRAGMA legacy_alter_table = ON$/.test(s));
        const enforced = rebuilds && Number((await this.query('PRAGMA foreign_keys')).rows[0]?.[0]) === 1;
        if (enforced) await this.query('PRAGMA foreign_keys = OFF');
        try {
            const prepared = await undo?.prepare(statements, { around: true });
            const response = prepared?.around
                ? await this.runPictured(statements, prepared)
                : await this.run(statements, { transaction: this.dialect !== 'mysql' && this.dialect !== 'oracle' });
            if (response.errors.length > 0) {
                prepared?.dropped();
                throw new QueryError(response.errors[0]);
            }
            if (!prepared?.around) await prepared?.saved();
        } finally {
            // A pragma is not rolled back with the transaction: a rebuild that failed part way leaves it on.
            if (rebuilds) await this.query('PRAGMA legacy_alter_table = OFF').catch(() => undefined);
            if (enforced) await this.query('PRAGMA foreign_keys = ON').catch(() => undefined);
        }
    }

    /** Every row of a table, blobs included, for export. */
    async exportTable(table: string): Promise<{ columns: string[]; rows: RowData[] }> {
        const columns = await this.getColumns(table);
        if (columns.length === 0) return { columns: [], rows: [] };
        const result = await this.query(
            `SELECT ${columns.map((c) => this.selectExpr(c)).join(', ')} FROM ${this.qualified(table)}`,
            { fullBlobs: true },
        );
        return { columns: columns.map((c) => c.name), rows: rowsToObjects(result) };
    }

    /** Rows as INSERT statements that can be run again, here or in another tool. */
    async insertScript(table: string, columns: string[], rows: RowData[]): Promise<string> {
        const quoted = (names: string[]) => names.map((c) => quoteIdent(c, 'column', this.dialect));
        const target = this.qualified(table);
        if (!this.typedLiterals) {
            return formatRows(columns, rows.map((row) => columns.map((c) => row[c])), 'insert', { dialect: this.dialect, table: target, quotedColumns: quoted(columns) });
        }
        const info = new Map((await this.getColumns(table)).map((c) => [c.name, c]));
        // The table works these out itself, and refuses a value for them.
        const given = columns.filter((c) => !info.get(c)?.computed);
        const into = `INSERT INTO ${target} (${quoted(given).join(', ')})`;
        const lines = rows.map((row) => `${this.finished(`${into} VALUES (${given.map((c) => this.literal(row[c], info.get(c))).join(', ')})`)};`);
        return this.withOwnNumbers(table, given, [...info.values()], lines).join('\n');
    }

    /** Statements that insert `columns`, with what the engine needs around them to accept values for a column that counts by itself. */
    protected withOwnNumbers(_table: string, _columns: string[], _info: ColumnInfo[], statements: string[]): string[] {
        return statements;
    }
}
