// A small SQL tokenizer, shared by the statement classifier and the read-only
// guard.
//
// Everything the write-safety layer promises rests on reading SQL correctly.
// Splitting on a bare `;` is wrong the moment a semicolon appears inside a
// string literal, and matching keywords with a regex is wrong the moment a
// column is named "delete". Both mistakes fail open, the statement runs
// anyway, classified as something safer than it is, so they are worth the
// hundred lines it takes to avoid them.
//
// This is deliberately not a parser. It knows where strings, comments,
// identifiers and parentheses begin and end, and nothing about grammar. That
// is enough to split statements, find a leading verb, and tell a top-level
// WHERE from one buried in a subquery.
//
// Kept free of browser, Tauri and network imports so the eval harness can
// exercise it directly.

import { oracleStatements } from './plsql';
import type { SqlDialect } from './schemaTypes';
import { tsqlStatements } from './tsql';

/**
 * How to read the text. The engines disagree on where a comment or a string
 * ends, and reading one engine's SQL by another's rules can hide a statement
 * inside what looks like a string. Without a dialect, SQLite's rules apply:
 * a caller that gates on the reading and does not know the engine reads it
 * every way, as classifyScript does.
 */
export interface Reading {
    dialect?: SqlDialect;
    /**
     * MySQL, where the server's sql_mode decides what a backslash does in
     * quotes: escapes in both kinds (the default), in single quotes only
     * (ANSI_QUOTES), or in neither (NO_BACKSLASH_ESCAPES).
     *
     * Postgres, where standard_conforming_strings decides it for a plain
     * '...' string: left out, only an E'...' string takes backslash escapes,
     * as with the setting on (the default); 'single' or 'both', a plain
     * string takes them too, as with it off.
     */
    backslash?: 'both' | 'single' | 'none';
}

/** The sql_mode readings of a MySQL script that differ from the default one. */
export const OTHER_MYSQL_READINGS: readonly Reading[] = [
    { dialect: 'mysql', backslash: 'single' },
    { dialect: 'mysql', backslash: 'none' },
];

/**
 * Postgres with standard_conforming_strings off, which a role, a database,
 * the server or the session can set: a backslash escapes in every string.
 */
export const OTHER_POSTGRES_READINGS: readonly Reading[] = [{ dialect: 'postgres', backslash: 'single' }];

/** Stands for a MySQL executable comment, whose contents the server may run. */
export const EXECUTABLE_COMMENT = '/*!';

export type TokenKind =
    /** A bare keyword or unquoted identifier. Uppercased in `value`. */
    | 'word'
    /** A quoted identifier: "col", `col`, [col]. Never matched as a keyword. */
    | 'ident'
    /**
     * A string literal, including Postgres dollar-quoted bodies and Oracle's
     * q'[...]'. SQL Server's N'...' is the word N and a string. Also a
     * SQLite parameter, $name, :name, @name or #name, which stands for one.
     */
    | 'string'
    | 'number'
    | 'punct';

export interface SqlToken {
    /** Uppercased for `word`; the unquoted text for `ident`; raw otherwise. */
    value: string;
    kind: TokenKind;
    /**
     * Parenthesis nesting depth. `(` and `)` both report the depth *outside*
     * the group they delimit, so a token at depth 0 is genuinely top-level.
     */
    depth: number;
    start: number;
    end: number;
    /** A string that runs to the end of the text without its closing quote. */
    unterminated?: true;
}

// Every engine takes any character past ASCII as part of a name, a no-break
// space included: `t AS a\u00A0WHERE` names an alias and has no WHERE, and in
// Postgres `é$x$` is a name, where `$x$` alone would open a string.
const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
/** MySQL names may also start with $. */
const MYSQL_WORD_START = /[A-Za-z_$\u0080-\uffff]/;
const DIGIT = /[0-9]/;
/** Space between tokens, ASCII alone for the same reason. */
const SPACE = /[ \t\n\v\f\r]/;
/** SQLite skips a byte order mark as space, and refuses a vertical tab. */
const SQLITE_SPACE = /[ \t\n\f\r\uFEFF]/;
/**
 * What SQL Server takes for a space, found by trying every character on a
 * 2022 server: control characters, the no-break space and Unicode's others.
 * Read as part of a name, one would hide the word after it: `a\u00A0DROP`.
 */
