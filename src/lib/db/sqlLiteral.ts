// Values written into SQL text, and rows copied out of the grid.
//
// One place for both, so a row copied as INSERT and a row saved from the edit
// dialog spell the same value the same way.
//
// Free of browser and Tauri imports so the self-test can run it.

import type { SqlDialect } from '../schemaTypes';
import { BYTES_FUNCTION } from '../plsql';
import { textLiteral } from '../sqlDialect';
import { OmittedBlob } from './blob';

function hex(bytes: Uint8Array): string {
    let out = '';
    for (const b of bytes) out += b.toString(16).padStart(2, '0');
    return out;
}

export function quoteString(text: string): string {
    return textLiteral(text, 'sqlite');
}

/**
 * A string literal for MySQL, where a backslash in a string is an escape, so
 * it is doubled. The app's own MySQL connections turn NO_BACKSLASH_ESCAPES off
 * (src-tauri/src/db/mysql.rs), so the doubled backslash always means one.
 */
const mysqlString = (text: string): string => textLiteral(text, 'mysql');

/** A number as it is written, for a column of numbers: inside quotes the session's own settings would read it. */
export const isPlainNumber = (text: string): boolean => /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text.trim());

/** Bytes Oracle takes in one literal; a string there ends at 4,000 characters, two to a byte. */
const ORACLE_BYTES = 2000;

/** Past this, Oracle takes longer to read the statement than anybody waits: 300 KB is a second, 1 MB over eight. */
const ORACLE_MAX_BYTES = 500_000;

/**
 * Bytes too long for one of Oracle's literals. `text` is hex. SQL there joins
 * text of any length but not bytes, so it is handed over as text to a function
 * the statement brings along (Oracle 12c and later).
 */
function longBytes(text: string): string {
    if (text.length > ORACLE_MAX_BYTES * 2) {
        throw new Error(`LiteDB writes at most ${ORACLE_MAX_BYTES.toLocaleString('en-US')} bytes of binary data into one Oracle value.`);
    }
    const parts = text.match(/.{1,4000}/g) ?? [];
    return `(${BYTES_FUNCTION} SELECT litedb_bytes(${parts.map((p) => `TO_CLOB('${p}')`).join(' || ')}) FROM dual)`;
}

/** A statement holding `longBytes`, with the hint Oracle wants before it lets one bring a function. */
export function withBytesHint(sql: string): string {
    return sql.includes(BYTES_FUNCTION) ? sql.replace(/^\s*\w+/, (verb) => `${verb} /*+ WITH_PLSQL */`) : sql;
}

/** Bytes as SQL for Oracle, from hex. */
export function oracleBytes(text: string): string {
    if (text.length === 0) return 'EMPTY_BLOB()';
    return text.length > ORACLE_BYTES * 2 ? longBytes(text) : `HEXTORAW('${text}')`;
}

