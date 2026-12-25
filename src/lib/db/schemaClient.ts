// What the SQL Server and Oracle clients share: tables in several schemas,
// known by a bare name in the default one and as `schema.table` elsewhere,
// the same keys the Postgres client uses.

import { quoteIdent } from '@/lib/types';
import type { ColumnInfo, TableInfo } from '@/lib/types';
import type { StructureContext } from './structure';
import { DbClient } from './client';

export function cell(row: unknown[], i: number): string {
    const value = row[i];
    return value == null ? '' : String(value);
}

export const isYes = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 'YES' || value === 'Y' || value === 'true';

type Place = { schema: string; table: string };
/** A catalog query over the tables in `listed`, whose first column says which of them a row is of. */
type Lookup = (listed: string) => string;

/** How many tables one catalog query is for. */
const TOGETHER = 200;

export abstract class SchemaClient extends DbClient {
    abstract defaultSchema: string;
    /** Reads what the connection opened, before anything else is asked of it. */
    abstract init(): Promise<void>;
    /** The schemas a table was found in, the default one first. */
    schemas: string[] = [];
    private locations = new Map<string, Place>();
    private asked = new Map<Lookup, { tables: Map<string, Place & { n: number }>; rows: Promise<Map<number, unknown[][]>> }>();

    protected readonly typedLiterals = true;

    /** Every table and view the user can see, by schema and name. */
    protected abstract readTables(): Promise<{ schema: string; table: string; view: boolean }[]>;

    /** Tables as something to join in a query, numbered from 0. */
    protected abstract listed(tables: Place[]): string;

    /**
     * The rows of a catalog query for one table. What is asked in the same moment, as
     * the diagram does for every table, goes to the server as one query: it plans each
     * query it has not seen, and that takes longer than reading the rows.
     */
    protected lookup(table: string, query: Lookup): Promise<unknown[][]> {
        const at = this.location(table);
        let batch = this.asked.get(query);
        if (!batch) {
            const tables = new Map<string, Place & { n: number }>();
            const rows = Promise.resolve().then(() => {
                this.asked.delete(query);
                return this.rowsOf([...tables.values()], query);
            });
            this.asked.set(query, (batch = { tables, rows }));
        }
        const key = JSON.stringify([at.schema, at.table]);
        const { n } = batch.tables.get(key) ?? { n: batch.tables.size };
        batch.tables.set(key, { ...at, n });
        return batch.rows.then((rows) => rows.get(n) ?? []);
    }

    private async rowsOf(tables: Place[], query: Lookup): Promise<Map<number, unknown[][]>> {
        const found = new Map<number, unknown[][]>();
        const starts = Array.from({ length: Math.ceil(tables.length / TOGETHER) }, (_, i) => i * TOGETHER);
        await Promise.all(starts.map(async (start) => {
            const { rows } = await this.query(query(this.listed(tables.slice(start, start + TOGETHER))));
            for (const [n, ...row] of rows) {
                const at = start + Number(n);
                const list = found.get(at);
                if (list) list.push(row);
                else found.set(at, [row]);
            }
        }));
        return found;
    }

    columnsOf(tables: string[]): Promise<ColumnInfo[][]> {
        return Promise.all(tables.map((table) => this.getColumns(table)));
    }

    protected async loadTables(): Promise<TableInfo[]> {
        const found = await this.readTables();
        this.locations.clear();
        const tables = found.map(({ schema, table, view }) => {
            let key = schema === this.defaultSchema ? table : `${schema}.${table}`;
            // A table named "sales.orders" in the default schema would share a key with sales.orders.
            if (this.locations.has(key)) key = `${quoteIdent(schema, 'identifier', this.dialect)}.${quoteIdent(table, 'table', this.dialect)}`;
            this.locations.set(key, { schema, table });
            return { name: key, schema, table, sql: '', type: view ? ('view' as const) : ('table' as const) };
        });
        this.schemas = [...new Set([this.defaultSchema, ...tables.map((t) => t.schema)])];
        return tables;
    }

    /** The key a table goes by, so a foreign key matches its entry in the sidebar. */
    protected keyFor(schema: string, table: string): string {
        const plain = schema === this.defaultSchema ? table : `${schema}.${table}`;
        const known = this.locations.get(plain);
        if (!known || (known.schema === schema && known.table === table)) return plain;
        for (const [key, at] of this.locations) if (at.schema === schema && at.table === table) return key;
        return plain;
    }

    location(name: string): Place {
        const known = this.locations.get(name);
        if (known) return known;
        const dot = name.indexOf('.');
        if (dot > 0 && !this.tables.length) return { schema: name.slice(0, dot), table: name.slice(dot + 1) };
        return { schema: this.defaultSchema, table: name };
    }

    protected bareName(table: string): string {
        return this.location(table).table;
    }

    qualified(name: string): string {
        const { schema, table } = this.location(name);
        return `${quoteIdent(schema, 'identifier', this.dialect)}.${quoteIdent(table, 'table', this.dialect)}`;
    }

    async structureContext(table: string | null, schema?: string): Promise<StructureContext> {
        const home = table === null ? (schema ?? this.defaultSchema) : this.location(table).schema;
        const quote = (name: string) => quoteIdent(name, 'identifier', this.dialect);
        return {
            dialect: this.dialect,
            quote,
            named: (bare) => `${quote(home)}.${quote(bare)}`,
            qualified: (key) => this.qualified(key),
            ...(table === null ? {} : await this.columnExtras(table)),
        };
    }

    /** What a change to a column has to put back, which the column's shape does not say. */
    protected async columnExtras(_table: string): Promise<Pick<StructureContext, 'defaults' | 'collations'>> {
        return {};
    }
}
