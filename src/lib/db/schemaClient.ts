// What the SQL Server and Oracle clients share: tables in several schemas,
// known by a bare name in the default one and as `schema.table` elsewhere,
// the same keys the Postgres client uses.

import { quoteIdent } from '@/lib/types';
import type { TableInfo } from '@/lib/types';
import type { StructureContext } from './structure';
import { DbClient } from './client';

export function cell(row: unknown[], i: number): string {
    const value = row[i];
    return value == null ? '' : String(value);
}

export const isYes = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 'YES' || value === 'Y' || value === 'true';

export abstract class SchemaClient extends DbClient {
    abstract defaultSchema: string;
    /** Reads what the connection opened, before anything else is asked of it. */
    abstract init(): Promise<void>;
    /** The schemas a table was found in, the default one first. */
    schemas: string[] = [];
    private locations = new Map<string, { schema: string; table: string }>();

    protected readonly typedLiterals = true;

    /** Every table and view the user can see, by schema and name. */
    protected abstract readTables(): Promise<{ schema: string; table: string; view: boolean }[]>;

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

    location(name: string): { schema: string; table: string } {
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