const isMssqlSpace = (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    return code <= 0x20 || (code >= 0x80 && /[\u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000]/.test(ch));
};
/** The same for Oracle 23, which knows only one past ASCII. */
const ORACLE_SPACE = /[ \t\n\v\f\r\u3000]/;
/** A currency sign, which in SQL Server starts a number: `\u20AC5DROP` is 5 euros, then DROP. */
const MSSQL_MONEY = /[$\u00a2-\u00a5\u09f2\u09f3\u0e3f\u17db\u20a0-\u20b1\ufdfc\ufe69\uff04\uffe0\uffe1\uffe5\uffe6]/;
/** SQL Server names may hold @, # and $, and start with the first two: @total, #temp, @@ROWCOUNT. */
const MSSQL_WORD_START = /[A-Za-z_@#\u0080-\uffff]/;
const MSSQL_WORD_CHAR = /[A-Za-z0-9_@#$\u0080-\uffff]/;
const ORACLE_WORD_START = /[A-Za-z\u0080-\uffff]/;
const ORACLE_WORD_CHAR = /[A-Za-z0-9_$#\u0080-\uffff]/;
/** Numbers may run straight into the word after them: `1UPDATE`, `0x1FUPDATE` and `1eEXEC` are two tokens each. Sticky. */
const MSSQL_NUMBER = /0[xX][0-9A-Fa-f]*|\d+(?:\.\d*)?(?:[eE](?:[+-]?\d+)?)?/y;
/** `1..10` in PL/SQL is a range, and 1.5f and 2d are floats. */
const ORACLE_NUMBER = /\d+(?:\.(?!\.)\d*)?(?:[eE][+-]?\d+)?(?:[fFdD](?![A-Za-z0-9_$#]))?/y;
/** Oracle's q'[ ... ]': any character may open it, and a bracket is closed by its partner. */
const ORACLE_Q_CLOSERS: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' };
/** What ends a SQLite parameter's (...): space as its isspace() has it. */
const SQLITE_PARAMETER_STOP = /[ \t\n\v\f\r)]/;
/** A Postgres $tag$: letters, past ASCII too, digits after the first, and _. Sticky, set lastIndex. */
const DOLLAR_TAG = /\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

/** Opening quote character -> closing quote character, for identifiers. */
const IDENT_QUOTES: Record<string, string> = { '"': '"', '`': '`', '[': ']' };

/**
 * Scan `sql` into tokens, discarding whitespace and comments.
 *
 * Unterminated strings and comments run to the end of the input rather than
 * throwing: this is fed model output and user keystrokes, and a half-typed
 * query must still classify as *something* so the gate can refuse it.
 */
export function tokenize(sql: string, how: SqlDialect | Reading = {}): SqlToken[] {
    const reading: Reading = typeof how === 'string' ? { dialect: how } : how;
    const mysql = reading.dialect === 'mysql';
    const postgres = reading.dialect === 'postgres';
    const mssql = reading.dialect === 'mssql';
    const oracle = reading.dialect === 'oracle';
    const sqlite = !mysql && !postgres && !mssql && !oracle;
    const escapes = reading.backslash ?? 'both';
    const wordStart = mysql ? MYSQL_WORD_START : mssql ? MSSQL_WORD_START : oracle ? ORACLE_WORD_START : WORD_START;
    const wordChar = mssql ? MSSQL_WORD_CHAR : oracle ? ORACLE_WORD_CHAR : WORD_CHAR;
    const spaces = sqlite ? SQLITE_SPACE : oracle ? ORACLE_SPACE : SPACE;
    const isSpace = mssql ? isMssqlSpace : (ch: string) => spaces.test(ch);
    const tokens: SqlToken[] = [];
    const n = sql.length;
    let i = 0;
    let depth = 0;

    while (i < n) {
        const ch = sql[i];

        if (isSpace(ch)) {
            i++;
            continue;
        }

        // -- line comment. MySQL wants a space or control character after it,
        // DEL included: `5 --1` there is 5 minus -1. Postgres and SQL Server
        // end one at a carriage return too, the others at a line feed alone.
        if (ch === '-' && sql[i + 1] === '-' && (!mysql || i + 2 >= n || sql.charCodeAt(i + 2) <= 32 || sql.charCodeAt(i + 2) === 127)) {
            while (i < n && sql[i] !== '\n' && !((postgres || mssql) && sql[i] === '\r')) i++;
            continue;
        }

        // # line comment, MySQL only. Elsewhere it is an operator.
        if (mysql && ch === '#') {
            while (i < n && sql[i] !== '\n') i++;
            continue;
        }

        // /* block comment */. Nested in Postgres and SQL Server: ending one early can
        // leave an apostrophe that swallows the statements after it.
        if (ch === '/' && sql[i + 1] === '*') {
            const start = i;
            if (postgres || mssql) {
                let open = 1;
                i += 2;
                while (i < n && open > 0) {
                    if (sql[i] === '/' && sql[i + 1] === '*') {
                        open++;
                        i += 2;
                    } else if (sql[i] === '*' && sql[i + 1] === '/') {
                        open--;
                        i += 2;
                    } else {
                        i++;
                    }
                }
                continue;
            }
            const close = sql.indexOf('*/', i + 2);
            i = close === -1 ? n : close + 2;
            // /*! ... */ and MariaDB's /*M! ... */ are run, not skipped.
            if (mysql && (sql[start + 2] === '!' || (sql[start + 2] === 'M' && sql[start + 3] === '!'))) {
                tokens.push({ value: EXECUTABLE_COMMENT, kind: 'punct', depth, start, end: i });
            }
            continue;
        }

        // $tag$ dollar-quoted string $tag$, Postgres alone. Checked before the
        // number and word branches because the tag may be empty ($$...$$).
        // SQLite reads $x$ as a parameter and MySQL as a name, and both run
        // whatever comes between two of them.
        if (ch === '$' && postgres) {
            DOLLAR_TAG.lastIndex = i;
            const opener = DOLLAR_TAG.exec(sql);
            if (opener) {
                const tag = opener[0];
                const close = sql.indexOf(tag, i + tag.length);
                const end = close === -1 ? n : close + tag.length;
                tokens.push({ value: sql.slice(i, end), kind: 'string', depth, start: i, end, ...(close === -1 ? { unterminated: true } : {}) });
                i = end;
                continue;
            }
        }

        // A SQLite parameter. Written the TCL way, $name(...) runs on to the
        // next ) or space, over quotes, parentheses and semicolons.
        if (sqlite && (ch === '$' || ch === ':' || ch === '@' || ch === '#')) {
            const end = sqliteParameterEnd(sql, i);
            if (end > i) {
                tokens.push({ value: sql.slice(i, end), kind: 'string', depth, start: i, end });
                i = end;
                continue;
            }
        }

        // Oracle's q'[it's]' and nq'...': no quote inside needs doubling.
        if (oracle && /[qQnN]/.test(ch)) {
            const quote = /[nN]/.test(ch) && /[qQ]/.test(sql[i + 1] ?? '') ? i + 2 : /[qQ]/.test(ch) ? i + 1 : -1;
            const opener = sql[quote + 1];
            if (quote > 0 && sql[quote] === "'" && opener !== undefined && !/[ \t\r\n]/.test(opener)) {
                const close = sql.indexOf(`${ORACLE_Q_CLOSERS[opener] ?? opener}'`, quote + 2);
                const end = close === -1 ? n : close + 2;
                tokens.push({ value: sql.slice(i, end), kind: 'string', depth, start: i, end, ...(close === -1 ? { unterminated: true } : {}) });
                i = end;
                continue;
            }
        }

        // 'string literal', with '' as the escape. A backslash escapes too in
        // MySQL, whose "double quotes" are strings as well, and in a Postgres
        // E'string', or any Postgres string read as with
        // standard_conforming_strings off.
        if (ch === "'" || (mysql && ch === '"')) {
            const start = i;
            const before = tokens[tokens.length - 1];
            const eString =
                postgres && before?.kind === 'word' && before.value === 'E' && before.end === start;
            const slash =
                eString ||
                (mysql && (escapes === 'both' || (escapes === 'single' && ch === "'"))) ||
                (postgres && (reading.backslash === 'both' || reading.backslash === 'single'));
            let closed = false;
            i++;
            while (i < n) {
                if (slash && sql[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (sql[i] === ch) {
                    if (sql[i + 1] === ch) {
                        i += 2;
                        continue;
                    }
                    // Postgres carries a string on over a line break to the
                    // next quote, still an E string: E'a'<newline>'\'' is open.
                    const next = eString ? continuedAt(sql, i + 1) : -1;
                    if (next !== -1) {
                        i = next + 1;
                        continue;
                    }
                    i++;
                    closed = true;
                    break;
                }
                i++;
            }
            i = Math.min(i, n);
            tokens.push({ value: sql.slice(start, i), kind: 'string', depth, start, end: i, ...(closed ? {} : { unterminated: true }) });
            continue;
        }

        // Quoted identifier. Emitted as `ident`, never `word`, so a column
        // named "delete" cannot be mistaken for the statement verb.
        // [name] is SQLite's and SQL Server's; elsewhere a bracket indexes an array, or is an error.
        // SQL Server reads "name" as a string while QUOTED_IDENTIFIER is off, which ends in the same place.
        const closer = ch === '[' && !sqlite && !mssql ? undefined : IDENT_QUOTES[ch];
        if (closer && !(ch === '`' && !sqlite && !mysql)) {
            const start = i;
            i++;
            let inner = '';
            while (i < n) {
                if (sql[i] === closer) {
                    if ((closer !== ']' || mssql) && sql[i + 1] === closer) {
                        inner += closer;
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                inner += sql[i];
                i++;
            }
            tokens.push({ value: inner, kind: 'ident', depth, start, end: i });
            continue;
        }

        if (ch === '(') {
            tokens.push({ value: '(', kind: 'punct', depth, start: i, end: i + 1 });
            depth++;
            i++;
            continue;
        }

        if (ch === ')') {
            // Clamp at zero so unbalanced input cannot drive depth negative
            // and make a nested token look top-level.
            depth = Math.max(0, depth - 1);
            tokens.push({ value: ')', kind: 'punct', depth, start: i, end: i + 1 });
            i++;
            continue;
        }

        if (DIGIT.test(ch)) {
            const start = i;
            if (mssql || oracle) {
                const number = mssql ? MSSQL_NUMBER : ORACLE_NUMBER;
                number.lastIndex = i;
                i += number.exec(sql)?.[0].length ?? 1;
                tokens.push({ value: sql.slice(start, i), kind: 'number', depth, start, end: i });
                continue;
            }
            while (i < n && /[0-9.eE+-]/.test(sql[i])) {
                // Only consume a sign when it is part of an exponent.
                if ((sql[i] === '+' || sql[i] === '-') && !/[eE]/.test(sql[i - 1])) break;
                i++;
            }
            tokens.push({ value: sql.slice(start, i), kind: 'number', depth, start, end: i });
            continue;
        }

        // $action and $identity are words in SQL Server; $5 is money.
        const word = mssql && MSSQL_MONEY.test(ch) ? /^\$[A-Za-z_]/.test(sql.slice(i, i + 2)) : wordStart.test(ch);
        if (word) {
            const start = i;
            i++;
            while (i < n && wordChar.test(sql[i]) && !(mssql && isMssqlSpace(sql[i]))) i++;
            tokens.push({
                value: sql.slice(start, i).toUpperCase(),
                kind: 'word',
                depth,
                start,
                end: i,
            });
            continue;
        }

        tokens.push({ value: ch, kind: 'punct', depth, start: i, end: i + 1 });
        i++;
    }

    return tokens;
}

/** Name characters in a SQLite parameter: its IdChar(), with $ and all past ASCII. */
const SQLITE_NAME_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

/**
 * Where the SQLite parameter starting at `at` ends, as SQLite's tokenizer
 * reads it, or `at` when none starts there. Past the name, `(` takes in
 * everything up to the next `)` or space, and `::` joins two names.
 */
function sqliteParameterEnd(sql: string, at: number): number {
    let name = 0;
    let i = at + 1;
    while (i < sql.length) {
        if (SQLITE_NAME_CHAR.test(sql[i])) {
            name++;
            i++;
        } else if (sql[i] === '(' && name > 0) {
            i++;
            while (i < sql.length && !SQLITE_PARAMETER_STOP.test(sql[i])) i++;
            // Ended by a space, SQLite refuses the whole statement.
            return sql[i] === ')' ? i + 1 : i;
        } else if (sql[i] === ':' && sql[i + 1] === ':') {
            i += 2;
        } else {
            break;
        }
    }
    // A lone $, :, @ or # is an error to SQLite; read it as punctuation.
    return name > 0 ? i : at;
}

/**
 * Where a Postgres string closed just before `at` goes on, or -1. Space with
 * a line break in it, and -- comments, may come between its quote and the
 * next, and the two are one string.
 */
function continuedAt(sql: string, at: number): number {
    let i = at;
    const comment = () => {
        if (sql[i] !== '-' || sql[i + 1] !== '-') return false;
        while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
        return true;
    };
    // Before the first line break: spaces, tabs, form feeds and a comment.
    for (;;) {
        if (sql[i] === ' ' || sql[i] === '\t' || sql[i] === '\f') i++;
        else if (!comment()) break;
    }
    if (sql[i] !== '\n' && sql[i] !== '\r') return -1;
    // After it, any space, and comments.
    for (;;) {
        while (i < sql.length && SPACE.test(sql[i])) i++;
        if (!comment()) break;
    }
    return sql[i] === "'" ? i : -1;
}

export interface SplitStatement {
    /** Statement text as the user wrote it, trimmed, semicolon removed. */
    sql: string;
    /** Offset of `sql` within the original script, for error reporting. */
    start: number;
    tokens: SqlToken[];
}

const isWord = (token: SqlToken | undefined, ...words: string[]): boolean =>
    token?.kind === 'word' && words.includes(token.value);

const isPunct = (token: SqlToken | undefined, value: string): boolean =>
    token?.kind === 'punct' && token.value === value;

/**
 * Index of the word naming what a CREATE makes or an ALTER changes, past what
 * may come before it: OR REPLACE, TEMP, MySQL's DEFINER = user, MariaDB's
 * AGGREGATE. TRIGGER in `CREATE TEMP TRIGGER t`, EVENT in `ALTER DEFINER =
 * app EVENT e`. -1 when the statement at `at` is neither.
 */
export function objectAt(tokens: SqlToken[], at = 0): number {
    if (!isWord(tokens[at], 'CREATE', 'ALTER')) return -1;
    let i = at + 1;
    if (isWord(tokens[i], 'OR') && isWord(tokens[i + 1], 'REPLACE')) i += 2;
    if (isWord(tokens[i], 'TEMP', 'TEMPORARY')) i += 1;
    // user, 'user'@'host', `user`@`host`, CURRENT_USER or CURRENT_USER().
    if (isWord(tokens[i], 'DEFINER') && isPunct(tokens[i + 1], '=')) {
        i += 3;
        if (isPunct(tokens[i], '@')) i += 2;
        if (isPunct(tokens[i], '(') && isPunct(tokens[i + 1], ')')) i += 2;
    }
    // MariaDB's CREATE AGGREGATE FUNCTION makes a function. Postgres's CREATE
    // AGGREGATE name makes the aggregate itself.
    if (isWord(tokens[i], 'AGGREGATE') && isWord(tokens[i + 1], 'FUNCTION')) i += 1;
    return i;
}

/**
 * Follows a statement whose body holds statements of its own, each ending in
 * `;`, to tell a `;` inside the body from the one that ends the statement.
 */
interface BodyReader {
    /** Whether a `;` here is inside the body. */
    readonly inside: boolean;
    /** Takes in the statement's next token, `tokens[i]`. */
    read(tokens: SqlToken[], i: number): void;
}

/**
 * A SQLite trigger: BEGIN, statements that each end in `;`, END. The body
 * ends at the first END straight after a `;`, and the statement at the `;`
 * after that, which is how SQLite's own sqlite3_complete() reads it. A CASE's
 * END never follows a `;`, and SQLite lets `begin` and `end` name columns, so
 * counting BEGINs and ENDs could carry the statement past where SQLite ends it.
 *
 * Before the BEGIN, a `;` still ends the statement. A SQLite trigger always
 * reaches its BEGIN before any `;`, so this changes nothing there. A Postgres
 * or MySQL trigger read without a dialect may have no BEGIN at all, and would
 * otherwise run on to the end of the script, taking every statement after it.
 */
function sqliteTrigger(): BodyReader {
    let begun = false;
    let ended = false;
    return {
        get inside() {
            return begun && !ended;
        },
        read(tokens, i) {
            begun ||= isWord(tokens[i], 'BEGIN') && tokens[i].depth === 0;
            ended = isWord(tokens[i], 'END') && isPunct(tokens[i - 1], ';');
        },
    };
}

/**
 * A Postgres routine with a SQL-standard body: BEGIN ATOMIC, statements that
 * each end in `;`, END. The body's END is the first straight after a `;`, or
 * straight after BEGIN ATOMIC when the body is empty; a CASE's END follows an
 * expression. One body cannot hold another, so a BEGIN ATOMIC inside it is a
 * column and its alias, as in `SELECT begin atomic FROM t`. psql counts every
 * BEGIN, CASE and END instead, and `SELECT 1 AS case` then keeps the
 * statement going past the body, over whatever comes next, which the server
 * would run as statements of their own. A dollar-quoted body is one string
 * token and needs none of this.
 */
function postgresRoutine(): BodyReader {
    let inside = false;
    return {
        get inside() {
            return inside;
        },
        read(tokens, i) {
            const token = tokens[i];
            if (token.depth !== 0) return;
            if (!inside) {
                inside = isWord(token, 'BEGIN') && isWord(tokens[i + 1], 'ATOMIC');
            } else if (isWord(token, 'END')) {
                const empty = isWord(tokens[i - 1], 'ATOMIC') && isWord(tokens[i - 2], 'BEGIN');
                if (isPunct(tokens[i - 1], ';') || empty) inside = false;
            }
        },
    };
}

/** The word after END that names the block it closes. */
const MYSQL_BLOCK_ENDS = new Set(['IF', 'CASE', 'LOOP', 'WHILE', 'REPEAT', 'FOR']);

/**
 * Words that put a `begin` where a column or table name goes, not a block:
 * `SELECT begin FROM spans`, `ORDER BY begin`. None comes straight before a
 * block, and no statement in a block starts with one of the words after.
 */
const MYSQL_NAME_BEFORE = new Set([
    'SELECT', 'DISTINCT', 'FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'WHERE', 'AND', 'OR', 'XOR',
    'NOT', 'ON', 'BY', 'AS', 'WHEN', 'CASE', 'RETURN', 'HAVING', 'LIKE', 'BETWEEN',
]);
const MYSQL_NAME_AFTER = new Set([
    'FROM', 'AS', 'AND', 'OR', 'XOR', 'IS', 'IN', 'LIKE', 'BETWEEN', 'DIV', 'MOD', 'REGEXP', 'RLIKE',
    'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'INTO', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'CROSS',
    'NATURAL', 'UNION', 'THEN', 'ELSE', 'WHEN', 'ON', 'USING', 'COLLATE',
]);

/** IF that starts a statement: not IF(a, b, c), nor the IF EXISTS of DROP TABLE IF EXISTS t. */
function startsIf(tokens: SqlToken[], i: number): boolean {
    let j = i + 1;
    if (isWord(tokens[j], 'NOT')) j += 1;
    // IF NOT EXISTS (SELECT ...) THEN tests a subquery; IF NOT EXISTS t names
    // a table, and MariaDB's ADD COLUMN IF NOT EXISTS (a INT) lists columns.
    if (isWord(tokens[j], 'EXISTS')) {
        const inner = tokens[j + 2];
        return isPunct(tokens[j + 1], '(') && (isPunct(inner, '(') || isWord(inner, 'SELECT', 'WITH', 'VALUES', 'TABLE'));
    }
    const group = tokens[i + 1];
    if (!isPunct(group, '(')) return true;
    // A comma in the parentheses makes them arguments.
    for (let k = i + 2; k < tokens.length && tokens[k].depth > group.depth; k++) {
        if (tokens[k].depth === group.depth + 1 && isPunct(tokens[k], ',')) return false;
    }
    return true;
}

/**
 * A MySQL or MariaDB stored program: a trigger, procedure, function or event
 * being created, or an event being altered, whose body may be a block holding
 * statements of its own. Blocks nest: BEGIN ... END, IF ... END IF, CASE ...
 * END CASE, LOOP, WHILE, REPEAT and MariaDB's FOR with END LOOP, END WHILE,
 * END REPEAT and END FOR, and a CASE expression with its plain END. The
 * statement ends at a `;` with no block open.
 *
 * A plain END straight after a `;` closes a BEGIN, since every statement in a
 * block ends in `;`. Anywhere else it ends a CASE expression, or it is a
 * column named `end`. An END closes the nearest block of its kind along with
 * anything still open inside it, so a block misread as opened cannot outlast
 * the END of the block around it. A string the server would read as more
 * than one statement is refused when it is run, in the app and by litedb-mcp.
 */
function mysqlProgram(): BodyReader {
    const open: string[] = [];
    const close = (kind: string) => {
        const at = open.lastIndexOf(kind);
        if (at !== -1) open.length = at;
    };
    return {
        get inside() {
            return open.length > 0;
        },
        read(tokens, i) {
            const token = tokens[i];
            if (token.kind !== 'word' || token.depth !== 0) return;
            const before = tokens[i - 1];
            const after = tokens[i + 1];
            // NEW.end is a column, and the IF of END IF closes rather than opens.
            if (isPunct(before, '.') || (isWord(before, 'END') && MYSQL_BLOCK_ENDS.has(token.value))) return;
            switch (token.value) {
                case 'END': {
                    // BEGIN END, and MariaDB's BEGIN NOT ATOMIC END, are empty blocks.
                    const empty = isWord(before, 'BEGIN', 'ATOMIC') && open[open.length - 1] === 'BEGIN';
                    if (after?.kind === 'word' && MYSQL_BLOCK_ENDS.has(after.value)) close(after.value);
                    else if (isPunct(before, ';') || empty) close('BEGIN');
                    else if (open[open.length - 1] === 'CASE') open.pop();
                    return;
                }
                case 'BEGIN': {
                    // Beside punctuation it is a column: SET begin = 1, SELECT begin, end.
                    const column =
                        (before?.kind === 'word' && MYSQL_NAME_BEFORE.has(before.value)) ||
                        (after?.kind === 'word' && MYSQL_NAME_AFTER.has(after.value)) ||
                        (before?.kind === 'punct' && ![';', ':', ')'].includes(before.value)) ||
                        (after?.kind === 'punct' && after.value !== '(');
                    if (!column) open.push('BEGIN');
                    return;
                }
                case 'IF':
                    if (startsIf(tokens, i)) open.push('IF');
                    return;
                case 'REPEAT':
                    // REPEAT('ab', 3) is the string function.
                    if (!isPunct(after, '(')) open.push('REPEAT');
                    return;
                case 'FOR':
                    // FOR i IN 1..3 DO; not FOR EACH ROW, FOR UPDATE or HANDLER FOR.
                    if (isWord(tokens[i + 2], 'IN')) open.push('FOR');
                    return;
                case 'CASE':
                case 'LOOP':
                case 'WHILE':
                    open.push(token.value);
            }
        },
    };
}

/**
 * The reader for a statement starting at `tokens[at]` whose body holds
 * statements of its own, or null for any other statement: a BEGIN, END or
 * COMMIT of its own is a transaction statement, and splits as one.
 */
function bodyReader(tokens: SqlToken[], at: number, dialect?: SqlDialect): BodyReader | null {
    const object = tokens[objectAt(tokens, at)];
    if (dialect === 'mysql') {
        // ALTER EVENT ... DO can give an event a new body.
        const programs = isWord(tokens[at], 'ALTER') ? ['EVENT'] : ['TRIGGER', 'PROCEDURE', 'FUNCTION', 'EVENT'];
        return isWord(object, ...programs) ? mysqlProgram() : null;
    }
    if (dialect === 'postgres') {
        return isWord(tokens[at], 'CREATE') && isWord(object, 'FUNCTION', 'PROCEDURE') ? postgresRoutine() : null;
    }
    // SQLite reads EXPLAIN [QUERY PLAN] CREATE TRIGGER as one statement too.
    let i = at;
    if (isWord(tokens[i], 'EXPLAIN')) i += isWord(tokens[i + 1], 'QUERY') && isWord(tokens[i + 2], 'PLAN') ? 3 : 1;
    return isWord(tokens[i], 'CREATE') && isWord(tokens[objectAt(tokens, i)], 'TRIGGER') ? sqliteTrigger() : null;
}

/**
 * Split a script into statements on top-level semicolons.
 *
 * Replaces the naive `script.split(';')` the editor used, which split
 * `SELECT ';'` into two statements and would have handed the classifier
 * fragments to guess at.
 *
 * A trigger, stored routine or event whose body holds statements stays one
 * statement, semicolons and all. Cut at the first, it reached the engine as
 * an unfinished CREATE, followed by its body's statements run on their own.
 *
 * For SQL Server and Oracle see tsql.ts and plsql.ts. Oracle's PL/SQL needs
 * its last `;`, and SQL Server's MERGE too; the drivers put it back
 * (src-tauri/src/db/mssql.rs, oracle.rs), so here none is ever included.
 */
export function splitStatements(script: string, how: SqlDialect | Reading = {}): SplitStatement[] {
    const tokens = tokenize(script, how);
    const dialect = typeof how === 'string' ? how : how.dialect;
    const statements: SplitStatement[] = [];
    // These two end statements by rules of their own: SQL Server needs no `;`
    // and has GO, and Oracle's blocks are full of `;` and end at a / line.
    if (dialect === 'mssql' || dialect === 'oracle') {
        for (const { from, to } of dialect === 'mssql' ? tsqlStatements(script, tokens) : oracleStatements(script, tokens)) {
            const start = tokens[from].start;
            statements.push({ sql: script.slice(start, tokens[to - 1].end), start, tokens: tokens.slice(from, to) });
        }
        return statements;
    }

    let current: SqlToken[] = [];
    let body: BodyReader | null = null;

    const flush = (end: number): void => {
        if (current.length === 0) return;
        const from = current[0].start;
        const sql = script.slice(from, end).trim();
        if (sql) statements.push({ sql, start: from, tokens: current });
        current = [];
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (current.length === 0) body = bodyReader(tokens, i, dialect);
        if (token.kind === 'punct' && token.value === ';' && token.depth === 0 && !body?.inside) {
            flush(token.start);
            continue;
        }
        body?.read(tokens, i);
        current.push(token);
    }
    // A script ending in `;` leaves `current` empty, so this yields nothing,
    // a trailing semicolon must not produce a phantom statement.
    flush(script.length);

    return statements;
}

/** Whether nothing in the text is left open: no string, comment or bracket would take in what is written after it. */
export function closesItself(sql: string, dialect: SqlDialect): boolean {
    const last = tokenize(`${sql}\n;`, dialect).pop();
    return last?.value === ';' && last.depth === 0;
}
