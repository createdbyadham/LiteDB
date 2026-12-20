// Which table a name in a statement means. The app calls a table by its bare
// name in the connection's own schema and by `schema.table` elsewhere, and a
// column's masking choice is saved under that. A query may write either form,
// so `FROM crm.clients`, `FROM public.customers` and `FROM customers` all have
// to lead back to the right one: a choice looked up under the wrong name is a
// column the user hid, sent.
//
// Pure: shared with the self-test.

import type { DatabaseSchema } from '../schemaTypes';

interface Index {
    /** The app's name for a table, by that name in lower case. */
    exact: Map<string, string>;
    /** Tables outside the connection's own schema, by their bare name. */
    elsewhere: Map<string, string[]>;
    views: Set<string>;
}

const indexes = new WeakMap<DatabaseSchema, Index>();

function indexOf(schema: DatabaseSchema): Index {
    const known = indexes.get(schema);
    if (known) return known;
    const index: Index = { exact: new Map(), elsewhere: new Map(), views: new Set() };
    for (const { name, view } of schema.tables) {
        const lower = name.toLowerCase();
        if (view) index.views.add(lower);
        index.exact.set(lower, name);
        const dot = lower.indexOf('.');
        if (dot > 0) index.elsewhere.set(lower.slice(dot + 1), [...(index.elsewhere.get(lower.slice(dot + 1)) ?? []), name]);
    }
    indexes.set(schema, index);
    return index;
}

/** The app's names for a table written as `table` or `schema.table`. More than one when it could be either. */
export function tablesNamed(written: string, schema: DatabaseSchema | null | undefined): string[] {
    const lower = written.toLowerCase();
    const dot = written.lastIndexOf('.');
    const bare = written.slice(dot + 1);
    const index = schema ? indexOf(schema) : null;
    const exact = index?.exact.get(lower);
    if (exact) return [exact];
    if (dot > 0) {
        const home = schema?.defaultSchema;
        if (!home) return [written, bare];
        return lower.slice(0, dot) === home.toLowerCase() ? [bare] : [written];
    }
    // Not in the connection's own schema: found through the search path.
    return index?.elsewhere.get(lower) ?? [written];
}

/** Whether the schema has `name`, one of the app's own names, and it is a table and not a view. */
export function isKnownTable(name: string, schema: DatabaseSchema): boolean {
    const index = indexOf(schema);
    const lower = name.toLowerCase();
    return index.exact.has(lower) && !index.views.has(lower);
}
