// Where the statements of a SQL Server script begin and end.
//
// T-SQL needs no `;`: `SELECT 1 DELETE FROM orders` is two statements, and
// the second empties a table. A reader that stops at semicolons sees one, a
// SELECT. What makes the end findable is that the words a statement can start
// with are reserved: outside brackets, DELETE is never a name. So a statement
// runs until the next of those words that its own grammar has no place for.
//
// The few words that start a statement and are not reserved (THROW, DISABLE,
// ENABLE, SEND, RECEIVE) the server accepts only after a `;`.
//
// Working on tokens alone, with no import from the tokenizer but its type.

import type { SqlToken } from './sqlTokenizer';

/** One statement with no other inside it, as token indexes `[from, to)`. */
export interface TsqlPart {
    from: number;
    to: number;
}

export interface TsqlSpan extends TsqlPart {
    /** What it runs, in order: itself, or what is inside its BEGIN, IF and WHILE. */
    parts: TsqlPart[];
}

/** Reserved words that start a statement. */
const STARTS = new Set([
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'EXEC', 'EXECUTE',
    'GRANT', 'REVOKE', 'DENY', 'SET', 'DECLARE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVE', 'IF', 'WHILE', 'PRINT',
    'RAISERROR', 'USE', 'BACKUP', 'RESTORE', 'DBCC', 'KILL', 'SHUTDOWN', 'CHECKPOINT', 'RECONFIGURE', 'RETURN',
    'BREAK', 'CONTINUE', 'GOTO', 'WAITFOR', 'BULK', 'OPEN', 'CLOSE', 'DEALLOCATE', 'FETCH', 'READTEXT', 'WRITETEXT',
    'UPDATETEXT', 'REVERT', 'SETUSER', 'DUMP', 'LOAD', 'LINENO',
]);

/** Not reserved, and so no start elsewhere, but nothing a condition can hold outside brackets. */
const AFTER_CONDITION = new Set(['THROW', 'ENABLE', 'DISABLE', 'SEND', 'RECEIVE', 'ADD', 'WITH']);

/** ADD starts a statement only in front of these: ADD SIGNATURE TO p. Elsewhere it is ALTER's. */
const ADDED = new Set(['SIGNATURE', 'COUNTER', 'SENSITIVITY']);

/** After these, IF EXISTS belongs to a DROP, or an ALTER TABLE that drops. */
const DROPPED_IF = new Set([
    'TABLE', 'VIEW', 'INDEX', 'COLUMN', 'CONSTRAINT', 'PROC', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'SCHEMA', 'DATABASE',
    'USER', 'ROLE', 'TYPE', 'SEQUENCE', 'SYNONYM', 'STATISTICS', 'RULE', 'DEFAULT', 'ASSEMBLY', 'AGGREGATE', 'POLICY',
]);

/** After DROP or ALTER inside an ALTER, these name an object of its own, so it is the next statement. */
const OBJECTS = new Set([
    'TABLE', 'VIEW', 'PROC', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'INDEX', 'DATABASE', 'SCHEMA', 'USER', 'LOGIN', 'ROLE',
    'TYPE', 'SEQUENCE', 'SYNONYM', 'STATISTICS', 'ASSEMBLY', 'AUTHORIZATION', 'SECURITY', 'SERVER', 'PARTITION',
]);

/** What an ALTER changes with a SET of its own. */
const SETS = new Set(['DATABASE', 'SERVER', 'FULLTEXT', 'EXTERNAL']);

/** Made by a CREATE that must be alone in its batch: its body runs to the end of it. */
const WHOLE_BATCH = new Set(['PROC', 'PROCEDURE', 'FUNCTION', 'TRIGGER']);

/** In an ALTER DATABASE, SERVER or FULLTEXT INDEX, what stands where its own SET would. */
const ALTERS_ALREADY = new Set([
    'ADD', 'MODIFY', 'REMOVE', 'COLLATE', 'ENABLE', 'DISABLE', 'DROP', 'ALTER', 'CLEAR', 'WITH', 'START', 'STOP', 'PAUSE',
    'RESUME', 'STATE', 'SET', 'REBUILD', 'REORGANIZE', 'PERFORM', 'FAILOVER',
]);

