// What the engines spell differently in the SQL LiteDB writes itself: names,
// strings, and how a query stops after so many rows. One place, so a query
// built for the grid, for Undo and for an agent is right on all five.
//
// Free of browser, Tauri and Node imports: the app, the MCP server and the
// self-tests share it.

import type { SqlDialect } from './schemaTypes';

export const DIALECT_NAMES: Record<SqlDialect, string> = {
    sqlite: 'SQLite',
    postgres: 'PostgreSQL',
    mysql: 'MySQL',
    mssql: 'SQL Server',
    oracle: 'Oracle',
};

/** What a prompt calls the database, so a model writes that dialect and not its neighbour's. */
export const DIALECT_IN_PROMPT: Record<SqlDialect, string> = {
    sqlite: 'sqlite',
    postgres: 'postgres',
    mysql: 'mysql',
    mssql: 'Microsoft SQL Server (T-SQL)',
    oracle: 'Oracle Database (Oracle SQL)',
};

/**
 * What models trip over most in the two dialects they see less of. The other
 * three have none: their prompts are what the benchmark measured.
 */
export const DIALECT_NOTE: Partial<Record<SqlDialect, string>> = {
    mssql: 'Limit rows with SELECT TOP (n), or ORDER BY ... OFFSET n ROWS FETCH NEXT n ROWS ONLY. There is no LIMIT.',
    oracle: "Limit rows with FETCH FIRST n ROWS ONLY. There is no LIMIT, no AS before a table alias, and an empty string is NULL. Write dates as DATE '2026-01-31'.",
};

/** What opens a transaction when each statement is sent by itself. */
export const openTransaction = (dialect: SqlDialect): string =>
    dialect === 'mssql' ? 'BEGIN TRANSACTION' : dialect === 'oracle' ? 'SET TRANSACTION READ WRITE' : 'BEGIN';

/** A server, with schemas, sign-in and more than one database, rather than a file. */
export const isServer = (dialect: SqlDialect): boolean => dialect !== 'sqlite';

/**
 * A name in the dialect's own quotes. SQL Server takes double quotes only
 * while QUOTED_IDENTIFIER is on, which a script can turn off, and brackets
 * always.
 */
export function quoteName(name: string, dialect: SqlDialect): string {
    if (dialect === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
    if (dialect === 'mssql') return `[${name.replace(/]/g, ']]')}]`;
    // Oracle has no way to write a double quote inside a name.
    if (dialect === 'oracle' && name.includes('"')) throw new Error(`Oracle does not allow a double quote in a name: ${name}`);
    return `"${name.replace(/"/g, '""')}"`;
}

/** Oracle takes a string of up to 4,000 bytes in SQL text; the rest has to be joined on. */
const ORACLE_STRING_BYTES = 4000;

const utf8Length = (text: string): number => {
    let bytes = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    return bytes;
};

/** Text cut into parts of at most `max` bytes, never through a character. */
function byBytes(text: string, max: number): string[] {
    const parts: string[] = [];
    let part = '';
    let bytes = 0;
    for (const ch of text) {
        const size = utf8Length(ch);
        if (bytes + size > max) {
            parts.push(part);
            part = '';
            bytes = 0;
        }
        part += ch;
        bytes += size;
    }
    parts.push(part);
    return parts;
}

/**
 * Text as a SQL string literal. MySQL reads a backslash in a string as an
 * escape, so it is doubled there. SQL Server's plain strings hold only the
 * database's code page, so letters outside it would turn into `?`: N'...'
 * keeps them.
 */
export function textLiteral(text: string, dialect: SqlDialect): string {
    if (text.includes('\0')) throw new Error('Text containing a NUL character cannot be written as SQL.');
    const quoted = (part: string) => `'${part.replace(/'/g, "''")}'`;
    switch (dialect) {
        case 'mysql':
            return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
        case 'mssql':
            // A backslash at the end of a line joins it to the next, inside a
            // string too, and before a lone carriage return it is dropped, so
            // the two are written apart. MAX, or a long one is cut.
            if (/\\[\r\n]/.test(text)) {
                const parts = text.replace(/\\(?=[\r\n])/g, '\\\0').split('\0');
                return `(CAST(N'' AS NVARCHAR(MAX)) + ${parts.map((p) => `N${quoted(p)}`).join(' + ')})`;
            }
            return `N${quoted(text)}`;
        case 'oracle':
            if (utf8Length(text) <= ORACLE_STRING_BYTES) return quoted(text);
            return `(${byBytes(text, ORACLE_STRING_BYTES).map((p) => `TO_CLOB(${quoted(p)})`).join(' || ')})`;
        default:
            return quoted(text);
    }
}

export interface SelectParts {
    /** What to select: `*`, or a list. */
    columns: string;
    /** Everything from FROM on, up to and with any ORDER BY. */
    from: string;
    distinct?: boolean;
}

/** A SELECT that stops after `rows` rows. */
export function firstRows({ columns, from, distinct }: SelectParts, rows: number, dialect: SqlDialect): string {
    const select = distinct ? 'SELECT DISTINCT' : 'SELECT';
    if (dialect === 'mssql') return `${select} TOP (${rows}) ${columns} ${from}`;
    return `${select} ${columns} ${from}${dialect === 'oracle' ? ` FETCH FIRST ${rows} ROWS ONLY` : ` LIMIT ${rows}`}`;
}

/** One page of a SELECT, for the end of it. SQL Server pages only a query that says its order. */
export function pageClause(limit: number, offset: number, dialect: SqlDialect, ordered: boolean): string {
    if (dialect === 'mssql') return `${ordered ? '' : ' ORDER BY (SELECT NULL)'} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`;
    if (dialect === 'oracle') return ` OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`;
    return ` LIMIT ${limit} OFFSET ${offset}`;
}

/** A query's result as a table in FROM. Oracle refuses AS there; the others need no AS either. */
export const asTable = (query: string, name: string): string => `(${query}) ${name}`;

/** How many rows a table has, counted no further than `most`. */
export function countUpTo(from: string, most: number, dialect: SqlDialect): string {
    return `SELECT COUNT(*) FROM ${asTable(firstRows({ columns: '1 AS litedb_one', from: `FROM ${from}` }, most, dialect), 'litedb_n')}`;
}

/** Text of a value, whatever its type, for comparing with text. */
export function castToText(expression: string, dialect: SqlDialect): string {
    switch (dialect) {
        case 'mysql':
            return `CAST(${expression} AS CHAR)`;
        case 'mssql':
            return `CAST(${expression} AS NVARCHAR(MAX))`;
        case 'oracle':
            return `TO_CHAR(${expression})`;
        default:
            return `CAST(${expression} AS TEXT)`;
    }
}
