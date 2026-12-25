// Undo for CREATE, ALTER, DROP and the like on SQL Server and Oracle, and for
// code of its own (EXEC, a PL/SQL block), which may write to any table.
//
// The catalog is read before and after: every object with the statement that
// makes it and the one that takes it away, and every column. What differs is
// what Undo reverses. SQL Server keeps an object's and a column's number
// through a rename, and does all of it in one transaction. Oracle commits each
// step, knows columns by name only, and keeps dropped tables in a recycle bin,
// from where they come back whole however large they are.

import { mssqlTypeName, withoutOuterBrackets } from '../../src/lib/db/mssqlTypes';
import { oracleTypeName } from '../../src/lib/db/oracleTypes';
import { isPlsql } from '../../src/lib/plsql';
import type { StatementClassification } from '../../src/lib/sqlClassifier';
import { textLiteral } from '../../src/lib/sqlDialect';
import { tokenize, type SqlToken } from '../../src/lib/sqlTokenizer';
import { answerOf, diffRows, isEmpty, quoteName, written, type Row, type SchemaChange } from '../../src/lib/undoChange';
import { withBytesHint } from '../../src/lib/db/sqlLiteral';
import {
    allRows, CannotUndo, insertAll, literalExpr, loadModel, mentioned, reach, rowsGuard, shapeOf, sqlName, str, summarise, yes,
    type Image, type ImageSource, type Model, type Table,
} from './undoModel';

// --- which statements ------------------------------------------------------------------

const tokensOf = (s: StatementClassification) => tokenize(s.sql, s.dialect ?? 'mssql');
const isRename = (s: StatementClassification) => s.dialect === 'mssql' && /^\s*EXEC(UTE)?\s+(sys\s*\.\s*)?sp_rename\b/i.test(s.sql);

/** The verb whose INTO this is, in the same brackets. */
const intoOf = (tokens: SqlToken[], i: number) =>
    tokens.slice(0, i).reverse().find((x) => x.depth === tokens[i].depth && ['OUTPUT', 'INSERT', 'MERGE', 'SELECT', 'FETCH'].includes(x.value))?.value;

