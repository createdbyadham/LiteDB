// The questions an empty Ask Star panel offers, made from the open
// database's own schema so they are worth clicking: a count by a column
// with a few known values, a count by month on a date column, and the top
// rows by an amount. Never by a column that holds personal data: "for each
// email" is no question to suggest.
//
// Pure: no I/O.

import { typeFamily, typeWords } from '../db/cellParse';
import { columnKind } from '../privacy/columns';
import type { DatabaseSchema, TableSchema } from '../schemaTypes';

const words = (name: string) => name.replace(/[_-]+/g, ' ').trim();
const isId = (name: string) => /(^|_)id$/i.test(name);

const isDate = (type: string) => /\b((small)?datetime\d*|date|time(tz)?|timestamp(tz)?)\b/.test(typeWords(type));
const isAmount = (type: string) => ['integer', 'number'].includes(typeFamily(type)) || /\b(num|number|dec)\b/.test(typeWords(type));

type Kind = 'group' | 'month' | 'top';

function questionFor(kind: Kind, table: TableSchema): string | null {
    const plain = table.columns.filter((c) => !c.isPrimaryKey && !isId(c.name) && !columnKind(c.name, table.name));
    const t = words(table.name);
    if (kind === 'group') {
        const c = plain.find((col) => (col.sampleValues?.length ?? 0) >= 2);
        return c ? `How many ${t} are there for each ${words(c.name)}?` : null;
    }
    if (kind === 'month') {
        const c = plain.find((col) => isDate(col.type) || /(_at|_on|date)$/i.test(col.name));
        return c ? `How many new ${t} were there each month?` : null;
    }
    const c = plain.find(
        (col) =>
            isAmount(col.type) &&
            /price|total|amount|cost|revenue|value|score|rating|stock|quantity|qty|balance|salary|spend/i.test(col.name),
    );
    return c ? `Which ${t} have the highest ${words(c.name)}?` : null;
}

export function suggestQuestions(schema: DatabaseSchema | null, tableNames: string[], limit = 3): string[] {
    const wanted = new Set(tableNames);
    const tables = (schema?.tables ?? []).filter((t) => !wanted.size || wanted.has(t.name));
    const out: string[] = [];
    const used = new Set<string>();
    for (const kind of ['group', 'month', 'top'] as Kind[]) {
        // A table not used yet, so the questions show different parts of the database.
        const ordered = [...tables.filter((t) => !used.has(t.name)), ...tables.filter((t) => used.has(t.name))];
        for (const table of ordered) {
            const q = questionFor(kind, table);
            if (q) {
                out.push(q);
                used.add(table.name);
                break;
            }
        }
    }
    const names = tableNames.length ? tableNames : tables.map((t) => t.name);
    if (out.length < limit && names[0]) out.push(`How many rows are in ${names[0]}?`);
    if (out.length < limit && names.length > 1) out.push('Which table has the most rows?');
    return out.slice(0, limit);
}
