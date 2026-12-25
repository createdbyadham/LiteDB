// SQL Server's and Oracle's part of Undo's picture of a database: their
// tables, keys, foreign keys and triggers, and each type read as the SQL that
// writes it. Checked value by value against the servers in the self-test.
//
// Only shapes come in from undoModel.ts, which calls this.

import { isBytesType, isClrType, isNumberType, isOldDateType } from '../../src/lib/db/mssqlTypes';
import { oracleKind, oracleTypeName } from '../../src/lib/db/oracleTypes';
import type { ForeignKey, Table } from './undoModel';

/** Where a catalog's rows go. A table not added is left out of everything that names it. */
export interface ModelBuilder {
    rows(sql: string): Promise<unknown[][]>;
    add(schema: string, bare: string, kind: Table['kind'], visible: boolean, body?: string): Table;
    of(schema: unknown, bare: unknown): Table | undefined;
    key(table: Table | undefined, index: string, column: string, primary?: boolean): void;
    fk(child: Table | undefined, name: string, parent: Table | undefined, column: string, ref: string, acts: boolean): ForeignKey | null;
    alias(name: string, schema: unknown, bare: unknown): void;
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const yes = (v: unknown) => v === true || v === 'YES' || v === 'Y' || Number(v) === 1;

export async function sqlServerModel(m: ModelBuilder): Promise<void> {
    const mine = 'o.is_ms_shipped = 0';
    // A bare name is looked for in the user's own schema, then in dbo.
    for (const r of await m.rows(
        `SELECT s.name, o.name, o.type, CASE WHEN s.name IN (SCHEMA_NAME(), N'dbo') THEN 1 ELSE 0 END, OBJECT_DEFINITION(o.object_id)
         FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE o.type IN ('U', 'V') AND ${mine}
         ORDER BY CASE WHEN s.name = SCHEMA_NAME() THEN 0 ELSE 1 END, o.object_id`,
    )) m.add(str(r[0]), str(r[1]), str(r[2]).trim() === 'V' ? 'view' : 'table', yes(r[3]), str(r[4]));
    for (const r of await m.rows(
        `SELECT s.name, o.name, c.name, CASE WHEN t.is_assembly_type = 1 THEN t.name ELSE COALESCE(TYPE_NAME(c.system_type_id), t.name) END,
                CASE WHEN c.is_computed = 1 OR c.generated_always_type > 0 OR TYPE_NAME(c.system_type_id) = 'timestamp' THEN 1 ELSE 0 END, c.is_identity
         FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id JOIN sys.types t ON t.user_type_id = c.user_type_id
         WHERE o.type IN ('U', 'V') AND ${mine} ORDER BY c.object_id, c.column_id`,
    )) {
        const table = m.of(r[0], r[1]);
        table?.columns.push({ name: str(r[2]), type: str(r[3]), generated: yes(r[4]) });
        if (table && yes(r[5])) table.identity = str(r[2]);
    }
    for (const r of await m.rows(
        `SELECT s.name, o.name, i.name, COL_NAME(k.object_id, k.column_id), i.is_primary_key
         FROM sys.indexes i JOIN sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE i.is_unique = 1 AND i.has_filter = 0 AND i.is_disabled = 0 AND k.key_ordinal > 0 AND o.type = 'U' AND ${mine} ORDER BY i.is_primary_key DESC, i.object_id, i.index_id, k.key_ordinal`,
    )) m.key(m.of(r[0], r[1]), str(r[2]), str(r[3]), yes(r[4]));
    for (const r of await m.rows(
        `SELECT OBJECT_SCHEMA_NAME(f.parent_object_id), OBJECT_NAME(f.parent_object_id), f.name, OBJECT_SCHEMA_NAME(f.referenced_object_id), OBJECT_NAME(f.referenced_object_id),
                COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id), f.delete_referential_action + f.update_referential_action
         FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY f.object_id, k.constraint_column_id`,
    )) m.fk(m.of(r[0], r[1]), str(r[2]), m.of(r[3], r[4]), str(r[5]), str(r[6]), Number(r[7]) > 0);
    for (const r of await m.rows(
        `SELECT s.name, o.name, t.name, OBJECT_DEFINITION(t.object_id) FROM sys.triggers t JOIN sys.objects o ON o.object_id = t.parent_id JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE t.is_disabled = 0 AND t.is_ms_shipped = 0`,
    )) m.of(r[0], r[1])?.triggers.push({ name: str(r[2]), sql: '', body: str(r[3]) });
}

export async function oracleModel(m: ModelBuilder): Promise<void> {
    const own = "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')";
    // The schemas people made. Oracle's own hold thousands of tables nobody's statement means.
    const users = (column: string) => `(${column} = ${own} OR ${column} IN (SELECT username FROM all_users WHERE oracle_maintained = 'N'))`;
    for (const r of await m.rows(
        `SELECT t.owner, t.table_name, CASE WHEN v.mview_name IS NULL THEN 'T' ELSE 'V' END, CASE WHEN t.owner = ${own} THEN 1 ELSE 0 END, v.query_len
         FROM all_tables t LEFT JOIN all_mviews v ON v.owner = t.owner AND v.mview_name = t.table_name
         WHERE ${users('t.owner')} AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')`,
    )) m.add(str(r[0]), str(r[1]), str(r[2]) === 'V' ? 'view' : 'table', yes(r[3]));
    for (const r of await m.rows(`SELECT v.owner, v.view_name, CASE WHEN v.owner = ${own} THEN 1 ELSE 0 END, v.text_vc FROM all_views v WHERE ${users('v.owner')}`)) {
        m.add(str(r[0]), str(r[1]), 'view', yes(r[2]), str(r[3]));
    }
    for (const r of await m.rows(
        `SELECT s.synonym_name, s.table_owner, s.table_name FROM all_synonyms s WHERE s.owner IN (${own}, 'PUBLIC') AND s.db_link IS NULL AND ${users('s.table_owner')}
         ORDER BY CASE WHEN s.owner = 'PUBLIC' THEN 1 ELSE 0 END`,
    )) m.alias(str(r[0]), r[1], r[2]);
    for (const r of await m.rows(
        `SELECT c.owner, c.table_name, c.column_name, c.data_type, c.data_type_owner, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.virtual_column
         FROM all_tab_cols c WHERE ${users('c.owner')} AND c.hidden_column = 'NO' AND c.table_name NOT LIKE 'BIN$%' ORDER BY c.owner, c.table_name, c.column_id`,
    )) {
        const type = oracleTypeName({
            type: str(r[3]), owner: str(r[4]), length: Number(r[5] ?? 0), chars: Number(r[6] ?? 0), charUsed: str(r[7]),
            precision: r[8] === null ? null : Number(r[8]), scale: r[9] === null ? null : Number(r[9]),
        });
        // An XML column is stored apart, which the catalog calls virtual. It can be written.
        m.of(r[0], r[1])?.columns.push({ name: str(r[2]), type, generated: yes(r[10]) && !['xml', 'other'].includes(oracleKind(type)) });
    }
    // Only GENERATED ALWAYS refuses a value of one's own.
    for (const r of await m.rows(`SELECT i.owner, i.table_name, i.column_name FROM all_tab_identity_cols i WHERE i.generation_type = 'ALWAYS' AND ${users('i.owner')}`)) {
        const table = m.of(r[0], r[1]);
        if (table) table.identity = str(r[2]);
    }
    for (const r of await m.rows(
        `SELECT p.owner, p.table_name, p.constraint_name, k.column_name, CASE WHEN p.constraint_type = 'P' THEN 1 ELSE 0 END
         FROM all_constraints p JOIN all_cons_columns k ON k.owner = p.owner AND k.constraint_name = p.constraint_name
         WHERE p.constraint_type IN ('P', 'U') AND p.status = 'ENABLED' AND ${users('p.owner')} ORDER BY p.constraint_type, p.owner, p.constraint_name, k.position`,
    )) m.key(m.of(r[0], r[1]), str(r[2]), str(r[3]), yes(r[4]));
    for (const r of await m.rows(
        `SELECT i.table_owner, i.table_name, i.index_name, k.column_name FROM all_indexes i JOIN all_ind_columns k ON k.index_owner = i.owner AND k.index_name = i.index_name
         WHERE i.uniqueness = 'UNIQUE' AND i.index_type = 'NORMAL' AND ${users('i.table_owner')}
           AND NOT EXISTS (SELECT 1 FROM all_constraints c WHERE c.owner = i.table_owner AND c.table_name = i.table_name AND c.index_name = i.index_name AND c.constraint_type IN ('P', 'U'))
         ORDER BY i.owner, i.index_name, k.column_position`,
    )) m.key(m.of(r[0], r[1]), `index ${str(r[2])}`, str(r[3]));
    for (const r of await m.rows(
        `SELECT f.owner, f.table_name, f.constraint_name, p.owner, p.table_name, a.column_name, b.column_name, f.delete_rule
         FROM all_constraints f JOIN all_constraints p ON p.owner = f.r_owner AND p.constraint_name = f.r_constraint_name
         JOIN all_cons_columns a ON a.owner = f.owner AND a.constraint_name = f.constraint_name
         JOIN all_cons_columns b ON b.owner = p.owner AND b.constraint_name = p.constraint_name AND b.position = a.position
         WHERE f.constraint_type = 'R' AND ${users('f.owner')} ORDER BY f.owner, f.constraint_name, a.position`,
    )) m.fk(m.of(r[0], r[1]), str(r[2]), m.of(r[3], r[4]), str(r[5]), str(r[6]), /CASCADE|SET/i.test(str(r[7])));
    // The body itself is a LONG, which no expression takes; the source has it line by line.
    const bodies = new Map<string, string>();
    for (const r of await m.rows(`SELECT s.owner, s.name, s.text FROM all_source s WHERE s.type = 'TRIGGER' AND ${users('s.owner')} ORDER BY s.owner, s.name, s.line`)) {
        const id = `${str(r[0])}.${str(r[1])}`;
        bodies.set(id, (bodies.get(id) ?? '') + str(r[2]));
    }
    for (const r of await m.rows(
        `SELECT t.table_owner, t.table_name, t.owner, t.trigger_name FROM all_triggers t WHERE t.status = 'ENABLED' AND t.base_object_type IN ('TABLE', 'VIEW') AND ${users('t.table_owner')}`,
    )) m.of(r[0], r[1])?.triggers.push({ name: str(r[3]), sql: '', body: bodies.get(`${str(r[2])}.${str(r[3])}`) ?? '' });
}

/**
 * A column read as the SQL literal that writes it, or null for a type whose
 * values cannot be put back exactly. `c` is the column, quoted.
 */
export function sqlServerLiteral(c: string, type: string): string | null {
    const quoted = (value: string) => `'''' + ${value} + ''''`;
    const bytes = `CONVERT(varchar(max), CONVERT(varbinary(max), ${c}), 1)`;
    // A width-insensitive collation finds a full-width apostrophe where a plain one is asked for.
    const text = (value: string) => `N'N''' + REPLACE(${value} COLLATE Latin1_General_BIN2, N'''', N'''''') + N''''`;
    let value: string;
    if (type === 'sql_variant') return null;
    // As text, or rows with different scales in one VALUES list would be rounded to a common one.
    if (type === 'decimal' || type === 'numeric') value = quoted(`CONVERT(varchar(50), ${c})`);
    else if (type === 'money' || type === 'smallmoney') value = `CONVERT(varchar(50), ${c}, 2)`;
    else if (type === 'float' || type === 'real') value = `CONVERT(varchar(50), ${c}, 3)`;
    else if (isNumberType(type) || type === 'bit') value = `CONVERT(varchar(20), ${c})`;
    else if (isOldDateType(type)) value = quoted(`CONVERT(varchar(40), ${c}, 126)`);
    else if (/^(date|time|datetime2|datetimeoffset)$/.test(type)) value = quoted(`CONVERT(varchar(40), ${c}, 121)`);
    else if (type === 'uniqueidentifier') value = quoted(`CONVERT(char(36), ${c})`);
    else if (isBytesType(type)) value = bytes;
    else if (isClrType(type)) value = `'CONVERT(${type}, ' + ${bytes} + ')'`;
    else if (type === 'xml') value = text(`CONVERT(nvarchar(max), ${c}, 1)`);
    else if (/^(n?(var)?char|n?text|sysname|json|vector)$/.test(type)) value = text(`CONVERT(nvarchar(max), ${c})`);
    else return null;
    return `COALESCE(${value}, 'NULL')`;
}

/** The longest text of a column, in bytes, when its type says. */
function oracleBytesOf(type: string): number {
    const match = /\((\d+)( CHAR)?\)/i.exec(type);
    return match ? Number(match[1]) * (match[2] || /^N/i.test(type) ? 4 : 1) : 4000;
}

export function oracleLiteral(c: string, type: string): string | null {
    const kind = oracleKind(type);
    const quoted = (value: string, before = '', after = '') => `'${before.replace(/'/g, "''")}''' || ${value} || '''${after.replace(/'/g, "''")}'`;
    const doubled = (value: string) => `REPLACE(${value}, '''', '''''')`;
    const dated = (value: string, call: string, format: string) => quoted(`TO_CHAR(${value}, '${format}')`, `${call}(`, `, '${format}')`);
    /** Text that may be longer than a VARCHAR2 holds. NULL has to be of the same type. */
    const long = (value: string) => `CASE WHEN ${c} IS NULL THEN TO_CLOB('NULL') ELSE ${value} END`;
    const short = (value: string) => `CASE WHEN ${c} IS NULL THEN 'NULL' ELSE ${value} END`;
    switch (kind) {
        case 'number':
            return short(`TO_CHAR(${c}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`);
        case 'float': {
            // As bytes: a decimal would be close, and NaN has none.
            const of = /FLOAT/i.test(type) ? 'BINARY_FLOAT' : 'BINARY_DOUBLE';
            return short(quoted(`RAWTOHEX(UTL_RAW.CAST_FROM_${of}(${c}))`, `UTL_RAW.CAST_TO_${of}(HEXTORAW(`, '))'));
        }
        case 'text':
        case 'ntext': {
            const n = kind === 'ntext' ? 'N' : '';
            // Every quote in it may double, and what comes out must fit in 4,000 bytes.
            return oracleBytesOf(type) * 2 + 3 <= 4000 ? short(quoted(doubled(c), n)) : long(quoted(doubled(`TO_CLOB(${c})`), n));
        }
        case 'clob':
            return `CASE WHEN ${c} IS NULL THEN TO_CLOB('NULL') WHEN DBMS_LOB.GETLENGTH(${c}) = 0 THEN TO_CLOB('EMPTY_CLOB()') ELSE ${quoted(doubled(`TO_CLOB(${c})`), 'TO_CLOB(', ')')} END`;
        case 'json':
            return long(quoted(doubled(`JSON_SERIALIZE(${c} RETURNING CLOB)`)));
        case 'xml':
            return long(quoted(doubled(`XMLSERIALIZE(CONTENT ${c} AS CLOB)`), 'XMLTYPE(', ')'));
        case 'vector':
            return long(quoted(`FROM_VECTOR(${c} RETURNING CLOB)`, 'TO_VECTOR(', ')'));
        case 'date':
            return short(dated(c, 'TO_DATE', 'SYYYY-MM-DD HH24:MI:SS'));
        case 'timestamp':
            return short(dated(c, 'TO_TIMESTAMP', 'SYYYY-MM-DD HH24:MI:SS.FF9'));
        case 'timestamptz':
            // One is kept in the zone it was written with, by name; the other is a moment, shown in whichever zone.
            return /LOCAL/i.test(type)
                ? short(quoted(`TO_CHAR(SYS_EXTRACT_UTC(${c}), 'SYYYY-MM-DD HH24:MI:SS.FF9') || ' +00:00'`, 'TO_TIMESTAMP_TZ(', ", 'SYYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM')"))
                : short(dated(c, 'TO_TIMESTAMP_TZ', 'SYYYY-MM-DD HH24:MI:SS.FF9 TZR'));
        case 'interval':
            return short(quoted(`TO_CHAR(${c})`, /YEAR/i.test(type) ? 'TO_YMINTERVAL(' : 'TO_DSINTERVAL(', ')'));
        case 'raw':
            return oracleBytesOf(type) * 2 + 12 <= 4000 ? short(quoted(`RAWTOHEX(${c})`, 'HEXTORAW(', ')')) : long(quoted(`TO_CLOB(RAWTOHEX(${c}))`, 'HEXTORAW(', ')'));
        case 'blob': {
            // JSON is the one way Oracle's SQL spells out a long BLOB: ["CAFE..."].
            const json = `JSON_ARRAY(${c} RETURNING CLOB)`;
            return `CASE WHEN ${c} IS NULL THEN TO_CLOB('NULL') WHEN DBMS_LOB.GETLENGTH(${c}) = 0 THEN TO_CLOB('EMPTY_BLOB()') ELSE ${quoted(`SUBSTR(${json}, 3, DBMS_LOB.GETLENGTH(${c}) * 2)`, 'TO_BLOB(HEXTORAW(', '))')} END`;
        }
        case 'boolean':
            return `CASE WHEN ${c} IS NULL THEN 'NULL' WHEN ${c} THEN 'TRUE' ELSE 'FALSE' END`;
        case 'rowid':
            return short(quoted(`TO_CHAR(${c})`));
        default:
            return null;
    }
}

/** Whether an expression above gives a CLOB, which `=` does not take. */
export const isClobExpr = (expr: string): boolean => expr.includes('TO_CLOB(');