const word = (t: SqlToken | undefined): string => (t?.kind === 'word' ? t.value : '');
const punct = (t: SqlToken | undefined, value: string): boolean => t?.kind === 'punct' && t.value === value;

/** What an `CREATE OR ALTER x`, `CREATE x` or `ALTER x` at `i` makes or changes. */
function objectWord(tokens: SqlToken[], i: number): string {
    return word(tokens[i + 1]) === 'OR' && word(tokens[i + 2]) === 'ALTER' ? word(tokens[i + 3]) : word(tokens[i + 1]);
}

class Reader {
    constructor(
        private readonly tokens: SqlToken[],
        private readonly end: number,
    ) {}

    /** Past any `;`. */
    past(i: number): number {
        while (i < this.end && punct(this.tokens[i], ';')) i++;
        return i;
    }

    /** The statement at `i`, adding what it runs to `parts`. Returns where it ends. */
    statement(i: number, parts: TsqlPart[], nesting = 0): number {
        const { tokens, end } = this;
        const first = word(tokens[i]);
        // LiteDB's own EXPLAIN, which T-SQL has none of: at the very start, all of what it explains is its own.
        if (first === 'EXPLAIN' && i === 0 && i + 1 < end) {
            const to = this.statement(i + 1, [], nesting + 1);
            parts.push({ from: i, to });
            return to;
        }
        // Deeper than anyone writes: the rest is one part, which reads as unknown.
        if (nesting > 200) {
            parts.push({ from: i, to: end });
            return end;
        }
        if (first === 'BEGIN' && !['TRAN', 'TRANSACTION', 'DISTRIBUTED', 'DIALOG', 'CONVERSATION'].includes(word(tokens[i + 1]))) {
            return this.block(i, parts, nesting);
        }
        if (first === 'IF' || first === 'WHILE') {
            // The condition runs to the first word that starts a statement.
            let at = i + 1;
            // The words that elsewhere need a `;` before them do not here.
            const starts = (n: number) =>
                tokens[n].depth === tokens[i].depth &&
                (STARTS.has(word(tokens[n])) || AFTER_CONDITION.has(word(tokens[n])) || word(tokens[n + 1]) === 'CONVERSATION');
            while (at < end && !starts(at) && !punct(tokens[at], ';')) at++;
            if (at >= end || punct(tokens[at], ';')) return at;
            at = this.statement(at, parts, nesting + 1);
            const after = this.past(at);
            if (first === 'IF' && word(tokens[after]) === 'ELSE' && after + 1 < end) return this.statement(after + 1, parts, nesting + 1);
            return at;
        }
        // name: marks a place for GOTO, and a statement follows it.
        if (tokens[i].kind === 'word' && punct(tokens[i + 1], ':') && !punct(tokens[i + 2], ':') && !STARTS.has(first)) {
            return i + 2 < end ? this.statement(i + 2, parts, nesting + 1) : end;
        }
        const to = this.plain(i);
        parts.push({ from: i, to });
        return to;
    }

    /** BEGIN ... END, and BEGIN TRY ... END TRY with the BEGIN CATCH after it. */
    private block(i: number, parts: TsqlPart[], nesting: number): number {
        const { tokens, end } = this;
        const kind = ['TRY', 'CATCH'].includes(word(tokens[i + 1])) ? word(tokens[i + 1]) : '';
        let at = this.past(i + (kind ? 2 : 1));
        while (at < end && word(tokens[at]) !== 'END') {
            const next = this.statement(at, parts, nesting + 1);
            // Something no statement starts with: step over it rather than stand still.
            at = this.past(Math.max(next, at + 1));
        }
        at = Math.min(end, at + (kind && word(tokens[at + 1]) === kind ? 2 : 1));
        const after = this.past(at);
        if (kind === 'TRY' && word(tokens[after]) === 'BEGIN' && word(tokens[after + 1]) === 'CATCH') return this.block(after, parts, nesting);
        return at;
    }

