// The tables the AI features know about, as they are told: names, columns and
// types, read through the connection's own client.

import type { DatabaseSchema, TableSchema } from '../schemaTypes';
import type { TableInfo } from '../types';
import type { DbClient } from './client';

export async function aiSchemaOf(client: DbClient, tables: TableInfo[]): Promise<DatabaseSchema> {
    const schemas: TableSchema[] = [];
    for (const t of tables) {
        const columns = await client.getColumns(t.name);
        schemas.push({
            name: t.name,
            // Shown as crm.clients, which in quotes is a table with a dot in its name.
            ...(t.table && t.name !== t.table ? { sqlName: client.qualified(t.name) } : {}),
            ...(t.type === 'view' ? { view: true as const } : {}),
            columns: columns.map((c) => ({
                name: c.name,
                type: c.type,
                isPrimaryKey: c.pk > 0,
                isNotNull: c.notnull === 1,
            })),
        });
    }
    return { dialect: client.dialect, ...(client.defaultSchema ? { defaultSchema: client.defaultSchema } : {}), tables: schemas };
}
