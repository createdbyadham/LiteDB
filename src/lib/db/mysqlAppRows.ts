// mysql2's rows as the app has them from its own driver (sqlx, in Rust), for
// the checks that run against a server in Node. What is bytes and what is text
// is decided here as the app's driver decides it, from the column's character
// set (src-tauri/vendor/sqlx-mysql/src/type_info.rs), not by what mysql2 made
// of the value. A connection these rows come from needs `jsonStrings`: mysql2
// otherwise parses JSON, which the app has as text.

/** The character set of a column that holds bytes. A text column has the connection's, whatever its collation. */
const BYTES = 63;
/** VARCHAR, the BLOB sizes (TEXT is one of them), VAR_STRING and STRING, which an ENUM and a SET are sent as. */
const TEXT_OR_BYTES = new Set([15, 249, 250, 251, 252, 253, 254]);

interface Field {
    characterSet?: number;
    columnType?: number;
    type?: number;
}

export function asTheAppReads(rows: unknown[][], fields: readonly Field[]): unknown[][] {
    const read = fields.map((f) => {
        if (!TEXT_OR_BYTES.has(f.columnType ?? f.type ?? -1)) return (value: unknown) => value;
        if (f.characterSet === BYTES) return (value: unknown) => (typeof value === 'string' || value instanceof Uint8Array ? new Uint8Array(Buffer.from(value as string)) : value);
        return (value: unknown) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : value);
    });
    return rows.map((row) => row.map((value, i) => read[i](value)));
}