    /** A statement with no other inside: up to a `;` or the word that starts the next. */
    private plain(i: number): number {
        const { tokens, end } = this;
        let verb = word(tokens[i]);
        if ((verb === 'CREATE' || verb === 'ALTER') && WHOLE_BATCH.has(objectWord(tokens, i))) return end;
        const depth = tokens[i].depth;
        const made = verb === 'CREATE' || verb === 'ALTER' ? objectWord(tokens, i) : '';
        /** WITH a AS (...): the verb is still to come. */
        let waiting = verb === 'WITH';
        /** An INSERT's rows: one SELECT or EXEC belongs to it. */
        let source = false;
        /** An UPDATE's SET, which UPDATE STATISTICS has none of. */
        let set = verb === 'UPDATE' && word(tokens[i + 1]) === 'STATISTICS';
        /** Past a REFERENCES, ON DELETE and ON UPDATE are the foreign key's. */
        let references = false;
        /** An ALTER has said what it changes, so a SET is the next statement. */
        let altered = false;
        /** GRANT SELECT, INSERT ON: up to ON or TO these are permissions. */
        let granting = ['GRANT', 'REVOKE', 'DENY'].includes(verb);
        let cases = 0;
        for (let at = i + 1; at < end; at++) {
            const t = tokens[at];
            if (t.depth !== depth) continue;
            if (punct(t, ';')) return at;
            const w = word(t);
            if (!w) continue;
            const before = word(tokens[at - 1]);
            const after = word(tokens[at + 1]);
            if (w === 'CASE') cases++;
            else if (w === 'END') {
                if (cases === 0) return at;
                cases--;
            } else if (w === 'ELSE') {
                if (cases === 0) return at;
            } else if (granting && ['ON', 'TO', 'FROM'].includes(w)) {
                granting = false;
            } else if (w === 'VALUES') {
                source = true;
            } else if (w === 'REFERENCES') {
                references = true;
            }
            if (!STARTS.has(w) && !(w === 'ADD' && ADDED.has(after))) {
                if (ALTERS_ALREADY.has(w)) altered = true;
                continue;
            }
            if (granting) continue;
            if (waiting && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(w)) {
                waiting = false;
                verb = w;
                continue;
            }
            if (!belongs(w)) return at;
            if (ALTERS_ALREADY.has(w)) altered = true;

            function belongs(start: string): boolean {
                switch (start) {
                    case 'SELECT':
                        if (['UNION', 'EXCEPT', 'INTERSECT', 'AS', 'FOR'].includes(before)) return true;
                        if (before === 'ALL' && word(tokens[at - 2]) === 'UNION') return true;
                        // CREATE VIEW v AS WITH a AS (...) SELECT: the first SELECT is still the view's.
                        if (made === 'VIEW' && !source) {
                            source = true;
                            return true;
                        }
                        if (verb !== 'INSERT' || source) return false;
                        source = true;
                        return true;
                    case 'EXEC':
                    case 'EXECUTE':
                        if (before === 'WITH') return true;
                        if (verb !== 'INSERT' || source) return false;
                        source = true;
                        return true;
                    case 'SET':
                        // UPDATE t SET, and MERGE's WHEN MATCHED THEN UPDATE SET.
                        if (verb === 'MERGE') return before === 'UPDATE';
                        if (verb === 'UPDATE' && !set) {
                            set = true;
                            return true;
                        }
                        if (references && word(tokens[at - 2]) === 'ON') return ['NULL', 'DEFAULT'].includes(after);
                        // ALTER TABLE t SET (...), ALTER DATABASE d SET ....
                        return verb === 'ALTER' && (punct(tokens[at + 1], '(') || (SETS.has(made) && !altered));
                    case 'INSERT':
                    case 'UPDATE':
                    case 'DELETE':
                        if (verb === 'MERGE' && before === 'THEN') return true;
                        if (start === 'INSERT' && before === 'BULK' && at === i + 1) return true;
                        // ADD BLOCK PREDICATE f(a) ON t AFTER INSERT.
                        if (made === 'SECURITY' && ['AFTER', 'BEFORE'].includes(before)) return true;
                        // DECLARE c CURSOR FOR SELECT ... FOR UPDATE.
                        if (start === 'UPDATE' && before === 'FOR') return verb === 'DECLARE' || verb === 'SET';
                        // `SET NOCOUNT ON DELETE FROM t` is two statements.
                        return references && before === 'ON' && ['CASCADE', 'NO', 'SET'].includes(after);
                    case 'MERGE':
                        return after === 'JOIN' || after === 'UNION' || (made === 'PARTITION' && after === 'RANGE');
                    case 'CREATE':
                        // CREATE SCHEMA s CREATE TABLE t (...) makes the table in it.
                        if (made === 'AVAILABILITY') return before === 'GRANT' || before === 'DENY';
                        return verb === 'CREATE' && made === 'SCHEMA';
                    case 'ALTER':
                    case 'DROP':
                        if (start === 'ALTER' && verb === 'CREATE' && at === i + 2 && before === 'OR') return true;
                        return verb === 'ALTER' && !OBJECTS.has(after);
                    case 'IF':
                        return after === 'EXISTS' && DROPPED_IF.has(before) && (verb === 'DROP' || verb === 'ALTER');
                    case 'GRANT':
                    case 'REVOKE':
                    case 'DENY':
                    case 'ROLLBACK':
                        if (made === 'AVAILABILITY' && start !== 'ROLLBACK') return after === 'CREATE';
                        return before === 'WITH' || (start !== 'ROLLBACK' && verb === 'CREATE' && made === 'SCHEMA');
                    case 'FETCH':
                        return before === 'ROWS' || before === 'ROW';
                    case 'RECONFIGURE':
                        return before === 'GOVERNOR';
                    case 'REVERT':
                        return before === 'NO';
                    default:
                        return false;
                }
            }
        }
        return end;
    }
}

