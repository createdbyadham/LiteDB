import { primaryKeyColumns, type ColumnInfo, type ForeignKeyInfo, type IndexInfo } from './types';

export interface SchemaTable {
    name: string;
    columns: ColumnInfo[];
    foreignKeys: ForeignKeyInfo[];
    indexes: IndexInfo[];
}

// Mermaid quotes entity names, attribute comments and relationship labels.
// Keep database identifiers inside the quoted text, including embedded quotes.
function quote(text: string): string {
    return `"${text.replace(/[#"&<>%`\r\n]/g, c => `#${c.charCodeAt(0)};`)}"`;
}

// Attribute tokens have a narrower grammar than SQL identifiers and types.
// Keep the original spelling in a comment whenever we have to adapt it.
function token(text: string, fallback: string): string {
    const value = text.replace(/[^a-zA-Z0-9_()[\]-]+/g, '_');
    return /^[a-zA-Z_]/.test(value) && !/^((pk|fk|uk)\b|_+$)/i.test(value) ? value : fallback;
}

export function schemaToMermaid(tables: SchemaTable[]): string {
    const primaryKeys = new Map(tables.map(t => [t.name, primaryKeyColumns(t.columns).map(c => c.name)]));
    const lines = ['erDiagram'];
    const links: string[] = [];
    for (const table of tables) {
        const name = quote(table.name);
        const columns = new Map(table.columns.map(c => [c.name, c]));
        const foreign = new Set(table.foreignKeys.map(fk => fk.from));
        const uniqueKeys = [primaryKeys.get(table.name)!, ...table.indexes.filter(i => i.unique).map(i => i.columns)];
        const fields = new Set(columns.keys());

        lines.push(`    ${name} {`);
        table.columns.forEach((column, i) => {
            const keys = [];
            if (column.pk) keys.push('PK');
            if (foreign.has(column.name)) keys.push('FK');
            const type = token(column.type, 'unknown');
            let field = token(column.name, `column${i + 1}`);
            if (field !== column.name) {
                while (fields.has(field)) field += '_';
                fields.add(field);
            }
            const original = (column.type && type !== column.type) || field !== column.name
                ? ' ' + quote(`${column.name} ${column.type}`.trim())
                : '';
            lines.push(`        ${type} ${field}${keys.length ? ' ' + keys.join(', ') : ''}${original}`);
        });
        lines.push('    }');

        // Drivers return one row per column, including for a composite key.
        const groups = new Map<number, ForeignKeyInfo[]>();
        for (const fk of table.foreignKeys) {
            const group = groups.get(fk.id) ?? [];
            group.push(fk);
            groups.set(fk.id, group);
        }
        for (const group of groups.values()) {
            const parent = group[0].table;
            const parentKey = primaryKeys.get(parent);
            if (!parentKey) continue;
            group.sort((a, b) => a.seq - b.seq);
            const from = group.map(fk => fk.from);
            // SQLite can omit the referenced column names for a reference to the primary key.
            const to = group.map(fk => fk.to || parentKey[fk.seq]);
            const label = from.join(', ') + (to.every(Boolean) ? ` → ${to.join(', ')}` : '');
            const required = from.every(key => columns.get(key)?.notnull);
            const identifying = from.every(key => columns.get(key)?.pk);
            const unique = uniqueKeys.some(key => key.length > 0 && key.every(c => from.includes(c)));
            const relation = (required ? '||' : '|o') + (identifying ? '--' : '..') + (unique ? 'o|' : 'o{');
            links.push(`    ${quote(parent)} ${relation} ${name} : ${quote(label)}`);
        }
    }
    return [...lines, ...links].join('\n') + '\n';
}
