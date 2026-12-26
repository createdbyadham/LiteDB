// What an Oracle statement does to the database.
//
// Three things set Oracle apart here. A PL/SQL block is a program: LiteDB
// does not read what it does, and gates it as if it could do anything. A
// change to the schema commits whatever was open before it. And a SELECT can
// call Oracle's own packages, some of which write files, open connections or
// run SQL held in text, so only the ones known to compute are let through as
// a read. A function somebody wrote themselves can write too, with a
// transaction of its own; no engine tells that from its name, and LiteDB
// takes such a call for what it looks like.
//
// The kinds and the reasons follow sqlClassifier.ts, which calls this.

import type { SqlToken } from './sqlTokenizer';
import type { StatementClassification } from './statementKinds';
import { createdAt, isPlsql, withoutBytesFunction } from './plsql';

const word = (t: SqlToken | undefined): string => (t?.kind === 'word' ? t.value : '');
const punct = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;
/** A name's text as Oracle knows it: folded to upper case unless quoted. */
const known = (t: SqlToken | undefined): string => (t?.kind === 'word' || t?.kind === 'ident' ? t.value : '');

/** Packages every function of which only computes. */
const SAFE_PACKAGES = new Set(['DBMS_ASSERT', 'DBMS_DB_VERSION', 'DBMS_RANDOM', 'DBMS_ROWID', 'UTL_I18N', 'UTL_MATCH', 'UTL_RAW', 'UTL_ENCODE', 'DBMS_CRYPTO']);

/** Functions that only read, of packages that can do more. */
const SAFE_CALLS = new Set([
    'DBMS_LOB.SUBSTR', 'DBMS_LOB.GETLENGTH', 'DBMS_LOB.INSTR', 'DBMS_LOB.COMPARE',
    'DBMS_METADATA.GET_DDL', 'DBMS_METADATA.GET_DEPENDENT_DDL', 'DBMS_METADATA.GET_GRANTED_DDL', 'DBMS_METADATA.GET_XML',
    'DBMS_XPLAN.DISPLAY', 'DBMS_XPLAN.DISPLAY_CURSOR', 'DBMS_XPLAN.DISPLAY_AWR',
    'DBMS_UTILITY.GET_HASH_VALUE', 'DBMS_UTILITY.GET_TIME', 'DBMS_UTILITY.PORT_STRING',
    'DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER', 'DBMS_VECTOR.UTL_TO_EMBEDDING',
]);

/** Types and functions that fetch something from outside the database. */
const FETCHES = new Set(['HTTPURITYPE', 'DBURITYPE', 'XDBURITYPE', 'URIFACTORY']);

/** How the packages that come with Oracle and APEX are named. */
const ORACLES = /^(DBMS_|UTL_|OWA|HTP$|HTF$|APEX_|WWV_|CTX_|SDO_NET|ORD_|XDB)/;

/** The package call in a query that LiteDB does not know to be harmless, or null. */
function unsafeCall(tokens: SqlToken[]): string | null {
    for (let i = 0; i < tokens.length; i++) {
        const name = known(tokens[i]);
        if (!name) continue;
        if (FETCHES.has(name)) return name;
        if (!ORACLES.test(name) || !punct(tokens[i + 1], '.')) continue;
        const call = `${name}.${known(tokens[i + 2])}`;
        if (!SAFE_PACKAGES.has(name) && !SAFE_CALLS.has(call)) return call;
    }
    return null;
}

/** The name at `i`, schema and link included, as written. */
function nameAt(sql: string, tokens: SqlToken[], i: number): string | null {
    const isPart = (t: SqlToken | undefined) => t?.kind === 'word' || t?.kind === 'ident';
    if (!isPart(tokens[i])) return null;
    let last = i;
    while ((punct(tokens[last + 1], '.') || punct(tokens[last + 1], '@')) && isPart(tokens[last + 2])) last += 2;
    return sql.slice(tokens[i].start, tokens[last].end);
}

/** The top-level WHERE, up to RETURNING or LOG ERRORS. */
function where(sql: string, tokens: SqlToken[]): { has: boolean; predicate: string | null } {
    const at = tokens.findIndex((t) => word(t) === 'WHERE' && t.depth === 0);
    if (at === -1) return { has: false, predicate: null };
    const end = tokens.findIndex(
        (t, i) =>
            i > at &&
            t.depth === 0 &&
            (['RETURNING', 'GROUP', 'ORDER', 'HAVING', 'CONNECT', 'UNION', 'INTERSECT', 'MINUS', 'EXCEPT', 'FOR', 'FETCH'].includes(word(t)) ||
                (word(t) === 'RETURN' && i > at + 1) ||
                (word(t) === 'LOG' && word(tokens[i + 1]) === 'ERRORS') ||
                (word(t) === 'START' && word(tokens[i + 1]) === 'WITH')),
    );
    return { has: true, predicate: sql.slice(tokens[at].end, end === -1 ? undefined : tokens[end].start).trim() || null };
}

