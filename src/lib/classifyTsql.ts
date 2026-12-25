// What a SQL Server statement does to the database.
//
// What reaches here may be more than one statement: a batch that declares a
// variable goes to the server whole, and so does an IF, a WHILE or a BEGIN ...
// END. tsql.ts finds the statements inside; each is read on its own here, and
// the worst of them speaks for the lot. Whether an IF will be true, LiteDB
// cannot know, so what is inside counts as if it runs.
//
// The kinds and the reasons follow sqlClassifier.ts, which calls this.

import type { SqlToken } from './sqlTokenizer';
import { worstOf, type StatementClassification } from './statementKinds';
import { tsqlParts } from './tsql';

const word = (t: SqlToken | undefined): string => (t?.kind === 'word' ? t.value : '');
const punct = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;

/** Reach another server, or a file on this one, with a query LiteDB does not read. */
const REMOTE = new Set(['OPENQUERY', 'OPENROWSET', 'OPENDATASOURCE']);

/**
 * System procedures that only report. By bare name or sys., SQL Server runs
 * its own and never a user's procedure of the same name.
 */
const REPORTS = new Set([
    'SP_COLUMNS', 'SP_COLUMN_PRIVILEGES', 'SP_DATABASES', 'SP_DEPENDS', 'SP_DESCRIBE_FIRST_RESULT_SET', 'SP_FKEYS',
    'SP_HELP', 'SP_HELPCONSTRAINT', 'SP_HELPDB', 'SP_HELPFILE', 'SP_HELPINDEX', 'SP_HELPSTATS', 'SP_HELPTEXT',
    'SP_HELPTRIGGER', 'SP_HELPUSER', 'SP_LOCK', 'SP_PKEYS', 'SP_SERVER_INFO', 'SP_SPROC_COLUMNS', 'SP_STATISTICS',
    'SP_STORED_PROCEDURES', 'SP_TABLES', 'SP_TABLE_PRIVILEGES', 'SP_WHO', 'SP_WHO2',
]);

/** DBCC commands that only report. The checks do too, unless asked to repair. */
const DBCC_REPORTS = new Set([
    'CHECKALLOC', 'CHECKCATALOG', 'CHECKCONSTRAINTS', 'CHECKDB', 'CHECKFILEGROUP', 'CHECKTABLE', 'HELP', 'INPUTBUFFER',
    'OPENTRAN', 'OUTPUTBUFFER', 'SHOW_STATISTICS', 'TRACESTATUS', 'USEROPTIONS',
]);

const RUNS_LATER: Record<string, string> = {
    TRIGGER: 'each time it fires',
    FUNCTION: 'each time it is called',
    PROCEDURE: 'each time it is called',
    PROC: 'each time it is called',
};

const MODIFYING = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/** The name at `i`: srv.db.schema.t, or db..t for the default schema. As written, or null. */
function nameAt(sql: string, tokens: SqlToken[], i: number): string | null {
    const isPart = (t: SqlToken | undefined) => t?.kind === 'word' || t?.kind === 'ident';
    if (!isPart(tokens[i])) return null;
    let last = i;
    for (;;) {
        let dot = last + 1;
        while (punct(tokens[dot], '.')) dot++;
        if (dot === last + 1 || !isPart(tokens[dot])) break;
        last = dot;
    }
    return sql.slice(tokens[i].start, tokens[last].end);
}

/** The table a write names, past TOP (n) PERCENT, INTO and FROM. */
function target(sql: string, tokens: SqlToken[], verbAt = 0): { name: string | null; at: number } {
    let i = verbAt + 1;
    if (word(tokens[i]) === 'TOP') {
        i++;
        if (punct(tokens[i], '(')) {
            const depth = tokens[i].depth;
            while (i < tokens.length && !(punct(tokens[i], ')') && tokens[i].depth === depth)) i++;
        }
        i++;
        if (word(tokens[i]) === 'PERCENT') i++;
    }
    while (['INTO', 'FROM', 'TABLE'].includes(word(tokens[i]))) i++;
    return { name: nameAt(sql, tokens, i), at: i };
}

