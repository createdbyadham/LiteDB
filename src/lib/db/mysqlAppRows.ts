// mysql2's rows as the app has them from its own driver (sqlx, in Rust), for
// the checks that run against a server in Node. sqlx calls text with a `_bin`
// collation binary, so it reaches the app as bytes, and MySQL 8 keeps the
// names in its own catalog that way: read through mysql2 alone, a check passes
// where the app shows a database with no tables.

import { catalogAsText } from './blob';

const BINARY_FLAG = 128;
/** VARCHAR, the BLOB sizes (TEXT is one of them), VAR_STRING and STRING, which an ENUM is sent as. */
const TEXT_OR_BYTES = new Set([15, 249, 250, 251, 252, 253, 254]);

interface Field {
    flags?: unknown;
    columnType?: number;
    type?: number;
}

export function asTheAppReads(sql: string, rows: unknown[][], fields: readonly Field[]): unknown[][] {
    const bytes = fields.map((f) => {
        const flags = typeof f.flags === 'number' ? f.flags : 0;
        return TEXT_OR_BYTES.has(f.columnType ?? f.type ?? -1) && (flags & BINARY_FLAG) !== 0;
    });
    if (!bytes.includes(true)) return rows;
    const out = rows.map((row) => row.map((value, i) => (bytes[i] && (typeof value === 'string' || value instanceof Uint8Array) ? new Uint8Array(Buffer.from(value as string)) : value)));
    catalogAsText(sql, out);
    return out;
}
