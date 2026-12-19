// Kept apart from native.ts so modules the self-test runs in Node can use it
// without importing Tauri.

/** A blob too large to send whole for display. Exports ask for it in full. */
export class OmittedBlob {
    constructor(public readonly size: number) {}
    toString(): string {
        return `${this.size.toLocaleString()} bytes`;
    }
}

const CATALOG_READ = /\binformation_schema\b|^\s*(show|describe|desc)\b/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * A read of MySQL's catalog holds names and definitions, never bytes. MySQL 8
 * compares those names byte by byte where table names are case-sensitive, as
 * on Linux, and the driver hands such text over as if it were binary: every
 * table name was lost, and the database looked empty.
 */
export function catalogAsText(sql: string, rows: unknown[][]): void {
    if (!CATALOG_READ.test(sql)) return;
    for (const row of rows) {
        for (let i = 0; i < row.length; i++) {
            const cell = row[i];
            if (!(cell instanceof Uint8Array)) continue;
            try {
                row[i] = utf8.decode(cell);
            } catch {
                // Not text after all, as when the read joins a table of the user's own.
            }
        }
    }
}