const RUNS_LATER: Record<string, string> = {
    TRIGGER: 'each time it fires',
    FUNCTION: 'each time it is called',
    PROCEDURE: 'each time it is called',
    PACKAGE: 'each time it is called',
};

/** After DROP in an ALTER TABLE, what goes without taking any row or value along. */
const DROP_KEEPS_DATA: Record<string, string> = {
    CONSTRAINT: 'a constraint',
    PRIMARY: 'the primary key',
    UNIQUE: 'a unique constraint',
    SUPPLEMENTAL: 'supplemental logging',
    IDENTITY: 'an identity',
};

export function classifyOracle(sql: string, all: SqlToken[]): StatementClassification {
    const tokens = withoutBytesFunction(sql, all);
    const verb = word(tokens[0]) || (punct(tokens[0], '(') && word(tokens.find((t) => !punct(t, '('))) === 'SELECT' ? 'SELECT' : '');
    const base = { sql, verb, table: null, unbounded: false, predicate: null, dialect: 'oracle' as const };
    const unknown = (reason: string): StatementClassification => ({ ...base, kind: 'unknown', reason });
    const session = (reason = 'changes transaction or session state'): StatementClassification => ({ ...base, kind: 'session', reason });
    const ddl = (table: string | null, reason = 'changes schema or permissions without removing rows'): StatementClassification => ({ ...base, kind: 'ddl', table, reason });
    const destructive = (table: string | null, reason: string): StatementClassification => ({ ...base, kind: 'destructive', table, unbounded: true, reason });
    const second = word(tokens[1]);

    if (isPlsql(tokens) && verb !== 'CREATE') {
        return unknown(verb === 'WITH' ? 'runs a function written in the query, which can change data' : 'runs a PL/SQL block, and LiteDB cannot see what that does');
    }
    if (!verb) return unknown('statement does not begin with a SQL keyword');
    // The server refuses a second statement; LiteDB does not send one unseen either.
    const end = verb === 'CREATE' ? -1 : tokens.findIndex((t) => punct(t, ';'));
    if (end !== -1 && end < tokens.length - 1) return { ...unknown('more than one statement in one'), unbounded: true };

    if (['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXPLAIN'].includes(verb)) {
        const call = unsafeCall(tokens);
        if (call) return unknown(`calls ${call}, which can do more than read`);
    }

    switch (verb) {
        case 'SELECT':
        case 'WITH': {
            if (tokens.some((t, i) => i > 0 && word(t) === 'INTO')) return unknown('SELECT ... INTO belongs in a PL/SQL block');
            // orders_seq.NEXTVAL uses up a number of the sequence, whoever asks.
            const next = tokens.findIndex((t, i) => word(t) === 'NEXTVAL' && punct(tokens[i - 1], '.'));
            if (next !== -1) {
                let from = next - 2;
                while (punct(tokens[from - 1], '.')) from -= 2;
                const sequence = sql.slice(tokens[from].start, tokens[next - 2].end);
                return { ...base, kind: 'write', table: sequence, reason: `takes the next number of ${sequence}, which is then used up` };
            }
            return { ...base, kind: 'read', predicate: verb === 'SELECT' ? where(sql, tokens).predicate : null, reason: 'reads rows, changes nothing' };
        }
        case 'EXPLAIN':
            // Oracle's own EXPLAIN PLAN leaves its answer in a table, PLAN_TABLE or the one named.
            if (second === 'PLAN') return tokens.some((t) => word(t) === 'INTO' && t.depth === 0) ? unknown('writes the plan into a table of its own') : session('writes the plan to PLAN_TABLE');
            return { ...base, kind: 'read', reason: 'shows the query plan without running it' };
        case 'INSERT':
        case 'MERGE': {
            const into = tokens.findIndex((t) => word(t) === 'INTO');
            const table = into === -1 ? null : nameAt(sql, tokens, into + 1);
            const many = verb === 'INSERT' && ['ALL', 'FIRST'].includes(second);
            return { ...base, kind: 'write', table, reason: `adds or replaces rows in ${table ?? 'a table'}${many ? ', and perhaps in others' : ''}` };
        }
        case 'UPDATE':
        case 'DELETE': {
            let i = second === 'FROM' ? 2 : 1;
            if (word(tokens[i]) === 'ONLY') i++;
            const table = nameAt(sql, tokens, punct(tokens[i], '(') ? i + 1 : i);
            const named = table && word(tokens[i + 1]) !== 'SELECT' ? table : null;
            const { has, predicate } = where(sql, tokens);
            const action = verb === 'UPDATE' ? 'rewrites' : 'removes';
            if (!has) return destructive(named, `${verb} with no WHERE clause, ${action} every row in ${named ?? 'the table'}`);
            return { ...base, kind: 'write', table: named, predicate, reason: `${action} rows in ${named ?? 'the table'} matching the WHERE clause` };
        }
        case 'TRUNCATE': {
            const table = nameAt(sql, tokens, 2);
            return destructive(table, `empties ${table ?? 'the table'} completely`);
        }
        case 'DROP': {
            let i = 1;
            while (['PUBLIC', 'MATERIALIZED', 'DATABASE', 'PACKAGE', 'TYPE', 'PLUGGABLE'].includes(word(tokens[i])) && ['SYNONYM', 'VIEW', 'LINK', 'BODY', 'DATABASE', 'ZONEMAP', 'LOG'].includes(word(tokens[i + 1]))) i++;
            const kind = tokens.slice(1, i + 1).map(word).join(' ').toLowerCase();
            if (word(tokens[i + 1]) === 'IF') i += 2;
            const name = nameAt(sql, tokens, i + 1);
            const bin = kind === 'table' && !tokens.some((t) => word(t) === 'PURGE');
            return destructive(name, `${bin ? 'removes' : 'permanently removes'} the ${kind || 'object'} ${name ?? ''}`.trim());
        }
        case 'PURGE':
            return destructive(nameAt(sql, tokens, 2), 'empties the recycle bin, from which a dropped table can be brought back');
        case 'FLASHBACK': {
            const table = second === 'TABLE' ? nameAt(sql, tokens, 2) : null;
            const undrops = tokens.some((t, i) => word(t) === 'BEFORE' && word(tokens[i + 1]) === 'DROP');
            return undrops ? ddl(table, `brings back ${table ?? 'a dropped table'} from the recycle bin`) : destructive(table, `puts ${table ?? 'the database'} back to an earlier state`);
        }
        case 'ALTER':
            return classifyAlter();
        case 'CREATE': {
            let i = createdAt(tokens);
            const replaces = second === 'OR';
            while (tokens[i + 1]?.kind === 'word' && ['GLOBAL', 'PRIVATE', 'TEMPORARY', 'UNIQUE', 'BITMAP', 'PUBLIC', 'MATERIALIZED', 'SHARDED', 'DUPLICATED', 'IMMUTABLE', 'BLOCKCHAIN', 'VECTOR', 'DATABASE', 'FORCE'].includes(word(tokens[i]))) i++;
            const object = word(tokens[i]);
            if (word(tokens[i + 1]) === 'BODY') i++;
            if (word(tokens[i + 1]) === 'IF') i += 3;
            const name = nameAt(sql, tokens, i + 1);
            const when = RUNS_LATER[object];
            if (when) return ddl(name, `${replaces ? 'creates or replaces' : 'creates'} the ${object.toLowerCase()} ${name ?? ''}`.trim() + `, which runs ${when}`);
            return ddl(name);
        }
        case 'COMMENT':
        case 'GRANT':
        case 'REVOKE':
        case 'ANALYZE':
        case 'AUDIT':
        case 'RENAME':
        case 'ASSOCIATE':
        case 'DISASSOCIATE':
            return ddl(verb === 'RENAME' ? nameAt(sql, tokens, 1) : verb === 'COMMENT' || verb === 'ANALYZE' ? nameAt(sql, tokens, verb === 'COMMENT' ? 3 : 2) : null);
        case 'SET':
        case 'COMMIT':
        case 'ROLLBACK':
        case 'SAVEPOINT':
        case 'LOCK':
            return session();
        case 'CALL':
        case 'EXEC':
        case 'EXECUTE':
            return unknown(`runs the procedure ${nameAt(sql, tokens, 1) ?? ''}, and LiteDB cannot see what that does`.replace('  ', ' '));
        default:
            return unknown(`unrecognised statement "${verb}", gated as destructive`);
    }

    function classifyAlter(): StatementClassification {
        if (second === 'SESSION') return session();
        if (second === 'SYSTEM' || second === 'DATABASE' || second === 'PLUGGABLE') return unknown(`ALTER ${second} changes the whole server`);
        const table = nameAt(sql, tokens, 2 + (['VIEW', 'BODY', 'LINK'].includes(word(tokens[2])) ? 1 : 0));
        if (second !== 'TABLE') return ddl(table, `changes ${second ? `the ${second.toLowerCase()} ${table ?? ''}`.trim() : 'an object'}`);
        const top = tokens.filter((t) => t.depth === 0);
        const kept: string[] = [];
        for (let i = 3; i < top.length; i++) {
            const w = word(top[i]);
            const next = word(top[i + 1]);
            if (w === 'TRUNCATE' && /^(SUB)?PARTITIONS?$/.test(next)) return destructive(table, `empties part of ${table ?? 'a table'}`);
            if (w === 'EXCHANGE') return destructive(table, `swaps rows of ${table ?? 'a table'} with another one's`);
            if (w === 'SET' && next === 'UNUSED') return destructive(table, `drops part of ${table ?? 'a table'}, destroying the data it holds`);
            if (w !== 'DROP') continue;
            const keeps = DROP_KEEPS_DATA[next];
            if (!keeps) return destructive(table, `drops part of ${table ?? 'a table'}, destroying the data it holds`);
            if (!kept.includes(keeps)) kept.push(keeps);
        }
        if (kept.length) return ddl(table, `drops ${kept.join(' and ')} from ${table ?? 'a table'}; every row and value stays`);
        return ddl(table, `changes the structure of ${table ?? 'a table'}`);
    }
}
