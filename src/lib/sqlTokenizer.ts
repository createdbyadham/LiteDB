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

import type { SqlDialect } from './schemaTypes';

/**
 * How to read the text. The engines disagree on where a comment or a string
 * ends, and reading one engine's SQL by another's rules can hide a statement
 * inside what looks like a string. Without a dialect, SQLite's rules apply.
 */
export interface Reading {
    dialect?: SqlDialect;
    /**
     * MySQL, where the server's sql_mode decides what a backslash does in
     * quotes: escapes in both kinds (the default), in single quotes only
     * (ANSI_QUOTES), or in neither (NO_BACKSLASH_ESCAPES).
     */
    backslash?: 'both' | 'single' | 'none';
}

/** The sql_mode readings of a MySQL script that differ from the default one. */
export const OTHER_MYSQL_READINGS: readonly Reading[] = [
    { dialect: 'mysql', backslash: 'single' },
    { dialect: 'mysql', backslash: 'none' },
];

/** Stands for a MySQL executable comment, whose contents the server may run. */
export const EXECUTABLE_COMMENT = '/*!';

export type TokenKind =
    /** A bare keyword or unquoted identifier. Uppercased in `value`. */
    | 'word'
    /** A quoted identifier: "col", `col`, [col]. Never matched as a keyword. */
    | 'ident'
    /** A string literal, including Postgres dollar-quoted bodies. */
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
}

const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_$]/;
/** MySQL names may also hold $ first, and letters beyond ASCII. */
const MYSQL_WORD_START = /[A-Za-z_$\u0080-\uffff]/;
const MYSQL_WORD_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const DIGIT = /[0-9]/;
const WHITESPACE = /\s/;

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
    const escapes = reading.backslash ?? 'both';
    const wordStart = mysql ? MYSQL_WORD_START : WORD_START;
    const wordChar = mysql ? MYSQL_WORD_CHAR : WORD_CHAR;
    const tokens: SqlToken[] = [];
    const n = sql.length;
    let i = 0;
    let depth = 0;

    while (i < n) {
        const ch = sql[i];

        if (WHITESPACE.test(ch)) {
            i++;
            continue;
        }

        // -- line comment. MySQL wants a space or control character after it:
        // `5 --1` there is 5 minus -1.
        if (ch === '-' && sql[i + 1] === '-' && (!mysql || i + 2 >= n || sql.charCodeAt(i + 2) <= 32)) {
            while (i < n && sql[i] !== '\n') i++;
            continue;
        }

        // # line comment, MySQL only. Elsewhere it is an operator.
        if (mysql && ch === '#') {
            while (i < n && sql[i] !== '\n') i++;
            continue;
        }

        // /* block comment */. Nested in Postgres only: ending one early can
        // leave an apostrophe that swallows the statements after it.
        if (ch === '/' && sql[i + 1] === '*') {
            const start = i;
            if (postgres) {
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

        // $tag$ dollar-quoted string $tag$ (Postgres). Checked before the
        // number and word branches because the tag may be empty ($$...$$).
        if (ch === '$' && !mysql) {
            const opener = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
            if (opener) {
                const tag = opener[0];
                const close = sql.indexOf(tag, i + tag.length);
                const end = close === -1 ? n : close + tag.length;
                tokens.push({ value: sql.slice(i, end), kind: 'string', depth, start: i, end });
                i = end;
                continue;
            }
        }

        // 'string literal', with '' as the escape. A backslash escapes too in
        // MySQL, whose "double quotes" are strings as well, and in a Postgres
        // E'string'.
        if (ch === "'" || (mysql && ch === '"')) {
            const start = i;
            const before = tokens[tokens.length - 1];
            const eString =
                postgres && before?.kind === 'word' && before.value === 'E' && before.end === start;
            const slash =
                eString || (mysql && (escapes === 'both' || (escapes === 'single' && ch === "'")));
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
                    i++;
                    break;
                }
                i++;
            }
            i = Math.min(i, n);
            tokens.push({ value: sql.slice(start, i), kind: 'string', depth, start, end: i });
            continue;
        }

        // Quoted identifier. Emitted as `ident`, never `word`, so a column
        // named "delete" cannot be mistaken for the statement verb.
        // [name] is SQLite's alone; elsewhere a bracket indexes an array, or is an error.
        const closer = ch === '[' && (mysql || postgres) ? undefined : IDENT_QUOTES[ch];
        if (closer && !(postgres && ch === '`')) {
            const start = i;
            i++;
            let inner = '';
            while (i < n) {
                if (sql[i] === closer) {
                    if (closer !== ']' && sql[i + 1] === closer) {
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
            while (i < n && /[0-9.eE+-]/.test(sql[i])) {
                // Only consume a sign when it is part of an exponent.
                if ((sql[i] === '+' || sql[i] === '-') && !/[eE]/.test(sql[i - 1])) break;
                i++;
            }
            tokens.push({ value: sql.slice(start, i), kind: 'number', depth, start, end: i });
            continue;
        }

        if (wordStart.test(ch)) {
            const start = i;
            while (i < n && wordChar.test(sql[i])) i++;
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

export interface SplitStatement {
    /** Statement text as the user wrote it, trimmed, semicolon removed. */
    sql: string;
    /** Offset of `sql` within the original script, for error reporting. */
    start: number;
    tokens: SqlToken[];
}

/**
 * Split a script into statements on top-level semicolons.
 *
 * Replaces the naive `script.split(';')` the editor used, which split
 * `SELECT ';'` into two statements and would have handed the classifier
 * fragments to guess at.
 */
export function splitStatements(script: string, how: SqlDialect | Reading = {}): SplitStatement[] {
    const tokens = tokenize(script, how);
    const statements: SplitStatement[] = [];

    let current: SqlToken[] = [];

    const flush = (end: number): void => {
        if (current.length === 0) return;
        const from = current[0].start;
        const sql = script.slice(from, end).trim();
        if (sql) statements.push({ sql, start: from, tokens: current });
        current = [];
    };

    for (const token of tokens) {
        if (token.kind === 'punct' && token.value === ';' && token.depth === 0) {
            flush(token.start);
            continue;
        }
        current.push(token);
    }
    // A script ending in `;` leaves `current` empty, so this yields nothing,
    // a trailing semicolon must not produce a phantom statement.
    flush(script.length);

    return statements;
}
