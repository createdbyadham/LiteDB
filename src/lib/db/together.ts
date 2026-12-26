// Reads asked for in the same moment, sent to the backend as one call.
//
// A preview asks a few small questions about every statement of a script. One
// call each, the time goes into the calls and not into the database. The same
// question asked twice is sent once.

import type { SqlDialect } from '../schemaTypes';
import { closesItself } from '../sqlTokenizer';
import { dbRun, QueryError, type RunOptions, type StatementResult } from './native';

/** Statements per call, so Cancel and the memory of an answer stay within bounds. */
const MOST = 200;

/**
 * Calls at the same time, each on a connection of its own, and the fewest reads
 * worth one. MySQL and Oracle answer a call's reads one message after another.
 */
const SPREAD: Partial<Record<SqlDialect, { calls: number; least: number }>> = { mysql: { calls: 3, least: 4 }, oracle: { calls: 4, least: 1 } };

interface Asked {
    promise: Promise<StatementResult | null>;
    resolve(result: StatementResult | null): void;
    reject(error: unknown): void;
}
type Batch = [string, Asked][];

/** Several reads as one statement, and each one's own answer in what comes back. */
interface Joined {
    sql: string;
    answers(result: StatementResult): StatementResult[] | null;
}

/** Counts, as one SELECT with a row for each. */
const counts = (sqls: string[]): Joined => ({
    sql: sqls.map((sql, i) => `SELECT ${i} AS litedb_i, (${sql}\n) AS litedb_n`).join('\nUNION ALL\n'),
    answers: (result) => {
        const found = new Map(result.rows.map((r) => [Number(r[0]), r[1]]));
        return sqls.every((_, i) => found.has(i)) ? sqls.map((_, i) => ({ ...result, columns: [''], columnTypes: result.columnTypes.slice(1), rows: [[found.get(i)]] })) : null;
    },
});

/** Plans, as one batch the server compiles and does not run, with a mark before each statement's part of the XML. */
const plans = (sqls: string[]): Joined => ({
    sql: `EXPLAIN ${sqls.map((sql, i) => `SELECT ${i} AS litedb_plan;\n${sql.replace(/^\s*EXPLAIN\s/i, '')}\n;`).join('\n')}`,
    answers: (result) => {
        const xml = result.rows.map((r) => String(r[0])).join('');
        const parts = xml.split(/(?=<StmtSimple\b[^>]*\sStatementText="[^"]*SELECT \d+ AS litedb_plan")/).slice(1);
        const mine = parts.map((part) => part.slice(part.indexOf('</StmtSimple>') + '</StmtSimple>'.length));
        return parts.length === sqls.length && parts.every((part, i) => part.includes(`SELECT ${i} AS litedb_plan"`)) ? mine.map((part) => ({ ...result, rows: [[part]] })) : null;
    },
});
const JOINS: [RegExp, (sqls: string[]) => Joined][] = [[/^\s*SELECT\s+COUNT\(\*\)\s+FROM\b/i, counts], [/^\s*EXPLAIN\s/i, plans]];

export function readTogether(id: string, dialect: SqlDialect, options: RunOptions = {}): (sql: string) => Promise<StatementResult | null> {
    let waiting = new Map<string, Asked>();

    const send = async (batch: Batch): Promise<void> => {
        try {
            // Only SQLite goes on after an error. The others end the call there, and in Postgres the transaction the reads share.
            const response = await dbRun(id, batch.map(([sql]) => sql), { ...options, readOnly: true, continueOnError: dialect === 'sqlite' });
            const cancelled = response.errors.find((e) => e.cancelled);
            const left: Batch = [];
            batch.forEach(([sql, asked], i) => {
                const error = response.errors.find((e) => e.statement === i) ?? cancelled;
                if (error) return asked.reject(new QueryError(error));
                const result = response.results.filter((r) => r.statement === i).pop();
                if (result || !response.errors.length) return asked.resolve(result ?? null);
                left.push([sql, asked]);
            });
            // What got no answer because of another one's error is asked again without it.
            if (left.length) void send(left);
        } catch (error) {
            for (const [, asked] of batch) asked.reject(error);
        }
    };

    /**
     * SQL Server takes as long to answer a message as to count some rows, and a
     * read-only run sends it three for each statement. So what can be asked as
     * one is; if that does not work, each on its own, for its own answer or error.
     */
    const join = async (batch: Batch): Promise<void> => {
        const left = new Map(batch);
        const groups = JOINS.flatMap(([like, make]) => {
            const members = [...left].filter(([sql]) => like.test(sql) && closesItself(sql, dialect));
            if (members.length < 2) return [];
            for (const [sql] of members) left.delete(sql);
            return [{ members, joined: make(members.map(([sql]) => sql)) }];
        });
        if (left.size) void send([...left]);
        for (const { members, joined } of groups) {
            void dbRun(id, [joined.sql], { ...options, readOnly: true }).catch(() => null).then((response) => {
                const cancelled = response?.errors.find((e) => e.cancelled);
                if (cancelled) return members.forEach(([, asked]) => asked.reject(new QueryError(cancelled)));
                const result = response && !response.errors.length ? response.results[response.results.length - 1] : undefined;
                const answers = result && !result.truncated ? joined.answers(result) : null;
                if (!answers) return send(members);
                members.forEach(([, asked], i) => asked.resolve(answers[i]));
            });
        }
    };

    return (sql) => {
        const known = waiting.get(sql);
        if (known) return known.promise;
        if (waiting.size === 0) {
            setTimeout(() => {
                const batch = [...waiting];
                waiting = new Map();
                const { calls, least } = SPREAD[dialect] ?? { calls: 1, least: 1 };
                const parts = Math.max(Math.ceil(batch.length / MOST), Math.min(calls, Math.ceil(batch.length / least)));
                for (let part = 0; part < parts; part++) void (dialect === 'mssql' ? join : send)(batch.filter((_, i) => i % parts === part));
            }, 0);
        }
        const asked = {} as Asked;
        asked.promise = new Promise((resolve, reject) => Object.assign(asked, { resolve, reject }));
        waiting.set(sql, asked);
        return asked.promise;
    };
}
