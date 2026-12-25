// Oracle's types: how they are written, and their values as text and back.
//
// Oracle turns a date into text by the session's NLS settings, which drop the
// time by default, so every conversion here says its own format. Undo reads
// and writes rows this way too (undoImage.ts).
//
// Free of browser and Tauri imports: the MCP server and the self-tests use it.

import { textLiteral } from '../sqlDialect';

export const ORACLE_DATE = 'YYYY-MM-DD HH24:MI:SS';
export const ORACLE_TIMESTAMP = 'YYYY-MM-DD HH24:MI:SS.FF9';
export const ORACLE_TIMESTAMP_TZ = 'YYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM';

/** `VARCHAR2(50 CHAR)`, `NUMBER(10,2)`, from ALL_TAB_COLS. The rest is already spelled out there. */
export function oracleTypeName(c: { type: string; owner: string; length: number; chars: number; charUsed: string; precision: number | null; scale: number | null }): string {
    switch (c.type) {
        case 'VARCHAR2':
        case 'CHAR':
            return `${c.type}(${c.charUsed === 'C' ? `${c.chars} CHAR` : c.length})`;
        case 'NVARCHAR2':
        case 'NCHAR':
            return `${c.type}(${c.chars})`;
        case 'RAW':
        case 'UROWID':
            return `${c.type}(${c.length})`;
        case 'NUMBER':
            if (c.precision === null) return c.scale === 0 ? 'INTEGER' : 'NUMBER';
            return c.scale ? `NUMBER(${c.precision},${c.scale})` : `NUMBER(${c.precision})`;
        case 'FLOAT':
            return c.precision === null || c.precision === 126 ? 'FLOAT' : `FLOAT(${c.precision})`;
        default:
            return c.owner && !['SYS', 'PUBLIC'].includes(c.owner) ? `${c.owner}.${c.type}` : c.type;
    }
}

const upper = (type: string) => type.trim().toUpperCase();

export type OracleKind = 'text' | 'ntext' | 'clob' | 'number' | 'float' | 'date' | 'timestamp' | 'timestamptz' | 'raw' | 'blob' | 'boolean' | 'json' | 'xml' | 'vector' | 'interval' | 'rowid' | 'long' | 'other';

/** What a type is, for deciding how its values travel. */
export function oracleKind(type: string): OracleKind {
    const t = upper(type);
    if (/^(VARCHAR2?|CHAR)\b/.test(t)) return 'text';
    if (/^(NVARCHAR2|NCHAR)\b/.test(t)) return 'ntext';
    if (/^N?CLOB\b/.test(t)) return 'clob';
    if (/^(NUMBER|INTEGER|INT|SMALLINT|DECIMAL|NUMERIC|FLOAT)\b/.test(t)) return 'number';
    if (/^BINARY_(FLOAT|DOUBLE)\b/.test(t)) return 'float';
    if (t === 'DATE') return 'date';
    // WITH LOCAL TIME ZONE is shown in the session's, so it needs one to be read back exactly.
    if (/^TIMESTAMP.*TIME ZONE$/.test(t)) return 'timestamptz';
    if (/^TIMESTAMP\b/.test(t)) return 'timestamp';
    if (/^RAW\b/.test(t)) return 'raw';
    if (t === 'BLOB') return 'blob';
    if (/^BOOLEAN\b/.test(t)) return 'boolean';
    if (t === 'JSON') return 'json';
    if (/(^|\.)XMLTYPE$/.test(t)) return 'xml';
    if (/^VECTOR\b/.test(t)) return 'vector';
    if (/^INTERVAL\b/.test(t)) return 'interval';
    if (/^U?ROWID\b/.test(t)) return 'rowid';
    if (/^LONG\b/.test(t)) return 'long';
    return 'other';
}

/** A column's value as text, all of it, or null for a type that has none. */
export function oracleText(column: string, type: string): string | null {
    switch (oracleKind(type)) {
        case 'text':
        case 'ntext':
        case 'clob':
            return column;
        case 'date':
            return `TO_CHAR(${column}, '${ORACLE_DATE}')`;
        case 'timestamp':
            return `TO_CHAR(${column}, '${ORACLE_TIMESTAMP}')`;
        case 'timestamptz':
            return `TO_CHAR(${column}, '${ORACLE_TIMESTAMP_TZ}')`;
        case 'raw':
            return `RAWTOHEX(${column})`;
        case 'json':
            return `JSON_SERIALIZE(${column} RETURNING CLOB)`;
        case 'xml':
            return `XMLSERIALIZE(CONTENT ${column} AS CLOB)`;
        case 'vector':
            return `FROM_VECTOR(${column} RETURNING CLOB)`;
        case 'number':
        case 'float':
        case 'boolean':
        case 'interval':
        case 'rowid':
            return `TO_CHAR(${column})`;
        default:
            return null;
    }
}

/** `2026-01-02T03:04:05Z` and its like as Oracle's formats read them. */
function dateText(text: string): string | null {
    const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(:\d{2})?(\.\d{1,9})?\d*\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(text.trim());
    if (!match) return null;
    const [, day, time, seconds, fraction, zone] = match;
    if (!time) return day;
    const offset = !zone ? '' : /z/i.test(zone) ? ' +00:00' : ` ${zone.slice(0, 3)}:${zone.slice(-2)}`;
    return `${day} ${time}${seconds ?? ':00'}${fraction ?? ''}${offset}`;
}

/** Text as SQL for a date or time column. Text no format reads goes in as it is, for the server to judge. */
export function oracleDateLiteral(text: string, type: string): string {
    const kind = oracleKind(type);
    const iso = dateText(text);
    if (iso === null) return textLiteral(text, 'oracle');
    const zoned = / [+-]\d{2}:\d{2}$/.test(iso);
    if (kind === 'date') return `TO_DATE('${iso.replace(/(\.\d+)?( [+-]\d{2}:\d{2})?$/, '')}', '${ORACLE_DATE}')`;
    if (zoned) return `TO_TIMESTAMP_TZ('${iso}', '${ORACLE_TIMESTAMP_TZ.replace('FF9', 'FF')}')`;
    return `TO_TIMESTAMP('${iso}', '${ORACLE_TIMESTAMP.replace('FF9', 'FF')}')`;
}