/** Words that may follow a table in FROM and are not its alias. */
const NOT_ALIAS = new Set([
    'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'ON', 'WITH', 'OPTION', 'GROUP', 'ORDER', 'HAVING',
    'SET', 'OUTPUT', 'FOR', 'TABLESAMPLE', 'PIVOT', 'UNPIVOT', 'UNION', 'EXCEPT', 'INTERSECT', 'USING', 'WHEN',
]);

/** `UPDATE o SET ... FROM orders o` writes orders: the table an alias stands for, or the name itself. */
function behindAlias(sql: string, tokens: SqlToken[], name: string | null, from: number): string | null {
    if (!name || /[.[\]"]/.test(name)) return name;
    for (let i = from + 1; i < tokens.length; i++) {
        if (tokens[i].depth !== tokens[0].depth) continue;
        const start = ['FROM', 'JOIN'].includes(word(tokens[i])) || (punct(tokens[i], ',') && tokens.slice(from, i).some((t) => word(t) === 'FROM' && t.depth === tokens[0].depth));
        if (!start) continue;
        const table = nameAt(sql, tokens, i + 1);
        if (!table) continue;
        let after = i + 1;
        while (after < tokens.length && tokens[after].end < tokens[i + 1].start + table.length) after++;
        after++;
        if (word(tokens[after]) === 'AS') after++;
        const alias = tokens[after];
        const written = alias?.kind === 'ident' ? alias.value : NOT_ALIAS.has(word(alias)) ? '' : alias ? sql.slice(alias.start, alias.end) : '';
        if (written.toLowerCase() === name.toLowerCase()) return table;
    }
    return name;
}

/** The WHERE at the statement's own level, up to OPTION (...). */
function where(sql: string, tokens: SqlToken[]): { has: boolean; predicate: string | null } {
    const depth = tokens[0].depth;
    const at = tokens.findIndex((t) => word(t) === 'WHERE' && t.depth === depth);
    if (at === -1) return { has: false, predicate: null };
    const end = tokens.findIndex((t, i) => i > at && t.depth === depth && ['OPTION', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'FOR'].includes(word(t)));
    const text = sql.slice(tokens[at].end, end === -1 ? undefined : tokens[end].start).trim();
    // WHERE CURRENT OF c is one row, and only the cursor knows which.
    return { has: true, predicate: word(tokens[at + 1]) === 'CURRENT' ? null : text || null };
}

/** The tokens inside the brackets the one at `i` stands in. */
function group(tokens: SqlToken[], i: number): SqlToken[] {
    const end = tokens.findIndex((t, j) => j > i && t.depth < tokens[i].depth);
    return tokens.slice(i, end === -1 ? undefined : end);
}

/** One statement with none inside it but in brackets. `sql` is the whole text its tokens point into. */
function classifyPart(sql: string, tokens: SqlToken[]): StatementClassification {
    const start = tokens[0].start;
    const text = sql.slice(start, tokens[tokens.length - 1].end);
    let verb = word(tokens[0]);
    const base = { sql: text, verb, table: null, unbounded: false, predicate: null, dialect: 'mssql' as const };
    const unknown = (reason: string): StatementClassification => ({ ...base, verb, kind: 'unknown', reason });
    const session = (reason = 'changes transaction or session state'): StatementClassification => ({ ...base, verb, kind: 'session', reason });
    const nothing = (reason: string): StatementClassification => ({ ...base, verb, kind: 'read', reason });

    // (SELECT 1) UNION (SELECT 2)
    if (punct(tokens[0], '(')) {
        const first = tokens.find((t) => !punct(t, '('));
        if (word(first) === 'SELECT') verb = 'SELECT';
    }
    if (!verb) return unknown('statement does not begin with a SQL keyword');

    const remote = tokens.find((t) => REMOTE.has(word(t)));
    if (remote) return unknown(`${remote.value} runs a query on another server or reads a file on this one, which LiteDB cannot see into`);

    const own = classifyVerb();
    // INSERT INTO a SELECT ... FROM (DELETE FROM b OUTPUT deleted.*) x writes both.
    const nested = tokens
        .map((t, i) => (t.depth > tokens[0].depth && MODIFYING.has(word(t)) && punct(tokens[i - 1], '(') ? group(tokens, i) : null))
        .filter((g): g is SqlToken[] => g !== null && verb !== 'CREATE' && verb !== 'ALTER')
        .map((g) => classifyPart(sql, g));
    const worst = worstOf([own, ...nested]);
    if (worst && worst !== own) return { ...worst, sql: text, verb, predicate: null, reason: `with a write in brackets: ${worst.reason}` };
    // NEXT VALUE FOR uses up a number of the sequence, whoever asks.
    const next = tokens.findIndex((t, i) => word(t) === 'NEXT' && word(tokens[i + 1]) === 'VALUE' && word(tokens[i + 2]) === 'FOR');
    if (next !== -1 && own.kind === 'read') {
        const sequence = nameAt(sql, tokens, next + 3);
        return { ...own, kind: 'write', table: sequence, predicate: null, reason: `takes the next number of ${sequence ?? 'a sequence'}, which is then used up` };
    }
    return own;

    function classifyVerb(): StatementClassification {
        const second = word(tokens[1]);
        switch (verb) {
            case 'SELECT': {
                if (tokens.some((t, i) => i > 0 && word(t) === 'INTO')) return unknown('SELECT ... INTO makes a table of what it reads');
                return { ...base, verb, kind: 'read', predicate: where(sql, tokens).predicate, reason: 'reads rows, changes nothing' };
            }
            case 'WITH': {
                const main = tokens.findIndex((t, i) => i > 0 && t.depth === tokens[0].depth && (word(t) === 'SELECT' || MODIFYING.has(word(t))));
                if (main === -1) return unknown('LiteDB cannot find the statement after WITH');
                const body = classifyPart(sql, tokens.slice(main));
                // The predicate reads the CTEs, so it cannot be counted on its own.
                return { ...body, sql: text, verb, predicate: null, reason: body.kind === 'read' ? body.reason : `WITH, then: ${body.reason}` };
            }
            case 'EXPLAIN':
                // Only where the driver sees it for LiteDB's own: SQL Server would call a procedure of that name, then run the rest.
                if (start !== 0 || !/^explain\s/i.test(sql)) return unknown('T-SQL has no EXPLAIN');
                return nothing('shows the query plan without running it');
            case 'INSERT':
            case 'MERGE':
            case 'BULK': {
                const { name } = target(sql, tokens, verb === 'BULK' ? 1 : 0);
                if (verb === 'INSERT' && tokens.some((t, i) => ['EXEC', 'EXECUTE'].includes(word(t)) && t.depth === tokens[0].depth && word(tokens[i - 1]) !== 'WITH')) {
                    return { ...unknown('runs a procedure to fill the table, and LiteDB cannot see what else that does'), table: name };
                }
                const { predicate } = verb === 'INSERT' ? where(sql, tokens) : { predicate: null };
                return { ...base, verb, kind: 'write', table: name, predicate, reason: `adds or replaces rows in ${name ?? 'a table'}` };
            }
            case 'UPDATE':
            case 'DELETE': {
                if (verb === 'UPDATE' && second === 'STATISTICS') {
                    return { ...base, verb, kind: 'ddl', table: nameAt(sql, tokens, 2), reason: 'refreshes planner statistics' };
                }
                const { name, at } = target(sql, tokens);
                const table = behindAlias(sql, tokens, name, at);
                const { has, predicate } = where(sql, tokens);
                const action = verb === 'UPDATE' ? 'rewrites' : 'removes';
                if (!has) {
                    return { ...base, verb, kind: 'destructive', table, unbounded: true, reason: `${verb} with no WHERE clause, ${action} every row in ${table ?? 'the table'}` };
                }
                return { ...base, verb, kind: 'write', table, predicate, reason: `${action} rows in ${table ?? 'the table'} matching the WHERE clause` };
            }
            case 'TRUNCATE': {
                const { name } = target(sql, tokens);
                return { ...base, verb, kind: 'destructive', table: name, unbounded: true, reason: `empties ${name ?? 'the table'} completely` };
            }
            case 'DROP': {
                let i = 1;
                const kind: string[] = [];
                // DROP TABLE, DROP PARTITION FUNCTION, DROP XML SCHEMA COLLECTION: the words before the name.
                while (tokens[i + 1] && word(tokens[i]) && (kind.length === 0 || ['FUNCTION', 'SCHEME', 'SCHEMA', 'COLLECTION', 'POLICY', 'KEY', 'ROLE', 'SESSION', 'INDEX', 'CATALOG'].includes(word(tokens[i])))) kind.push(word(tokens[i++]));
                if (word(tokens[i]) === 'IF') i += 2;
                const name = nameAt(sql, tokens, i);
                return { ...base, verb, kind: 'destructive', table: name, unbounded: true, reason: `permanently removes the ${kind.join(' ').toLowerCase() || 'object'} ${name ?? ''}`.trim() };
            }
            case 'ALTER':
                return classifyAlter(second);
            case 'CREATE': {
                const alters = second === 'OR';
                let i = alters ? 3 : 1;
                // CREATE UNIQUE NONCLUSTERED INDEX, CREATE PARTITION FUNCTION.
                while (tokens[i + 1]?.kind === 'word' && ['UNIQUE', 'CLUSTERED', 'NONCLUSTERED', 'COLUMNSTORE', 'PRIMARY', 'XML', 'SPATIAL', 'FULLTEXT', 'PARTITION', 'EXTERNAL', 'SECURITY', 'SERVER', 'EVENT'].includes(word(tokens[i]))) i++;
                const object = word(tokens[i]);
                const name = nameAt(sql, tokens, i + 1);
                const when = word(tokens[i - 1]) === 'PARTITION' ? undefined : RUNS_LATER[object];
                if (when) {
                    const what = object === 'PROC' ? 'procedure' : object.toLowerCase();
                    return { ...base, verb, kind: 'ddl', table: name, reason: `${alters ? 'creates or replaces' : 'creates'} the ${what} ${name ?? ''}`.trim() + `, which runs ${when}` };
                }
                return { ...base, verb, kind: 'ddl', table: name, reason: 'changes schema or permissions without removing rows' };
            }
            case 'GRANT':
            case 'REVOKE':
            case 'DENY':
            case 'ADD':
                return { ...base, verb, kind: 'ddl', reason: 'changes schema or permissions without removing rows' };
            case 'EXEC':
            case 'EXECUTE': {
                if (second === 'AS') return session('runs what follows as somebody else');
                const name = nameAt(sql, tokens, 1);
                const bare = tokens[1]?.kind === 'word' && name && (name.replace(/^sys\./i, '').toUpperCase());
                if (bare && REPORTS.has(bare)) return nothing('runs a system procedure that only reports');
                // The only way to rename anything here, and what the structure editor writes.
                if (bare === 'SP_RENAME') {
                    const [from, to] = tokens.slice(2).filter((t) => t.kind === 'string').map((t) => t.value.replace(/^N?'|'$/gi, '').replace(/''/g, "'"));
                    return { ...base, verb, kind: 'ddl', reason: from && to ? `renames ${from} to ${to}` : 'renames something in the database' };
                }
                return { ...unknown(`runs ${name && !punct(tokens[1], '(') ? `the procedure ${name}` : 'SQL held in text'}, and LiteDB cannot see what that does`) };
            }
            case 'DECLARE':
                return tokens.some((t) => word(t) === 'CURSOR' && t.depth === tokens[0].depth) ? session('opens a cursor for the session') : nothing('sets a variable, changes nothing');
            case 'SET':
                // SET @total = 1. SET @c = CURSOR FOR is one for this batch only.
                return second.startsWith('@') ? nothing('sets a variable, changes nothing') : session();
            case 'PRINT':
            case 'THROW':
            case 'RETURN':
            case 'BREAK':
            case 'CONTINUE':
            case 'GOTO':
            case 'LINENO':
                return nothing('changes nothing');
            case 'RAISERROR':
                return tokens.some((t) => word(t) === 'LOG' && t.depth === tokens[0].depth) ? session('writes to the server log') : nothing('changes nothing');
            case 'WAITFOR':
                // WAITFOR (RECEIVE ...) takes messages off a queue.
                return punct(tokens[1], '(') ? unknown('waits for a message queue, and takes what is on it') : nothing('waits, changes nothing');
            case 'BEGIN':
                return ['TRAN', 'TRANSACTION', 'DISTRIBUTED'].includes(second) ? session() : unknown('starts a conversation with another service');
            case 'COMMIT':
            case 'ROLLBACK':
            case 'SAVE':
            case 'USE':
            case 'REVERT':
            case 'SETUSER':
            case 'OPEN':
            case 'CLOSE':
            case 'DEALLOCATE':
            case 'FETCH':
                return session();
            case 'DBCC':
                if (DBCC_REPORTS.has(second) && !tokens.some((t) => word(t).startsWith('REPAIR'))) return nothing('checks the database and reports');
                return unknown(`DBCC ${second} can change the database or the server`);
            case 'RESTORE':
                if (['HEADERONLY', 'FILELISTONLY', 'LABELONLY', 'VERIFYONLY'].includes(second)) return nothing('reports what a backup holds');
                return { ...base, verb, kind: 'destructive', unbounded: true, table: second === 'DATABASE' || second === 'LOG' ? nameAt(sql, tokens, 2) : null, reason: 'puts a backup in place of the database as it is' };
            default:
                return unknown(`unrecognised statement "${verb}", gated as destructive`);
        }
    }

    function classifyAlter(object: string): StatementClassification {
        const depth = tokens[0].depth;
        const table = object === 'TABLE' ? nameAt(sql, tokens, 2) : nameAt(sql, tokens, Math.max(2, tokens.findIndex((t, i) => i > 1 && !['ROLE', 'FUNCTION', 'SCHEME', 'SESSION', 'POLICY', 'GROUP', 'CONFIGURATION', 'SCOPED', 'INDEX', 'ON', 'ALL', 'KEY'].includes(word(t)))));
        const top = tokens.filter((t) => t.depth === depth);
        if (object === 'TABLE') {
            if (top.some((t) => word(t) === 'SWITCH')) {
                return { ...base, verb, kind: 'destructive', table, unbounded: true, reason: `moves rows out of ${table ?? 'a table'} into another one` };
            }
            const drop = top.findIndex((t) => word(t) === 'DROP');
            // DROP CONSTRAINT a, COLUMN b: a list that may mix the two. A bare name in it is a constraint.
            if (drop !== -1 && top.slice(drop + 1).some((t) => word(t) === 'COLUMN')) {
                return { ...base, verb, kind: 'destructive', table, unbounded: true, reason: `drops part of ${table ?? 'a table'}, destroying the data it holds` };
            }
            if (drop !== -1) {
                const altersColumn = top.slice(0, drop).filter((t) => word(t) === 'ALTER').length > 1;
                const what = altersColumn ? "a column's setting" : word(top[drop + 1]) === 'PERIOD' ? 'a period' : 'a constraint';
                return { ...base, verb, kind: 'ddl', table, reason: `drops ${what} from ${table ?? 'a table'}; every row and value stays` };
            }
        }
        const when = RUNS_LATER[object];
        if (when) return { ...base, verb, kind: 'ddl', table, reason: `changes the ${object === 'PROC' ? 'procedure' : object.toLowerCase()} ${table ?? ''}`.trim() + `, which runs ${when}` };
        return { ...base, verb, kind: 'ddl', table, reason: `changes the structure of ${table ?? 'a table'}` };
    }
}

/** What a statement does, or the worst of what several that go together do. */
export function classifyTsql(sql: string, tokens: SqlToken[]): StatementClassification {
    const parts = tsqlParts(tokens).map(({ from, to }) => classifyPart(sql, tokens.slice(from, to)));
    const verb = word(tokens[0]);
    const whole = { sql, verb, table: null, unbounded: false, predicate: null, dialect: 'mssql' as const };
    // A condition, or a label, with nothing after it that LiteDB knows.
    const worst = worstOf(parts);
    if (!worst) return { ...whole, kind: 'unknown', reason: 'LiteDB cannot find a statement in it' };
    if (parts.length === 1 && worst.sql === sql) return worst;
    // A statement inside an IF or after a DECLARE may use a variable, so its WHERE cannot be counted alone.
    return {
        ...worst,
        sql,
        verb,
        predicate: null,
        unbounded: parts.some((p) => p.unbounded),
        reason: parts.length === 1 ? worst.reason : `${parts.length} statements that run together. The one that does most ${worst.reason}`,
    };
}
