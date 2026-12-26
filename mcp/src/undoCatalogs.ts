// SQL Server's and Oracle's part of Undo's picture of a database: their
// tables, keys, foreign keys and triggers, and each type read as the SQL that
// writes it. Checked value by value against the servers in the self-test.
//
// Only shapes come in from undoModel.ts, which calls this.

import { isBytesType, isClrType, isNumberType, isOldDateType } from '../../src/lib/db/mssqlTypes';
import { oracleKind, oracleTypeName } from '../../src/lib/db/oracleTypes';
import { textLiteral } from '../../src/lib/sqlDialect';
import type { ForeignKey, SchemaVersion, Table } from './undoModel';

/** Where a catalog's rows go. A table not added is left out of everything that names it. */
export interface ModelBuilder {
    rows(sql: string): Promise<unknown[][]>;
    add(schema: string, bare: string, kind: Table['kind'], visible: boolean, body?: string): Table;
    of(schema: unknown, bare: unknown): Table | undefined;
    key(table: Table | undefined, index: string, column: string, primary?: boolean): void;
    fk(child: Table | undefined, name: string, parent: Table | undefined, column: string, ref: string, acts: boolean, deletes: boolean): ForeignKey | null;
    alias(name: string, schema: unknown, bare: unknown): void;
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const yes = (v: unknown) => v === true || v === 'YES' || v === 'Y' || Number(v) === 1;

/**
 * Every table, view, trigger and foreign key with when it was last changed, as
 * one value. Making, altering, renaming, switching off or dropping any of them,
 * a column or an index changes it, and so does USE. Writing rows does not.
 */
const SCHEMA_VERSION = "SELECT CONCAT(DB_ID(), ' ', SCHEMA_ID(), ' ', COUNT(*), ' ', CONVERT(nvarchar(30), MAX(modify_date), 121), ' ', CHECKSUM_AGG(CHECKSUM(object_id, modify_date))) FROM sys.objects WHERE is_ms_shipped = 0";

export async function sqlServerModel(m: ModelBuilder): Promise<SchemaVersion> {
    const mine = 'o.is_ms_shipped = 0';
    const version: SchemaVersion = { sql: SCHEMA_VERSION, was: str((await m.rows(SCHEMA_VERSION))[0]?.[0]) };
    // At once: on the pool, each has a connection of its own. A bare name is looked for in the user's own schema, then in dbo.
    const [objects, columns, keys, foreign, triggers] = await Promise.all([
        m.rows(`SELECT s.name, o.name, o.type, CASE WHEN s.name IN (SCHEMA_NAME(), N'dbo') THEN 1 ELSE 0 END, OBJECT_DEFINITION(o.object_id)
         FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE o.type IN ('U', 'V') AND ${mine}
         ORDER BY CASE WHEN s.name = SCHEMA_NAME() THEN 0 ELSE 1 END, o.object_id`),
        m.rows(`SELECT s.name, o.name, c.name, CASE WHEN t.is_assembly_type = 1 THEN t.name ELSE COALESCE(TYPE_NAME(c.system_type_id), t.name) END,
                CASE WHEN c.is_computed = 1 OR c.generated_always_type > 0 OR TYPE_NAME(c.system_type_id) = 'timestamp' THEN 1 ELSE 0 END, c.is_identity
         FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id JOIN sys.types t ON t.user_type_id = c.user_type_id
         WHERE o.type IN ('U', 'V') AND ${mine} ORDER BY c.object_id, c.column_id`),
        m.rows(`SELECT s.name, o.name, i.name, COL_NAME(k.object_id, k.column_id), i.is_primary_key
         FROM sys.indexes i JOIN sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE i.is_unique = 1 AND i.has_filter = 0 AND i.is_disabled = 0 AND k.key_ordinal > 0 AND o.type = 'U' AND ${mine} ORDER BY i.is_primary_key DESC, i.object_id, i.index_id, k.key_ordinal`),
        m.rows(`SELECT OBJECT_SCHEMA_NAME(f.parent_object_id), OBJECT_NAME(f.parent_object_id), f.name, OBJECT_SCHEMA_NAME(f.referenced_object_id), OBJECT_NAME(f.referenced_object_id),
                COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id), f.delete_referential_action + f.update_referential_action, f.delete_referential_action
         FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY f.object_id, k.constraint_column_id`),
        m.rows(`SELECT s.name, o.name, t.name, OBJECT_DEFINITION(t.object_id) FROM sys.triggers t JOIN sys.objects o ON o.object_id = t.parent_id JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE t.is_disabled = 0 AND t.is_ms_shipped = 0`),
    ]);
    for (const r of objects) m.add(str(r[0]), str(r[1]), str(r[2]).trim() === 'V' ? 'view' : 'table', yes(r[3]), str(r[4]));
    for (const r of columns) {
        const table = m.of(r[0], r[1]);
        table?.columns.push({ name: str(r[2]), type: str(r[3]), generated: yes(r[4]) });
        if (table && yes(r[5])) table.identity = str(r[2]);
    }
    for (const r of keys) m.key(m.of(r[0], r[1]), str(r[2]), str(r[3]), yes(r[4]));
    for (const r of foreign) m.fk(m.of(r[0], r[1]), str(r[2]), m.of(r[3], r[4]), str(r[5]), str(r[6]), Number(r[7]) > 0, Number(r[8]) === 1);
    for (const r of triggers) m.of(r[0], r[1])?.triggers.push({ name: str(r[2]), sql: '', body: str(r[3]) });
    return version;
}

/** What Oracle's dictionary has about keys and indexes. Joined here: its views join slowly, the first time for seconds. */
export async function oracleKeys(rows: ModelBuilder['rows'], owners: string) {
    const lists = (found: unknown[][]) => {
        const out = new Map<string, string[]>();
        for (const r of found) out.set(`${str(r[0])}.${str(r[1])}`, [...(out.get(`${str(r[0])}.${str(r[1])}`) ?? []), str(r[2])]);
        return (owner: unknown, name: unknown) => out.get(`${str(owner)}.${str(name)}`) ?? [];
    };
    const [constraints, columns, indexes, indexed] = await Promise.all([
        rows(`SELECT c.owner, c.table_name, c.constraint_name, c.constraint_type, c.r_owner, c.r_constraint_name, c.delete_rule, c.status, c.index_name, c.generated, c.search_condition_vc
              FROM all_constraints c WHERE ${owners.replace(/@/g, 'c.owner')} AND c.constraint_type IN ('P', 'U', 'R', 'C') AND c.table_name NOT LIKE 'BIN$%'`),
        rows(`SELECT k.owner, k.constraint_name, k.column_name FROM all_cons_columns k WHERE ${owners.replace(/@/g, 'k.owner')} ORDER BY k.owner, k.constraint_name, k.position`),
        rows(`SELECT i.table_owner, i.table_name, i.owner, i.index_name, i.uniqueness, i.index_type FROM all_indexes i WHERE ${owners.replace(/@/g, 'i.table_owner')} AND i.table_name NOT LIKE 'BIN$%'`),
        rows(`SELECT k.index_owner, k.index_name, k.column_name FROM all_ind_columns k WHERE ${owners.replace(/@/g, 'k.table_owner')} ORDER BY k.index_owner, k.index_name, k.column_position`),
    ]);
    const names = lists(columns);
    const all = constraints.map((r) => ({
        owner: str(r[0]), table: str(r[1]), name: str(r[2]), type: str(r[3]), parentOwner: str(r[4]), parentKey: str(r[5]), deleteRule: str(r[6]), enabled: str(r[7]) === 'ENABLED', index: str(r[8]),
        madeUp: str(r[9]) === 'GENERATED NAME', condition: str(r[10]), columns: names(r[0], r[2]),
    }));
    const byName = new Map(all.map((c) => [`${c.owner}.${c.name}`, c]));
    return {
        constraints: all.map((c) => ({ ...c, parent: byName.get(`${c.parentOwner}.${c.parentKey}`) })),
        indexes: indexes.map((r) => ({ owner: str(r[0]), table: str(r[1]), schema: str(r[2]), name: str(r[3]), unique: str(r[4]) === 'UNIQUE', type: str(r[5]), columns: lists(indexed)(r[2], r[3]) })),
    };
}

/** A line of code from the catalog. Oracle leaves a NUL at the end of a trigger it has renamed, which it then refuses to read back. */
export const sourceLine = (text: unknown): string => str(text).replace(/\0/g, '');

/**
 * A table's time moves with its columns and keys, and with every trigger on it
 * that is made, replaced, switched on or off, or dropped, whoever owns it. It
 * has no fractions: a change right after one in the same second would not show.
 */
async function oracleVersion(rows: ModelBuilder['rows'], users: string): Promise<SchemaVersion> {
    const sql = `SELECT COUNT(*) || ' ' || SUM(o.object_id) || ' ' || SUM(ROUND((o.last_ddl_time - DATE '2000-01-01') * 86400)) || ' ' || SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'),
                        CASE WHEN MAX(o.last_ddl_time) > SYSDATE - 2 / 86400 THEN 1 ELSE 0 END, TO_CHAR(SYSDATE, 'YYYYMMDDHH24MISS')
                 FROM all_objects o WHERE ${users.replace('@', 'o.owner')} AND o.object_type IN ('TABLE', 'VIEW', 'SYNONYM')`;
    const [[value, fresh, now]] = await rows(sql);
    return { sql, was: yes(fresh) ? null : str(value), at: str(now) };
}

/** Oracle: whether any of these was changed after `at`, even if it is now as it was. */
export async function changedSince(rows: ModelBuilder['rows'], at: string, tables: Pick<Table, 'schema' | 'bare'>[]): Promise<boolean> {
    for (let i = 0; i < tables.length; i += 500) {
        const names = tables.slice(i, i + 500).map((t) => `(${textLiteral(t.schema, 'oracle')}, ${textLiteral(t.bare, 'oracle')})`).join(', ');
        const [[changed]] = await rows(`SELECT COUNT(*) FROM all_objects o WHERE (o.owner, o.object_name) IN (${names}) AND o.object_type IN ('TABLE', 'VIEW') AND o.last_ddl_time >= TO_DATE('${at}', 'YYYYMMDDHH24MISS')`);
        if (Number(changed)) return true;
    }
    return false;
}

export async function oracleModel(m: ModelBuilder): Promise<SchemaVersion> {
    // The schemas people made. Oracle's own hold thousands of tables nobody's statement means.
    // Named one by one: as a query inside each of these it takes a second a time.
    const [schemas, [[current, charset]]] = await Promise.all([
        m.rows("SELECT u.username FROM all_users u WHERE u.oracle_maintained = 'N' ORDER BY u.username"),
        m.rows("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), p.value FROM nls_database_parameters p WHERE p.parameter = 'NLS_CHARACTERSET'"),
    ]);
    const own = textLiteral(str(current), 'oracle');
    const users = `(@ IN (${[...new Set([str(current), ...schemas.map((r) => str(r[0]))])].slice(0, 999).map((name) => textLiteral(name, 'oracle')).join(', ')}))`;
    const of = (column: string) => users.replace('@', column);
    const version = await oracleVersion(m.rows, users);
    const [tables, copies, views, synonyms, columns, identities, keys, source, triggers] = await Promise.all([
        m.rows(`SELECT t.owner, t.table_name FROM all_tables t WHERE ${of('t.owner')} AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')`),
        m.rows(`SELECT v.owner, v.mview_name FROM all_mviews v WHERE ${of('v.owner')}`),
        m.rows(`SELECT v.owner, v.view_name, v.text_vc FROM all_views v WHERE ${of('v.owner')}`),
        m.rows(`SELECT s.synonym_name, s.table_owner, s.table_name, s.owner FROM all_synonyms s WHERE ${of('s.table_owner')} AND s.owner IN (${own}, 'PUBLIC') AND s.db_link IS NULL`),
        m.rows(`SELECT c.owner, c.table_name, c.column_name, c.data_type, c.data_type_owner, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.virtual_column
                FROM all_tab_cols c WHERE ${of('c.owner')} AND c.hidden_column = 'NO' AND c.table_name NOT LIKE 'BIN$%' ORDER BY c.owner, c.table_name, c.column_id`),
        // Only GENERATED ALWAYS refuses a value of one's own.
        m.rows(`SELECT i.owner, i.table_name, i.column_name FROM all_tab_identity_cols i WHERE ${of('i.owner')} AND i.generation_type = 'ALWAYS'`),
        oracleKeys(m.rows, users),
        // The body itself is a LONG, which no expression takes; the source has it line by line.
        m.rows(`SELECT s.owner, s.name, s.text FROM all_source s WHERE ${of('s.owner')} AND s.type = 'TRIGGER' ORDER BY s.owner, s.name, s.line`),
        m.rows(`SELECT t.table_owner, t.table_name, t.owner, t.trigger_name FROM all_triggers t WHERE ${of('t.table_owner')} AND t.status = 'ENABLED' AND t.base_object_type IN ('TABLE', 'VIEW')`),
    ]);
    const copied = new Set(copies.map((r) => `${str(r[0])}.${str(r[1])}`));
    const visible = (owner: unknown) => str(owner) === str(current);
    for (const r of tables) m.add(str(r[0]), str(r[1]), copied.has(`${str(r[0])}.${str(r[1])}`) ? 'view' : 'table', visible(r[0]));
    for (const r of views) m.add(str(r[0]), str(r[1]), 'view', visible(r[0]), str(r[2]));
    for (const mine of [true, false]) for (const r of synonyms) if (visible(r[3]) === mine) m.alias(str(r[0]), r[1], r[2]);
    for (const r of columns) {
        const type = oracleTypeName({
            type: str(r[3]), owner: str(r[4]), length: Number(r[5] ?? 0), chars: Number(r[6] ?? 0), charUsed: str(r[7]),
            precision: r[8] === null ? null : Number(r[8]), scale: r[9] === null ? null : Number(r[9]),
        });
        // Every statement is sent in the database's own characters, so there national ones would be lost on the way back.
        const national = /^(NCHAR|NVARCHAR2|NCLOB)/.test(type) && !/UTF/.test(str(charset));
        // An XML column is stored apart, which the catalog calls virtual. It can be written.
        m.of(r[0], r[1])?.columns.push({ name: str(r[2]), type: national ? `national text in a ${str(charset)} database` : type, generated: yes(r[10]) && !['xml', 'other'].includes(oracleKind(type)) });
    }
    for (const r of identities) {
        const table = m.of(r[0], r[1]);
        if (table) table.identity = str(r[2]);
    }
    const keyed = new Set<string>();
    for (const type of ['P', 'U']) {
        for (const c of keys.constraints) {
            if (c.type !== type) continue;
            keyed.add(`${c.owner}.${c.index}`);
            if (c.enabled) for (const column of c.columns) m.key(m.of(c.owner, c.table), c.name, column, type === 'P');
        }
    }
    for (const i of keys.indexes) {
        if (i.unique && i.type === 'NORMAL' && !keyed.has(`${i.owner}.${i.name}`)) for (const column of i.columns) m.key(m.of(i.owner, i.table), `index ${i.name}`, column);
    }
    for (const c of keys.constraints) {
        if (c.type !== 'R' || !c.parent) continue;
        for (const [i, column] of c.columns.entries()) m.fk(m.of(c.owner, c.table), c.name, m.of(c.parent.owner, c.parent.table), column, c.parent.columns[i], /CASCADE|SET/i.test(c.deleteRule), /CASCADE/i.test(c.deleteRule));
    }
    const bodies = new Map<string, string>();
    for (const r of source) {
        const id = `${str(r[0])}.${str(r[1])}`;
        bodies.set(id, (bodies.get(id) ?? '') + sourceLine(r[2]));
    }
    for (const r of triggers) m.of(r[0], r[1])?.triggers.push({ name: str(r[3]), sql: '', body: bodies.get(`${str(r[2])}.${str(r[3])}`) ?? '' });
    return version;
}

/**
 * A column read as the SQL literal that writes it, or null for a type whose
 * values cannot be put back exactly. `c` is the column, quoted.
 */
export function sqlServerLiteral(c: string, type: string): string | null {
    const quoted = (value: string) => `'''' + ${value} + ''''`;
    // Style 1 writes the 0x itself, but not for a value of no bytes.
    const bytes = `'0x' + CONVERT(varchar(max), CONVERT(varbinary(max), ${c}), 2)`;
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
    const short = (value: string, none = "'NULL'") => `CASE WHEN ${c} IS NULL THEN ${none} ELSE ${value} END`;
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
            return oracleBytesOf(type) * 2 + 3 <= 4000 ? short(quoted(doubled(c), n), `${n}'NULL'`) : long(quoted(doubled(`TO_CLOB(${c})`), n));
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