/** Whether it makes, changes or drops an object. */
export function changesSchema(s: StatementClassification): boolean {
    if (isRename(s)) return true;
    const tokens = tokensOf(s);
    if (s.dialect === 'oracle') return ['CREATE', 'ALTER', 'DROP', 'RENAME', 'FLASHBACK', 'PURGE'].includes(tokens[0]?.value);
    // They are reserved words, and may follow an IF or a DECLARE.
    return tokens.some((t, i) => t.kind === 'word' && (['CREATE', 'ALTER', 'DROP'].includes(t.value) || (t.value === 'INTO' && intoOf(tokens, i) === 'SELECT' && !/^[@#]/.test(tokens[i + 1]?.value ?? ''))));
}

/** Whether it runs code LiteDB does not see: that may write to any table. */
export function runsCode(s: StatementClassification): boolean {
    if (isRename(s)) return false;
    const tokens = tokensOf(s);
    if (s.dialect === 'oracle') return isPlsql(tokens) && !['CREATE', 'ALTER'].includes(tokens[0]?.value) ? true : ['CALL', 'EXEC', 'EXECUTE'].includes(tokens[0]?.value);
    // What a procedure being made runs, it does not run now.
    if (['CREATE', 'ALTER'].includes(tokens[0]?.value)) return false;
    return tokens.some((t, i) => t.kind === 'word' && (t.value === 'EXEC' || t.value === 'EXECUTE') && tokens[i + 1]?.value !== 'AS');
}

/** Statements that change neither rows nor objects. */
const LEAVE_NOTHING = new Set(['COMMIT', 'ROLLBACK', 'SAVEPOINT', 'SET', 'LOCK', 'ANALYZE', 'EXPLAIN', 'DBCC', 'CHECKPOINT']);
export const leavesNothingOnServer = (s: StatementClassification): boolean =>
    s.kind === 'read' || s.kind === 'session' || (s.kind !== 'unknown' && (LEAVE_NOTHING.has(s.verb) || (s.verb === 'UPDATE' && s.kind === 'ddl')));

// --- the catalog -------------------------------------------------------------------------

interface Column {
    /** What finds it again after the change: its number, or its name in Oracle. */
    id: string;
    name: string;
    type: string;
    notNull: boolean;
    def: string;
    /** SQL Server: the name of the constraint a default is. */
    defName: string;
    /** `IDENTITY(1,1)`, `GENERATED ALWAYS AS IDENTITY`. */
    identity: string;
    /** The expression of a computed column. */
    computed: string;
}

type Kind = 'schema' | 'sequence' | 'type' | 'synonym' | 'table' | 'constraint' | 'index' | 'view' | 'function' | 'procedure' | 'package' | 'package body' | 'trigger' | 'materialized view';

interface Thing {
    kind: Kind;
    id: string;
    /** Schema and name, as they are. */
    schema: string;
    bare: string;
    /** The table's id, when it hangs on one. */
    owner: string;
    /** The whole statement that makes it. Empty where it cannot be told. */
    def: string;
    drop: string;
    /** Columns a constraint or index is on. */
    columns: string[];
    /** Set where one of its kind says more: PRIMARY KEY, FOREIGN KEY. */
    sort: string;
}

interface Look {
    things: Map<string, Thing>;
    columns: Map<string, Column[]>;
    model: Model;
    rows: Map<string, Row[]>;
    /** Why a table's rows are not in `rows`. */
    unsaved: Map<string, string>;
    /** Oracle: dropped tables and what hung on them, as the recycle bin names them. */
    bin: { name: string; original: string; type: string; base: string; restorable: boolean }[];
}

type Read = (sql: string) => Promise<unknown[][]>;
type Named = Pick<Thing, 'schema' | 'bare'>;
type Dialect = 'mssql' | 'oracle';

const full = (dialect: Dialect, t: Named) => `${quoteName(t.schema, dialect)}.${quoteName(t.bare, dialect)}`;

async function sqlServerThings(read: Read): Promise<Pick<Look, 'things' | 'columns'>> {
    const d = 'mssql';
    const things = new Map<string, Thing>();
    const columns = new Map<string, Column[]>();
    const n = (name: unknown) => quoteName(str(name), d);
    const add = (thing: Partial<Thing> & Pick<Thing, 'kind' | 'id' | 'schema' | 'bare'>): Thing => {
        const whole: Thing = { owner: '', def: '', drop: `DROP ${thing.kind.toUpperCase()} ${full(d, thing)}`, columns: [], sort: '', ...thing };
        things.set(`${whole.kind === 'schema' ? 'schema ' : whole.kind === 'type' ? 'type ' : ''}${whole.id}`, whole);
        return whole;
    };
    for (const r of await read("SELECT schema_id, name FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 OR name = 'dbo'")) {
        add({ kind: 'schema', id: str(r[0]), schema: '', bare: str(r[1]), def: `CREATE SCHEMA ${n(r[1])}`, drop: `DROP SCHEMA ${n(r[1])}` });
    }
    const KINDS: Record<string, Kind> = { U: 'table', V: 'view', P: 'procedure', FN: 'function', IF: 'function', TF: 'function', TR: 'trigger', SN: 'synonym', SO: 'sequence' };
    for (const r of await read(
        `SELECT o.object_id, o.type, s.name, o.name, o.parent_object_id, OBJECT_DEFINITION(o.object_id), COALESCE(y.base_object_name, ''),
                CASE WHEN q.object_id IS NULL THEN '' ELSE 'AS ' + TYPE_NAME(q.user_type_id) + ' START WITH ' + CONVERT(varchar(40), COALESCE(q.current_value, q.start_value)) + ' INCREMENT BY ' + CONVERT(varchar(40), q.increment)
                    + ' MINVALUE ' + CONVERT(varchar(40), q.minimum_value) + ' MAXVALUE ' + CONVERT(varchar(40), q.maximum_value) + CASE WHEN q.is_cycling = 1 THEN ' CYCLE' ELSE '' END END
         FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id LEFT JOIN sys.synonyms y ON y.object_id = o.object_id LEFT JOIN sys.sequences q ON q.object_id = o.object_id
         WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF', 'TR', 'SN', 'SO')`,
    )) {
        const kind = KINDS[str(r[1]).trim()];
        const at = { schema: str(r[2]), bare: str(r[3]) };
        const def = kind === 'synonym' ? `CREATE SYNONYM ${full(d, at)} FOR ${str(r[6])}` : kind === 'sequence' ? `CREATE SEQUENCE ${full(d, at)} ${str(r[7])}` : str(r[5]);
        add({ kind, id: str(r[0]), ...at, owner: kind === 'trigger' ? str(r[4]) : '', def });
    }
    const table = (id: unknown) => things.get(str(id));
    for (const r of await read(
        `SELECT c.object_id, c.column_id, c.name, t.name, t.is_user_defined, SCHEMA_NAME(t.schema_id), t.is_assembly_type, c.max_length, c.precision, c.scale, c.is_nullable,
                x.definition, x.name, CASE WHEN c.is_identity = 1 THEN 'IDENTITY(' + CONVERT(varchar(40), i.seed_value) + ',' + CONVERT(varchar(40), i.increment_value) + ')' ELSE '' END,
                k.definition + CASE WHEN k.is_persisted = 1 THEN ' PERSISTED' ELSE '' END,
                CASE WHEN c.collation_name <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')) THEN ' COLLATE ' + c.collation_name ELSE '' END
         FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id JOIN sys.types t ON t.user_type_id = c.user_type_id
         LEFT JOIN sys.default_constraints x ON x.object_id = c.default_object_id LEFT JOIN sys.identity_columns i ON i.object_id = c.object_id AND i.column_id = c.column_id
         LEFT JOIN sys.computed_columns k ON k.object_id = c.object_id AND k.column_id = c.column_id
         WHERE o.is_ms_shipped = 0 ORDER BY c.object_id, c.column_id`,
    )) {
        const own = yes(r[4]) && !yes(r[6]);
        const type = own ? `${n(r[5])}.${n(r[3])}` : mssqlTypeName(str(r[3]), Number(r[7]), Number(r[8]), Number(r[9]));
        const list = columns.get(str(r[0])) ?? [];
        list.push({ id: str(r[1]), name: str(r[2]), type: type + str(r[15]), notNull: !yes(r[10]), def: str(r[11]), defName: str(r[12]), identity: str(r[13]), computed: str(r[14]) });
        columns.set(str(r[0]), list);
    }
    const named = new Map<string, { thing: Thing; keys: string[]; included: string[]; head: string; tail: string }>();
    for (const r of await read(
        `SELECT i.object_id, i.index_id, i.name, i.type_desc, i.is_unique, i.is_primary_key, i.is_unique_constraint, COALESCE(i.filter_definition, ''), COL_NAME(k.object_id, k.column_id), k.is_descending_key, k.is_included_column
         FROM sys.indexes i JOIN sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id JOIN sys.tables o ON o.object_id = i.object_id
         WHERE i.type > 0 AND i.is_hypothetical = 0 AND o.is_ms_shipped = 0 ORDER BY i.object_id, i.index_id, k.is_included_column, k.key_ordinal, k.index_column_id`,
    )) {
        const on = table(r[0]);
        if (!on) continue;
        const constraint = yes(r[5]) || yes(r[6]);
        const id = `${str(r[0])} index ${str(r[1])}`;
        let entry = named.get(id);
        if (!entry) {
            const kind = str(r[3]);
            const plain = kind === 'CLUSTERED' || kind === 'NONCLUSTERED';
            const thing = add({
                kind: constraint ? 'constraint' : 'index', id, schema: on.schema, bare: str(r[2]), owner: str(r[0]), sort: yes(r[5]) ? 'PRIMARY KEY' : yes(r[6]) ? 'UNIQUE' : '',
                drop: constraint ? `ALTER TABLE ${full(d, on)} DROP CONSTRAINT ${n(r[2])}` : `DROP INDEX ${n(r[2])} ON ${full(d, on)}`,
            });
            const head = constraint
                ? `ALTER TABLE ${full(d, on)} ADD CONSTRAINT ${n(r[2])} ${yes(r[5]) ? 'PRIMARY KEY' : 'UNIQUE'} ${kind}`
                : `CREATE ${yes(r[4]) ? 'UNIQUE ' : ''}${kind} INDEX ${n(r[2])} ON ${full(d, on)}`;
            entry = { thing, keys: [], included: [], head: plain ? head : '', tail: str(r[7]) ? ` WHERE ${str(r[7])}` : '' };
            named.set(id, entry);
        }
        entry.thing.columns.push(str(r[8]));
        (yes(r[10]) ? entry.included : entry.keys).push(`${n(r[8])}${yes(r[9]) ? ' DESC' : ''}`);
    }
    for (const { thing, keys, included, head, tail } of named.values()) {
        // An XML, spatial or columnstore index has more to it than its columns.
        if (head) thing.def = `${head} (${keys.join(', ')})${included.length ? ` INCLUDE (${included.join(', ')})` : ''}${tail}`;
    }
    for (const r of await read('SELECT c.object_id, c.parent_object_id, c.name, c.definition, c.is_not_trusted FROM sys.check_constraints c WHERE c.is_ms_shipped = 0')) {
        const on = table(r[1]);
        if (!on) continue;
        const def = `ALTER TABLE ${full(d, on)} WITH ${yes(r[4]) ? 'NOCHECK' : 'CHECK'} ADD CONSTRAINT ${n(r[2])} CHECK ${str(r[3])}`;
        const uses = (columns.get(str(r[1])) ?? []).map((c) => c.name).filter((c) => str(r[3]).includes(n(c)));
        add({ kind: 'constraint', id: str(r[0]), schema: on.schema, bare: str(r[2]), owner: str(r[1]), sort: 'CHECK', def, drop: `ALTER TABLE ${full(d, on)} DROP CONSTRAINT ${n(r[2])}`, columns: uses });
    }
    const keys = new Map<string, { thing: Thing; from: string[]; to: string[]; on: Thing; parent: Named; rules: string }>();
    for (const r of await read(
        `SELECT f.object_id, f.parent_object_id, f.name, OBJECT_SCHEMA_NAME(f.referenced_object_id), OBJECT_NAME(f.referenced_object_id), COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id),
                f.delete_referential_action_desc, f.update_referential_action_desc
         FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY f.object_id, k.constraint_column_id`,
    )) {
        const on = table(r[1]);
        if (!on) continue;
        let entry = keys.get(str(r[0]));
        if (!entry) {
            const thing = add({ kind: 'constraint', id: str(r[0]), schema: on.schema, bare: str(r[2]), owner: str(r[1]), sort: 'FOREIGN KEY', drop: `ALTER TABLE ${full(d, on)} DROP CONSTRAINT ${n(r[2])}` });
            const rule = (event: string, action: unknown) => (str(action) === 'NO_ACTION' ? '' : ` ON ${event} ${str(action).replace(/_/g, ' ')}`);
            entry = { thing, from: [], to: [], on, parent: { schema: str(r[3]), bare: str(r[4]) }, rules: rule('DELETE', r[7]) + rule('UPDATE', r[8]) };
            keys.set(str(r[0]), entry);
        }
        entry.from.push(n(r[5]));
        entry.to.push(n(r[6]));
        entry.thing.columns.push(str(r[5]));
    }
    for (const { thing, from, to, on, parent, rules } of keys.values()) {
        thing.def = `ALTER TABLE ${full(d, on)} ADD CONSTRAINT ${n(thing.bare)} FOREIGN KEY (${from.join(', ')}) REFERENCES ${full(d, parent)} (${to.join(', ')})${rules}`;
    }
    return { things, columns };
}

async function oracleThings(read: Read, words: Set<string>): Promise<Pick<Look, 'things' | 'columns' | 'bin'>> {
    const d = 'oracle';
    const things = new Map<string, Thing>();
    const columns = new Map<string, Column[]>();
    const owner = str((await read("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM dual"))[0]?.[0]);
    const mine = `owner = ${textLiteral(owner, d)}`;
    const n = (name: unknown) => quoteName(str(name), d);
    const ids = new Map<string, string>();
    const KINDS: Record<string, Kind> = {
        TABLE: 'table', VIEW: 'view', INDEX: 'index', SEQUENCE: 'sequence', SYNONYM: 'synonym', TRIGGER: 'trigger', FUNCTION: 'function', PROCEDURE: 'procedure', PACKAGE: 'package', 'PACKAGE BODY': 'package body', TYPE: 'type',
        'MATERIALIZED VIEW': 'materialized view',
    };
    for (const r of await read(
        `SELECT o.object_id, o.object_type, o.object_name FROM all_objects o WHERE o.${mine} AND o.generated = 'N' AND o.secondary = 'N' AND o.object_name NOT LIKE 'BIN$%'
           AND o.object_type IN (${Object.keys(KINDS).map((k) => `'${k}'`).join(', ')})`,
    )) {
        const kind = KINDS[str(r[1])];
        const bare = str(r[2]);
        const thing: Thing = { kind, id: str(r[0]), schema: owner, bare, owner: '', def: '', drop: `DROP ${kind.toUpperCase()} ${full(d, { schema: owner, bare })}`, columns: [], sort: '' };
        things.set(thing.id, thing);
        ids.set(`${kind} ${bare}`, thing.id);
    }
    const find = (kind: Kind, name: unknown) => things.get(ids.get(`${kind} ${str(name)}`) ?? '');
    // Definitions only of what the statement names: reading them all would take seconds in a schema of any size.
    const wanted = (t: Thing) => words.has(t.bare.toLowerCase()) || (t.owner !== '' && words.has(things.get(t.owner)?.bare.toLowerCase() ?? ''));

    for (const r of await read(
        `SELECT c.table_name, c.column_name, c.data_type, c.data_type_owner, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.nullable, c.data_default, c.virtual_column, i.generation_type
         FROM all_tab_cols c LEFT JOIN all_tab_identity_cols i ON i.owner = c.owner AND i.table_name = c.table_name AND i.column_name = c.column_name
         WHERE c.${mine} AND c.hidden_column = 'NO' AND c.table_name NOT LIKE 'BIN$%' ORDER BY c.table_name, c.column_id`,
    )) {
        const on = find('table', r[0]);
        if (!on) continue;
        const type = oracleTypeName({
            type: str(r[2]), owner: str(r[3]), length: Number(r[4] ?? 0), chars: Number(r[5] ?? 0), charUsed: str(r[6]),
            precision: r[7] === null ? null : Number(r[7]), scale: r[8] === null ? null : Number(r[8]),
        });
        const identity = str(r[12]) ? `GENERATED ${str(r[12])} AS IDENTITY` : '';
        const virtual = yes(r[11]) || str(r[11]) === 'YES';
        const written_ = str(r[10]).trim();
        const list = columns.get(on.id) ?? [];
        list.push({ id: str(r[1]), name: str(r[1]), type, notNull: str(r[9]) === 'N', def: identity || virtual ? '' : written_, defName: '', identity, computed: virtual && !/XMLTYPE$/.test(type) ? written_ : '' });
        columns.set(on.id, list);
    }
    const keyed = new Map<string, { thing: Thing; row: unknown[]; columns: string[]; refs: string[] }>();
    for (const r of await read(
        `SELECT c.constraint_name, c.table_name, c.constraint_type, c.search_condition_vc, c.generated, c.delete_rule, p.owner, p.table_name, a.column_name, b.column_name, c.index_name, c.status
         FROM all_constraints c JOIN all_cons_columns a ON a.owner = c.owner AND a.constraint_name = c.constraint_name
         LEFT JOIN all_constraints p ON p.owner = c.r_owner AND p.constraint_name = c.r_constraint_name LEFT JOIN all_cons_columns b ON b.owner = p.owner AND b.constraint_name = p.constraint_name AND b.position = a.position
         WHERE c.${mine} AND c.constraint_type IN ('P', 'U', 'R', 'C') AND c.table_name NOT LIKE 'BIN$%' ORDER BY c.constraint_name, a.position`,
    )) {
        const on = find('table', r[1]);
        // NOT NULL is a check of the server's own; the column says it already.
        if (!on || (str(r[2]) === 'C' && /^"[^"]+" IS NOT NULL$/.test(str(r[3])))) continue;
        let entry = keyed.get(str(r[0]));
        if (!entry) {
            const sort = { P: 'PRIMARY KEY', U: 'UNIQUE', R: 'FOREIGN KEY', C: 'CHECK' }[str(r[2])] ?? '';
            const thing: Thing = { kind: 'constraint', id: `constraint ${str(r[0])}`, schema: owner, bare: str(r[0]), owner: on.id, def: '', drop: `ALTER TABLE ${full(d, on)} DROP CONSTRAINT ${n(r[0])}`, columns: [], sort };
            entry = { thing, row: r, columns: [], refs: [] };
            keyed.set(str(r[0]), entry);
            things.set(thing.id, thing);
        }
        entry.columns.push(str(r[8]));
        entry.refs.push(str(r[9]));
    }
    const backing = new Set<string>();
    for (const { thing, row, columns: from, refs } of keyed.values()) {
        const on = things.get(thing.owner) as Thing;
        const list = from.map(n).join(', ');
        const parent = { schema: str(row[6]), bare: str(row[7]) };
        const body =
            thing.sort === 'CHECK' ? `CHECK (${str(row[3])})`
            : thing.sort === 'FOREIGN KEY' ? `FOREIGN KEY (${list}) REFERENCES ${full(d, parent)} (${refs.map(n).join(', ')})${/CASCADE|SET/.test(str(row[5])) ? ` ON DELETE ${str(row[5])}` : ''}`
            : `${thing.sort} (${list})`;
        // A name Oracle made up is free again for it to make another.
        const name = str(row[4]) === 'GENERATED NAME' ? '' : `CONSTRAINT ${n(thing.bare)} `;
        thing.columns = from;
        thing.def = `ALTER TABLE ${full(d, on)} ADD ${name}${body}${str(row[11]) === 'DISABLED' ? ' DISABLE' : ''}`;
        if (row[10] && thing.sort !== 'FOREIGN KEY') backing.add(str(row[10]));
    }
    for (const r of await read(`SELECT i.index_name, i.table_name, i.index_type, i.uniqueness FROM all_indexes i WHERE i.${mine} AND i.table_name NOT LIKE 'BIN$%'`)) {
        const thing = find('index', r[0]);
        const on = find('table', r[1]);
        if (!thing) continue;
        // One that came with a constraint goes and comes with it.
        if (backing.has(thing.bare) || !on) things.delete(thing.id);
        else Object.assign(thing, { owner: on.id, sort: str(r[2]) });
    }
    for (const r of await read(`SELECT k.index_name, k.column_name FROM all_ind_columns k WHERE k.index_${mine} ORDER BY k.index_name, k.column_position`)) find('index', r[0])?.columns.push(str(r[1]));
    for (const r of await read(`SELECT t.trigger_name, t.table_name FROM all_triggers t WHERE t.${mine}`)) {
        const thing = find('trigger', r[0]);
        const on = find('table', r[1]) ?? find('view', r[1]);
        if (thing && on) thing.owner = on.id;
    }
    // Code has its text in the catalog, a line at a time.
    const source = new Map<string, string>();
    for (const r of await read(`SELECT s.type, s.name, s.text FROM all_source s WHERE s.${mine} ORDER BY s.type, s.name, s.line`)) {
        const id = `${str(r[0]).toLowerCase()} ${str(r[1])}`;
        source.set(id, (source.get(id) ?? '') + str(r[2]));
    }
    for (const thing of things.values()) {
        const text = source.get(`${thing.kind} ${thing.bare}`);
        if (text) thing.def = `CREATE OR REPLACE ${text.trim()}`;
        else if (['view', 'sequence', 'synonym', 'index'].includes(thing.kind) && wanted(thing)) {
            const [row] = await read(`SELECT DBMS_METADATA.GET_DDL('${thing.kind.toUpperCase()}', ${textLiteral(thing.bare, d)}, ${textLiteral(owner, d)}) FROM dual`);
            thing.def = str(row?.[0]).trim();
        }
    }
    const bin = (await read('SELECT r.object_name, r.original_name, r.type, r.base_object, r.can_undrop, t.object_name FROM user_recyclebin r LEFT JOIN user_recyclebin t ON t.related = r.base_object AND t.type = \'TABLE\'').catch(() => [])).map(
        (r) => ({ name: str(r[0]), original: str(r[1]), type: str(r[2]).toLowerCase(), base: str(r[5]) || str(r[0]), restorable: str(r[4]) === 'YES' }),
    );
    return { things, columns, bin };
}

// --- the difference ----------------------------------------------------------------------

/** A column as it stands in CREATE TABLE or after ADD. */
function columnSql(c: Column, dialect: Dialect, notNull = c.notNull): string {
    const name = quoteName(c.name, dialect);
    if (dialect === 'mssql') {
        if (c.computed) return `${name} AS ${c.computed}`;
        const constraint = c.def ? ` ${c.defName ? `CONSTRAINT ${quoteName(c.defName, dialect)} ` : ''}DEFAULT ${c.def}` : '';
        return `${name} ${c.type}${c.identity ? ` ${c.identity}` : ''} ${notNull ? 'NOT NULL' : 'NULL'}${constraint}`;
    }
    if (c.computed) return `${name} ${c.type} GENERATED ALWAYS AS (${c.computed})`;
    // Its rows go in with their own numbers first; it is made ALWAYS after that.
    if (c.identity) return `${name} ${c.type} ${c.identity.replace(/ALWAYS|BY DEFAULT( ON NULL)?/, 'BY DEFAULT')}`;
    return `${name} ${c.type}${c.def ? ` DEFAULT ${c.def}` : ''}${notNull ? ' NOT NULL' : ''}`;
}

const DROP_ORDER: Kind[] = ['trigger', 'materialized view', 'view', 'procedure', 'package body', 'package', 'function', 'constraint', 'index', 'table', 'synonym', 'sequence', 'type', 'schema'];
const CREATE_ORDER: Kind[] = ['schema', 'type', 'sequence', 'synonym', 'table', 'constraint', 'index', 'function', 'package', 'package body', 'view', 'procedure', 'trigger'];

export async function serverSchema(db: ImageSource, statements: StatementClassification[]): Promise<Image> {
    const dialect = db.dialect as Dialect;
    const read: Read = async (sql) => (await db.read(sql)).rows;
    const text = statements.map((s) => s.sql).join('\n');
    const tokens = statements.flatMap(tokensOf);
    if (tokens.some((t) => t.value === 'PURGE') && statements.some((s) => s.verb === 'PURGE')) throw new CannotUndo('What PURGE removes is gone for good.');
    if (dialect === 'mssql' && statements.some((s) => tokensOf(s).some((t, i, all) => /^#/.test(t.value) && ['TABLE', 'INTO'].includes(all[i - 1]?.value)))) {
        throw new CannotUndo('A temporary object goes with its connection, and is not kept for undo.');
    }
    const words = new Set(tokens.filter((t) => t.kind === 'word' || t.kind === 'ident').map((t) => t.value.toLowerCase()));
    // EXEC sp_rename names the table inside a string.
    for (const s of statements.filter(isRename)) for (const t of tokensOf(s)) if (t.kind === 'string') for (const w of tokenize(t.value.replace(/^N?'|'$/gi, ''), 'mssql')) words.add(w.value.toLowerCase());
    const first = await loadModel(db);
    const opaque = statements.some(runsCode);
    const single = statements.length === 1;
    const changes = tokens.filter((t) => t.kind === 'word').map((t) => t.value);
    // Rows are only at stake where something of a table goes or changes.
    const rowsMatter = opaque || (!statements.every(isRename) && changes.some((w) => ['DROP', 'ALTER', 'MODIFY', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'SWITCH'].includes(w)));
    const adds = single && /^\s*ALTER\s+TABLE\b/i.test(text) && !changes.some((w, i) => (w === 'ALTER' && i > 0) || ['DROP', 'MODIFY', 'SWITCH', 'UNUSED'].includes(w));
    const definition = single && /^\s*(CREATE|ALTER|DROP)\s+(OR\s+(ALTER|REPLACE)\s+)?((NON)?EDITIONABLE\s+)?(UNIQUE\s+|BITMAP\s+|(NON)?CLUSTERED\s+)*(INDEX|VIEW|TRIGGER|PROC|PROCEDURE|FUNCTION|PACKAGE|SEQUENCE|SYNONYM|TYPE)\b/i.test(text);
    const start = new Set<Table>(opaque ? [...first.tables.values()].filter((t) => t.kind === 'table') : mentioned(first, text, dialect));
    const touched = rowsMatter && !adds && !definition ? [...reach(first, start, dialect).keys()].filter((t) => t.kind === 'table') : [];

    const look = async (): Promise<Look> => {
        const found = dialect === 'mssql' ? { ...(await sqlServerThings(read)), bin: [] } : await oracleThings(read, words);
        const model = await loadModel(db);
        const rows = new Map<string, Row[]>();
        const unsaved = new Map<string, string>();
        for (const t of touched) {
            const now = model.tables.get(t.id);
            if (!now) continue;
            try {
                rows.set(t.id, await allRows(db, shapeOf(model, now, dialect)));
            } catch (error) {
                if (!(error instanceof CannotUndo)) throw error;
                // In Oracle a dropped table may still come back whole from the recycle bin.
                if (opaque || dialect === 'mssql' || !changes.includes('DROP')) throw error;
                unsaved.set(t.id, error.message);
            }
        }
        return { ...found, model, rows, unsaved };
    };
    return { queries: [], look, compare: (before, after) => compareLooks(db, dialect, before as Look, after as Look, touched) };
}

async function compareLooks(db: ImageSource, dialect: Dialect, x: Look, y: Look, touched: Table[]) {
    const n = (name: string) => quoteName(name, dialect);
    const at = (t: Named) => full(dialect, t);
    const gone = [...x.things].filter(([id]) => !y.things.has(id)).map(([, t]) => t);
    const made = [...y.things].filter(([id]) => !x.things.has(id)).map(([, t]) => t);
    const kept = [...x.things].flatMap(([id, t]) => {
        const now = y.things.get(id);
        return now ? [[t, now] as const] : [];
    });
    const madeIds = new Set(made.map((t) => t.id));
    const goneIds = new Set(gone.map((t) => t.id));
    const tableOf = (l: Look, t: Named) => l.model.tables.get(`${t.schema}.${t.bare}`);
    const label = (t: Thing): [string, string] => [t.kind, t.bare];
    const byOrder = (order: Kind[]) => (a: Thing, b: Thing) => order.indexOf(a.kind) - order.indexOf(b.kind);
    const guards: SchemaChange['guards'] = [];
    const guard = async (sql: string) => guards.push({ sql, answer: answerOf((await db.read(sql)).rows) });
    const renames: string[] = [];
    const drop: string[] = [];
    const early: string[] = [];
    const create: string[] = [];
    const late: string[] = [];
    const last: string[] = [];
    const changed: Thing[] = [];
    let partial: string | undefined;
    const PERMISSIONS = 'Permissions on what was dropped are not put back.';
    const missing = (t: Thing): never => {
        throw new CannotUndo(`LiteDB could not read the definition of the ${t.kind} ${t.bare}.`);
    };

    // What is new goes, what hangs on others first.
    const drops = made.filter((t) => !(t.owner && madeIds.has(t.owner))).sort((a, b) => byOrder(DROP_ORDER)(a, b) || (a.sort === 'FOREIGN KEY' ? -1 : 0) - (b.sort === 'FOREIGN KEY' ? -1 : 0) || Number(b.id) - Number(a.id) || 0);
    for (const t of drops) {
        if (t.kind === 'table') {
            const table = tableOf(y, t);
            if (table) guards.push(await rowsGuard(db, shapeOf(y.model, table, dialect)));
        }
        drop.push(t.kind === 'table' && dialect === 'oracle' ? `${t.drop} CASCADE CONSTRAINTS PURGE` : t.drop);
    }

    // Changed in place: names first, so that all after them can use the old ones.
    const tables = [];
    const again = (t: Thing, now: Thing) => {
        drop.push(now.drop);
        if (!t.def) missing(t);
        late.push(t.def);
    };
    for (const [t, now] of kept) {
        if (t.schema !== now.schema) throw new CannotUndo('Moving an object to another schema cannot be undone.');
        const renamedTable = t.owner && x.things.get(t.owner)?.bare !== y.things.get(t.owner)?.bare;
        if (t.bare !== now.bare) {
            changed.push(t);
            const on = x.things.get(t.owner);
            if (dialect === 'mssql') {
                const old = t.kind === 'index' && on ? `${at(on)}.${n(now.bare)}` : at(now);
                renames.push(`EXEC sp_rename ${textLiteral(old, dialect)}, ${textLiteral(t.bare, dialect)}${t.kind === 'index' ? ", N'INDEX'" : ''}`);
            } else if (['table', 'index', 'trigger', 'view', 'sequence', 'synonym'].includes(t.kind)) {
                renames.push(['view', 'sequence', 'synonym'].includes(t.kind) ? `RENAME ${n(now.bare)} TO ${n(t.bare)}` : `ALTER ${t.kind.toUpperCase()} ${at(now)} RENAME TO ${n(t.bare)}`);
            } else throw new CannotUndo(`A renamed ${t.kind} cannot be undone.`);
        }
        const isCode = ['view', 'procedure', 'function', 'trigger', 'package', 'package body', 'type'].includes(t.kind);
        // SQL Server leaves a module's text alone when it is renamed; Oracle writes the new name into it.
        if (isCode && t.def !== now.def && !(dialect === 'oracle' && t.bare !== now.bare)) {
            changed.push(t);
            if (!t.def) missing(t);
            if (dialect === 'oracle') late.push(t.def);
            else {
                const verb = tokenize(t.def, 'mssql').find((k) => k.value === 'CREATE');
                const or = verb && !/^\s+OR\s+ALTER\b/i.test(t.def.slice(verb.end));
                late.push(or ? `${t.def.slice(0, verb.end)} OR ALTER${t.def.slice(verb.end)}` : t.def);
            }
        }
        const columnsRenamed = (id: string) => (x.columns.get(id) ?? []).some((c) => (y.columns.get(id) ?? []).some((e) => e.id === c.id && e.name !== c.name));
        if (['constraint', 'index', 'synonym'].includes(t.kind) && t.def !== now.def && t.bare === now.bare && !renamedTable && !columnsRenamed(t.owner) && !(t.sort === 'FOREIGN KEY' && kept.some(([a, b]) => a.kind === 'table' && a.bare !== b.bare))) {
            changed.push(t);
            again(t, now);
        }
        if (t.kind === 'sequence' && dialect === 'oracle' && t.def && now.def && t.def !== now.def) {
            const plain = (def: string) => def.replace(/START WITH \d+/, '');
            if (plain(t.def) !== plain(now.def)) {
                changed.push(t);
                late.push(t.def.replace(/^\s*CREATE/, 'ALTER').replace(/START WITH \d+\s*/, ''));
            }
        }
        if (t.kind !== 'table') continue;

        const was = x.columns.get(t.id) ?? [];
        const is = y.columns.get(t.id) ?? [];
        const table = tableOf(x, t);
        const tableNow = tableOf(y, now);
        const name = at(t);
        const lost = was.filter((c) => !is.some((e) => e.id === c.id));
        const won = is.filter((e) => !was.some((c) => c.id === e.id));
        // Oracle knows a column by its name, so one renamed is one gone and one come, alike and in the same place.
        const alike = (c: Column, e: Column) => c.type === e.type && c.def === e.def && c.notNull === e.notNull && was.indexOf(c) === is.indexOf(e) && was.length === is.length;
        const moved = dialect === 'oracle' && lost.length === 1 && won.length === 1 && alike(lost[0], won[0]) ? { from: lost[0], to: won[0] } : null;
        const fill: string[] = [];
        let differs = false;
        let retyped = false;
        const reset = new Set<string>();
        if (moved) {
            differs = true;
            renames.push(`ALTER TABLE ${name} RENAME COLUMN ${n(moved.to.name)} TO ${n(moved.from.name)}`);
        }
        for (const c of was) {
            const e = is.find((z) => z.id === c.id);
            if (moved?.from === c) continue;
            if (!e) {
                differs = retyped = true;
                // SQL Server's ADD takes neither COLUMN nor brackets, Oracle's only brackets.
                const notNull = c.notNull && !!c.identity;
                early.push(`ALTER TABLE ${name} ADD ${dialect === 'oracle' ? `(${columnSql(c, dialect, notNull)})` : columnSql(c, dialect, notNull)}`);
                if (!c.computed && !c.identity) fill.push(c.name);
                if (c.identity) throw new CannotUndo(`${c.name} counts by itself, and its numbers cannot be given back to it.`);
                if (c.notNull && !c.computed) last.push(dialect === 'mssql' ? `ALTER TABLE ${name} ALTER COLUMN ${n(c.name)} ${c.type} NOT NULL` : `ALTER TABLE ${name} MODIFY (${n(c.name)} NOT NULL)`);
                continue;
            }
            if (e.name !== c.name) {
                differs = true;
                renames.push(`EXEC sp_rename ${textLiteral(`${name}.${n(e.name)}`, dialect)}, ${textLiteral(c.name, dialect)}, N'COLUMN'`);
            }
            if (c.computed !== e.computed) {
                if (columnsRenamed(t.id)) continue;
                throw new CannotUndo('A changed computed column cannot be undone.');
            }
            if (c.identity !== e.identity) throw new CannotUndo('A changed identity column cannot be undone.');
            if (c.type !== e.type || (dialect === 'mssql' && c.notNull !== e.notNull)) {
                differs = true;
                reset.add(c.name);
                if (dialect === 'mssql') {
                    // What hangs on a column has to be let go before its type changes.
                    if (e.def) early.push(`ALTER TABLE ${name} DROP CONSTRAINT ${n(e.defName)}`);
                    if (c.type !== e.type) {
                        retyped = true;
                        fill.push(c.name);
                    }
                    early.push(`ALTER TABLE ${name} ALTER COLUMN ${n(c.name)} ${c.type} ${c.type !== e.type ? 'NULL' : c.notNull ? 'NOT NULL' : 'NULL'}`);
                    if (c.type !== e.type && c.notNull) last.push(`ALTER TABLE ${name} ALTER COLUMN ${n(c.name)} ${c.type} NOT NULL`);
                    if (c.def) late.push(`ALTER TABLE ${name} ADD ${c.defName ? `CONSTRAINT ${n(c.defName)} ` : ''}DEFAULT ${c.def} FOR ${n(c.name)}`);
                } else {
                    // Oracle takes a new type only for a column with nothing in it, so the old one is made again beside it.
                    retyped = true;
                    fill.push(c.name);
                    const wider = /^(VARCHAR2|NVARCHAR2|CHAR|NCHAR|RAW|NUMBER)\b/.exec(c.type)?.[1];
                    if (!wider || wider !== /^(\w+)/.exec(e.type)?.[1]) throw new CannotUndo(`Oracle cannot change ${c.name} back from ${e.type} to ${c.type}.`);
                    if (e.notNull) early.push(`ALTER TABLE ${name} MODIFY (${n(c.name)} NULL)`);
                    early.push(`UPDATE ${name} SET ${n(c.name)} = NULL`, `ALTER TABLE ${name} MODIFY (${n(c.name)} ${c.type})`);
                    if (e.notNull && c.notNull) last.push(`ALTER TABLE ${name} MODIFY (${n(c.name)} NOT NULL)`);
                }
            } else if (c.def !== e.def) {
                differs = true;
                if (dialect === 'oracle') late.push(`ALTER TABLE ${name} MODIFY (${n(c.name)} DEFAULT ${c.def || 'NULL'})`);
                else {
                    if (e.def) early.push(`ALTER TABLE ${name} DROP CONSTRAINT ${n(e.defName)}`);
                    if (c.def) late.push(`ALTER TABLE ${name} ADD ${c.defName ? `CONSTRAINT ${n(c.defName)} ` : ''}DEFAULT ${c.def} FOR ${n(c.name)}`);
                }
            } else if (dialect === 'mssql' && c.defName !== e.defName && e.def) {
                differs = true;
                renames.push(`EXEC sp_rename ${textLiteral(`${n(t.schema)}.${n(e.defName)}`, dialect)}, ${textLiteral(c.defName, dialect)}, N'OBJECT'`);
            }
            if (dialect === 'oracle' && c.type === e.type && c.notNull !== e.notNull) {
                differs = true;
                last.push(`ALTER TABLE ${name} MODIFY (${n(c.name)} ${c.notNull ? 'NOT NULL' : 'NULL'})`);
            }
        }
        for (const e of won) {
            if (moved?.to === e) continue;
            differs = true;
            if (dialect === 'mssql' && e.def) drop.push(`ALTER TABLE ${at(now)} DROP CONSTRAINT ${n(e.defName)}`);
            drop.push(`ALTER TABLE ${at(now)} DROP COLUMN ${n(e.name)}${dialect === 'oracle' ? ' CASCADE CONSTRAINTS' : ''}`);
            const column = tableNow?.columns.find((z) => z.name === e.name);
            // Dropping it loses nothing while it still holds what it was made with.
            if (tableNow && column && !column.generated) {
                const only = shapeOf(y.model, { ...tableNow, columns: [column], keys: [], identity: false, triggers: [] }, dialect);
                guards.push(await rowsGuard(db, { ...only, exprs: [literalExpr(column, dialect)] }));
            }
        }
        // An index or key on such a column is in the way, unless it is new or gone already.
        if (dialect === 'mssql' && reset.size) {
            for (const [a, b] of kept) {
                if (a.owner !== t.id || !['index', 'constraint'].includes(a.kind) || !a.columns.some((c) => reset.has(c)) || a.def !== b.def) continue;
                if (!a.def) missing(a);
                early.unshift(a.drop);
                late.push(a.def);
            }
            if (kept.some(([a]) => a.sort === 'FOREIGN KEY' && a.def.includes(` REFERENCES ${name} (`) && [...reset].some((c) => a.def.slice(a.def.indexOf(' REFERENCES ')).includes(n(c))))) {
                throw new CannotUndo('Another table refers to the column it changed.');
            }
        }
        if (differs) changed.push(t);
        const before = table && x.rows.get(table.id);
        const after = tableNow && y.rows.get(tableNow.id);
        if (table && tableNow && !differs && before && after) {
            const d = diffRows(shapeOf(y.model, tableNow, dialect), before, after);
            if (!isEmpty(d)) tables.push(d);
        }
        if (!retyped || !table || !tableNow) continue;
        if (!before) throw new CannotUndo(x.unsaved.get(table.id) ?? `The rows of ${t.bare} were not saved.`);
        guards.push(await rowsGuard(db, shapeOf(y.model, tableNow, dialect)));
        const shape = shapeOf(x.model, table, dialect);
        const cols = fill.map((c) => shape.columns.indexOf(c)).filter((i) => i >= 0);
        if (!before.length || !cols.length) continue;
        if (shape.key.length && !shape.key.some((k) => fill.includes(k))) {
            for (const row of before) {
                const set = cols.map((i) => `${n(shape.columns[i])} = ${written(row[i], dialect)}`).join(', ');
                early.push(withBytesHint(`UPDATE ${shape.name} SET ${set} WHERE ${shape.key.map((k) => `${n(k)} = ${row[shape.columns.indexOf(k)]}`).join(' AND ')}`));
            }
        } else if (shape.identityColumn && dialect === 'oracle') throw new CannotUndo(`${t.bare} has no key to find its rows by.`);
        // No key to match the rows by: all of them again, as they were.
        else early.push(`DELETE FROM ${shape.name}`, ...insertAll(shape, before, dialect));
    }

    // What went comes back, what others need first.
    const restored = new Set<string>();
    for (const t of gone.filter((g) => !(g.owner && goneIds.has(g.owner) && g.kind !== 'constraint' && g.kind !== 'index' && g.kind !== 'trigger')).sort((a, b) => byOrder(CREATE_ORDER)(a, b) || Number(a.sort === 'FOREIGN KEY') - Number(b.sort === 'FOREIGN KEY') || Number(a.id) - Number(b.id) || 0)) {
        if (t.kind === 'materialized view') throw new CannotUndo('A dropped materialized view cannot be rebuilt.');
        if (['view', 'procedure', 'function', 'package', 'sequence', 'synonym', 'type'].includes(t.kind)) partial = PERMISSIONS;
        if (t.kind !== 'table') {
            // From the bin a table comes with its keys, checks and indexes, not with its foreign keys.
            if (restored.has(t.owner) && t.sort !== 'FOREIGN KEY') continue;
            if (!t.def) missing(t);
            create.push(...(t.kind === 'trigger' && dialect === 'oracle' ? [t.def] : [t.def]));
            continue;
        }
        const binned = y.bin.filter((b) => b.type === 'table' && b.original === t.bare && b.restorable && !x.bin.some((o) => o.name === b.name)).pop();
        if (binned) {
            restored.add(t.id);
            create.push(`FLASHBACK TABLE ${n(binned.name)} TO BEFORE DROP RENAME TO ${n(t.bare)}`);
            await guard(`SELECT COUNT(*) FROM user_recyclebin WHERE object_name = ${textLiteral(binned.name, dialect)}`);
            // It keeps the bin's names for what hangs on it.
            for (const part of y.bin.filter((b) => b.base === binned.name && (b.type === 'index' || b.type === 'trigger') && !/^SYS_/.test(b.original))) {
                create.push(`ALTER ${part.type.toUpperCase()} ${n(part.name)} RENAME TO ${n(part.original)}`);
            }
            const constraints = (await db.read(
                `SELECT c.constraint_name, c.constraint_type, c.search_condition_vc, (SELECT LISTAGG(k.column_name, ',') WITHIN GROUP (ORDER BY k.position) FROM user_cons_columns k WHERE k.constraint_name = c.constraint_name)
                 FROM user_constraints c WHERE c.table_name = ${textLiteral(binned.name, dialect)}`,
            )).rows;
            for (const c of gone.filter((g) => g.kind === 'constraint' && g.owner === t.id && g.sort !== 'FOREIGN KEY' && g.def.includes(' ADD CONSTRAINT '))) {
                const type = c.sort === 'PRIMARY KEY' ? 'P' : c.sort === 'UNIQUE' ? 'U' : 'C';
                const same = constraints.find((r) => str(r[1]) === type && (type === 'C' ? c.def.includes(`CHECK (${str(r[2])})`) : str(r[3]) === c.columns.join(',')));
                if (same) create.push(`ALTER TABLE ${at(t)} RENAME CONSTRAINT ${n(str(same[0]))} TO ${n(c.bare)}`);
            }
            continue;
        }
        const table = tableOf(x, t);
        const rows = table && x.rows.get(table.id);
        if (!table || !rows) throw new CannotUndo((table && x.unsaved.get(table.id)) ?? `The rows of ${t.bare} were not saved.`);
        partial = PERMISSIONS;
        create.push(`CREATE TABLE ${at(t)} (${(x.columns.get(t.id) ?? []).map((c) => columnSql(c, dialect)).join(', ')})`);
        create.push(...insertAll(shapeOf(x.model, table, dialect), rows, dialect));
        const counts = (x.columns.get(t.id) ?? []).find((c) => c.identity);
        // Its next number comes after the largest there is.
        if (counts && dialect === 'oracle') create.push(`ALTER TABLE ${at(t)} MODIFY ${n(counts.name)} ${counts.identity} (START WITH LIMIT VALUE)`);
    }

    const back = [...drop, ...renames, ...early, ...create, ...late, ...last];
    if (!back.length) return tables.length ? { tables } : null;
    // As they are just after it, to notice a later change to any of them.
    const names = new Set([
        ...kept.filter(([t]) => changed.includes(t)).map(([, now]) => now),
        ...made,
        ...[...gone, ...made].flatMap((t) => y.things.get(t.owner) ?? []),
    ].filter((t) => t.kind === 'table' || t.kind === 'view').map((t) => `${t.schema}\u0000${t.bare}`));
    for (const each of names) {
        const [schema, bare] = each.split('\u0000');
        await guard(
            dialect === 'mssql'
                ? `SELECT c.name, TYPE_NAME(c.user_type_id), c.max_length, c.precision, c.scale, c.is_nullable FROM sys.columns c WHERE c.object_id = OBJECT_ID(${textLiteral(at({ schema, bare }), dialect)}) ORDER BY c.column_id`
                : `SELECT c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale, c.nullable FROM all_tab_cols c WHERE c.owner = ${textLiteral(schema, dialect)} AND c.table_name = ${textLiteral(bare, dialect)} AND c.hidden_column = 'NO' ORDER BY c.column_id`,
        );
    }
    // A name that is taken again by then is somebody else's.
    for (const t of gone.filter((g) => g.kind === 'table')) {
        await guard(dialect === 'mssql' ? `SELECT COUNT(*) FROM sys.objects WHERE object_id = OBJECT_ID(${textLiteral(at(t), dialect)})` : `SELECT COUNT(*) FROM all_objects WHERE owner = ${textLiteral(t.schema, dialect)} AND object_name = ${textLiteral(t.bare, dialect)}`);
    }
    // A key goes and comes with its table, which says enough.
    const say = (list: Thing[]) => list.filter((t) => !(t.owner && [...gone, ...made, ...changed].some((o) => o.id === t.owner))).map(label);
    const changedOnce = [...new Set(changed)];
    const schema: SchemaChange = { statements: back, guards, summary: summarise(say([...gone, ...changedOnce]), say([...made, ...changedOnce])) };
    return { tables: tables.filter((t) => touched.some((x_) => sqlName(x_, dialect) === t.name)), schema, ...(partial ? { partial } : {}) };
}

export { withoutOuterBrackets };