/** One of Oracle's own literals, as Undo reads them, in parts where it is longer than one may be. */
export function longOracleLiteral(literal: string): string {
    // Characters, not bytes: 1,333 of any kind fit, and most text is longer than that before it is looked at.
    if (literal.length <= 1333) return literal;
    const match = /^((?:\w+\()*)(N?)'((?:[^']|'')*)'((?:, '[^']*')?\)*)$/.exec(literal);
    if (!match) return literal;
    const [, before, , text, after] = match;
    if (/HEXTORAW\($/.test(before)) return text.length > ORACLE_BYTES * 2 ? oracleBytes(text) : literal;
    const whole = textLiteral(text.replace(/''/g, "'"), 'oracle');
    if (!whole.startsWith('(')) return literal;
    return /^TO_CLOB\($/.test(before) ? whole : `${before}${whole}${after}`;
}

/** The two where a literal is also a matter of type: what they share, and where they part. */
function serverLiteral(value: unknown, dialect: 'mssql' | 'oracle'): string {
    if (value === null || value === undefined) return 'NULL';
    if (value instanceof OmittedBlob) throw new Error('This blob is too large to copy into SQL text.');
    if (value instanceof Uint8Array) {
        return dialect === 'mssql' ? `0x${hex(value)}` : oracleBytes(hex(value));
    }
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (value instanceof Date) {
        const iso = value.toISOString().slice(0, 23);
        // With the T, SQL Server reads it the same whatever language the login has.
        return dialect === 'mssql' ? `N'${iso}'` : `TIMESTAMP '${iso.replace('T', ' ')}'`;
    }
    return textLiteral(typeof value === 'object' ? JSON.stringify(value) : String(value), dialect);
}

/** A SQL literal for a cell value. */
export function sqlLiteral(value: unknown, dialect: SqlDialect): string {
    if (dialect === 'mssql' || dialect === 'oracle') return serverLiteral(value, dialect);
    if (dialect === 'mysql') {
        if (value === null || value === undefined) return 'NULL';
        if (value instanceof OmittedBlob) throw new Error('This blob is too large to copy into SQL text.');
        if (value instanceof Uint8Array) return value.length === 0 ? "''" : `X'${hex(value)}'`;
        if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
        if (typeof value === 'bigint') return value.toString();
        if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
        if (value instanceof Date) return mysqlString(value.toISOString().slice(0, 23).replace('T', ' '));
        if (typeof value === 'object') return mysqlString(JSON.stringify(value));
        return mysqlString(String(value));
    }
    if (value === null || value === undefined) return 'NULL';
    if (value instanceof OmittedBlob) {
        throw new Error('This blob is too large to copy into SQL text.');
    }
    if (value instanceof Uint8Array) {
        return dialect === 'sqlite' ? `X'${hex(value)}'` : `'\\x${hex(value)}'::bytea`;
    }
    if (typeof value === 'number') {
        if (Number.isFinite(value)) return String(value);
        return dialect === 'postgres' ? quoteString(Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity') : 'NULL';
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'boolean') {
        return dialect === 'postgres' ? (value ? 'TRUE' : 'FALSE') : value ? '1' : '0';
    }
    if (value instanceof Date) return quoteString(value.toISOString());
    if (typeof value === 'object') return quoteString(JSON.stringify(value));
    return quoteString(String(value));
}

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'insert' | 'markdown';

export const COPY_FORMATS: { value: CopyFormat; label: string }[] = [
    { value: 'tsv', label: 'Tab-separated (pastes into spreadsheets)' },
    { value: 'csv', label: 'CSV' },
    { value: 'json', label: 'JSON' },
    { value: 'insert', label: 'INSERT statements' },
    { value: 'markdown', label: 'Markdown table' },
];

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

/** A value as plain text: what a cell shows, minus the NULL styling. */
export function cellText(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (value instanceof Uint8Array) return bytesToBase64(value);
    if (value instanceof OmittedBlob) return value.toString();
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

function delimited(value: unknown, delimiter: string): string {
    if (value === null || value === undefined) return '';
    const text = cellText(value);
    const needsQuotes = text.includes(delimiter) || /["\r\n]/.test(text) || /^\s|\s$/.test(text);
    return needsQuotes ? `"${text.replace(/"/g, '""')}"` : text;
}

function jsonValue(value: unknown): unknown {
    if (value instanceof Uint8Array) return bytesToBase64(value);
    if (value instanceof OmittedBlob) return null;
    if (typeof value === 'bigint') return value.toString();
    return value ?? null;
}

export interface CopyOptions {
    dialect: SqlDialect;
    /** Quoted, qualified table name for INSERT. */
    table?: string;
    /** Column names already quoted for INSERT, in `columns` order. */
    quotedColumns?: string[];
}

export function formatRows(
    columns: string[],
    rows: unknown[][],
    format: CopyFormat,
    options: CopyOptions,
): string {
    switch (format) {
        case 'tsv':
        case 'csv': {
            const d = format === 'tsv' ? '\t' : ',';
            const lines = [columns.map((c) => delimited(c, d)).join(d)];
            for (const row of rows) lines.push(row.map((v) => delimited(v, d)).join(d));
            return lines.join('\n');
        }
        case 'json': {
            const objects = rows.map((row) =>
                Object.fromEntries(columns.map((c, i) => [c, jsonValue(row[i])])),
            );
            return JSON.stringify(objects.length === 1 ? objects[0] : objects, null, 2);
        }
        case 'insert': {
            const table = options.table ?? 'table_name';
            const cols = (options.quotedColumns ?? columns).join(', ');
            return rows
                .map(
                    (row) =>
                        `INSERT INTO ${table} (${cols}) VALUES (${row
                            .map((v) => sqlLiteral(v, options.dialect))
                            .join(', ')});`,
                )
                .join('\n');
        }
        case 'markdown': {
            const esc = (v: unknown) =>
                (v === null || v === undefined ? 'NULL' : cellText(v)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
            const header = `| ${columns.map(esc).join(' | ')} |`;
            const rule = `| ${columns.map(() => '---').join(' | ')} |`;
            return [header, rule, ...rows.map((row) => `| ${row.map(esc).join(' | ')} |`)].join('\n');
        }
    }
}