/**
 * GO, which the tools end a batch with and the server never sees: alone on
 * its line. `GO 5` runs the batch five times, which LiteDB does not do, so
 * that one stays as a statement and is refused rather than run once.
 */
function batches(script: string, tokens: SqlToken[]): TsqlPart[] {
    const out: TsqlPart[] = [];
    let from = 0;
    tokens.forEach((t, i) => {
        if (word(t) !== 'GO') return;
        const lineStart = Math.max(script.lastIndexOf('\n', t.start - 1), script.lastIndexOf('\r', t.start - 1)) + 1;
        const after = script.slice(t.end);
        const rest = after.slice(0, /[\r\n]|$/.exec(after)?.index);
        const next = tokens[i + 1];
        const alone = !(tokens[i - 1]?.end > lineStart) && !(next && next.start < t.end + rest.length && !punct(next, ';'));
        if (!alone) return;
        out.push({ from, to: i });
        from = i + 1;
    });
    out.push({ from, to: tokens.length });
    return out;
}

/** The parts of one statement's tokens, or of several that run together. */
export function tsqlParts(tokens: SqlToken[]): TsqlPart[] {
    const reader = new Reader(tokens, tokens.length);
    const parts: TsqlPart[] = [];
    for (let i = reader.past(0); i < tokens.length; i = reader.past(i)) i = Math.max(reader.statement(i, parts), i + 1);
    return parts;
}

/**
 * The statements of a script, as token indexes, each to be sent on its own.
 *
 * A variable lives as long as its batch, so from a DECLARE on the rest of the
 * batch goes together; so does a batch with a label in it, which a GOTO may
 * be looking for.
 */
export function tsqlStatements(script: string, tokens: SqlToken[]): TsqlSpan[] {
    const out: TsqlSpan[] = [];
    for (const batch of batches(script, tokens)) {
        const reader = new Reader(tokens, batch.to);
        const together = tokens.slice(batch.from, batch.to).some((t, n) => word(t) === 'GOTO' && t.depth === 0 && !punct(tokens[batch.from + n - 1], '.'));
        for (let i = reader.past(batch.from); i < batch.to; i = reader.past(i)) {
            const from = i;
            const parts: TsqlPart[] = [];
            const sticky = together || word(tokens[i]) === 'DECLARE';
            i = Math.max(reader.statement(i, parts), i + 1);
            if (sticky) {
                for (i = reader.past(i); i < batch.to; i = reader.past(i)) i = Math.max(reader.statement(i, parts), i + 1);
            }
            // A `;` at the very end is not part of it.
            let to = Math.min(i, batch.to);
            while (to > from + 1 && punct(tokens[to - 1], ';')) to--;
            out.push({ from, to, parts });
        }
    }
    return out;
}
