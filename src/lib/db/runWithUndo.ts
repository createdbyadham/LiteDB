// The SQL editor's run, one statement at a time, so each write is saved for
// Undo just before it runs. A script's statements depend on each other: the
// rows the second one changes are the rows as the first one left them, so a
// snapshot of them all taken up front would be wrong.
//
// It keeps the editor's one-call behaviour otherwise: a script in Transaction
// mode is all or nothing (BEGIN first, ROLLBACK on the first error, COMMIT at
// the end), other scripts carry on past a failed statement, Cancel stops the
// run, and the response looks as if the whole script had been sent at once.

import { notAtomic, type StatementClassification } from '@/lib/sqlClassifier';
import { openTransaction } from '@/lib/sqlDialect';
import { UNDO_MAX_ROWS } from '@/lib/undoWrite';
import { beginFor, isSerializationFailure, ISOLATED_TRIES } from '../../../mcp/src/undoCapture';
import type { RunOptions, RunResponse, StatementResult } from './native';
import type { PreparedWrite, UndoCollector } from './undoCapture';

/** Above this, a script runs in one go and its steps are not saved. */
export const UNDO_MAX_STATEMENTS = 200;

export interface ScriptRunner {
    execute(statements: string[], options: RunOptions): Promise<RunResponse>;
}

export interface ScriptRunOptions {
    /** All or nothing. */
    transaction: boolean;
    /** Options every call shares: session, queryId, maxRows. */
    base: RunOptions;
    /** A single statement may stop at the row limit, as a one-call run would. */
    stopAtLimit: boolean;
    /** The editor's session already has a transaction open. */
    inTransaction: boolean;
    /**
     * Per statement, the most rows it may change: what the approval dialog
     * counted. More means the data changed since, and it is rolled back.
     * Not applied inside a transaction you opened, which you commit yourself.
     */
    maxChanges?: (number | null)[];
}

/** Rows a run's results changed; a rewritten INSERT reports them as returned rows. */
function changedBy(response: RunResponse, rewritten: boolean): number {
    return response.results.reduce((n, r) => n + Math.max(r.rowsAffected, rewritten ? r.rows.length : 0), 0);
}

function tooMany(changed: number, limit: number) {
    return {
        statement: 0,
        message:
            `Rolled back, nothing changed: the data changed after you approved. This would change ${changed} rows, ` +
            `more than the ${limit} you approved. Run it again to see the new count.`,
        code: 'TooManyChanges',
        cancelled: false,
        position: null,
    };
}

/** The rows a rewritten INSERT returned are LiteDB's, for Undo; the editor shows a count. */
function asCount(result: StatementResult): StatementResult {
    return {
        ...result,
        columns: [],
        columnTypes: [],
        rows: [],
        returnsRows: false,
        rowsAffected: Math.max(result.rowsAffected, result.rows.length),
        truncated: false,
    };
}

export interface StatementOutcome {
    outcome: 'ok' | 'error' | 'not-run';
    error: string | null;
    /** Rows it changed; null when it did not run or has no such count (DDL, BEGIN). */
    rows: number | null;
}

/** Whether a statement changes rows, so that a count of them means something. */
const COUNTED = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'COPY', 'WITH']);
export const countsRows = (statement: StatementClassification): boolean =>
    statement.kind !== 'read' && COUNTED.has(statement.verb);

/**
 * What became of each statement of a run. They differ: with Transaction off,
 * one that ran stays done when a later one fails, and it has to be logged as
 * done, or nothing would offer to undo it.
 */
export function statementOutcomes(
    statements: StatementClassification[],
    response: Pick<RunResponse, 'results' | 'errors' | 'rolledBack'>,
): StatementOutcome[] {
    return statements.map((statement, i) => {
        const error = response.errors.find((e) => e.statement === i);
        if (error) return { outcome: 'error', error: error.message, rows: null };
        const results = response.results.filter((r) => r.statement === i);
        if (results.length === 0) return { outcome: 'not-run', error: null, rows: null };
        if (response.rolledBack) {
            return { outcome: 'error', error: `Rolled back: ${response.errors[0]?.message ?? 'a later statement failed.'}`, rows: null };
        }
        return { outcome: 'ok', error: null, rows: countsRows(statement) ? results.reduce((n, r) => n + r.rowsAffected, 0) : null };
    });
}

/**
 * One statement with its pictures around it, in a transaction: the one that is
 * open, or one of its own that ends with it.
 */
async function pictured(
    sql: string,
    around: NonNullable<PreparedWrite['around']>,
    extra: RunOptions,
    inTransaction: boolean,
    send: (sqls: string[], extra?: RunOptions) => Promise<RunResponse>,
    cap: { limit: number; rewritten: boolean } | null = null,
): Promise<RunResponse> {
    const whole: RunOptions = { maxRows: UNDO_MAX_ROWS * 2, stopAtLimit: false };
    const look = (first: string[] = []) => send([...first, ...around.queries], whole);
    const rows = (r: RunResponse, skip = 0) => around.queries.map((_, i) => r.results.filter((x) => x.statement === i + skip).pop()?.rows ?? []);
    const back = async (r: RunResponse): Promise<RunResponse> => {
        if (!inTransaction) r.inTransaction = (await send(['ROLLBACK'])).inTransaction;
        return { ...r, errors: r.errors.map((e) => ({ ...e, statement: 0 })), results: r.results.filter((x) => x.statement === 0 && x.columns.length === 0) };
    };
    for (let attempt = 0; ; attempt++) {
        const first = inTransaction ? [] : beginFor(around.dialect, attempt);
        const before = await look(first);
        if (before.errors.length) return { ...(await back(before)), results: [] };
        const response = await send([sql], extra);
        if (!response.errors.length && cap && changedBy(response, cap.rewritten) > cap.limit) {
            response.errors.push(tooMany(changedBy(response, cap.rewritten), cap.limit));
        }
        if (response.errors.length) {
            const again = !inTransaction && attempt < ISOLATED_TRIES && response.errors.some((e) => isSerializationFailure(e.message));
            const failed = await back(response);
            if (again) continue;
            return failed;
        }
        const after = await look();
        if (after.errors.length) return { ...(await back(after)), results: [] };
        if (!inTransaction) {
            const done = await send(['COMMIT']);
            if (done.errors.length) {
                const failed = await back(done);
                if (attempt < ISOLATED_TRIES && done.errors.some((e) => isSerializationFailure(e.message))) continue;
                return { ...failed, results: [] };
            }
            response.inTransaction = done.inTransaction;
        }
        await around.pictures(rows(before, first.length), rows(after));
        return response;
    }
}

export async function runScriptWithUndo(
    client: ScriptRunner,
    statements: StatementClassification[],
    writes: boolean[],
    options: ScriptRunOptions,
    undo: UndoCollector,
): Promise<RunResponse> {
    const merged: RunResponse = { results: [], errors: [], rolledBack: false, inTransaction: options.inTransaction, elapsedMs: 0 };
    const send = async (sqls: string[], extra: RunOptions = {}): Promise<RunResponse> => {
        const response = await client.execute(sqls, { ...options.base, ...extra });
        merged.elapsedMs += response.elapsedMs;
        merged.inTransaction = response.inTransaction;
        return response;
    };

    // Inside a transaction the user opened, the statements simply run in it.
    const wrap = options.transaction && !options.inTransaction;
    const dialect = statements[0]?.dialect ?? 'sqlite';
    if (wrap) {
        const refused = notAtomic(statements.map((s) => s.sql), dialect);
        if (refused) {
            merged.errors.push({ ...refused, code: null, cancelled: false, position: null });
            return merged;
        }
    }
    if (wrap) {
        const begun = await send([openTransaction(dialect)]);
        if (begun.errors.length > 0) {
            merged.errors.push({ ...begun.errors[0], statement: 0 });
            return merged;
        }
    }

    const kept: PreparedWrite[] = [];
    const last = statements.length - 1;
    for (let i = 0; i < statements.length; i++) {
        const open = merged.inTransaction && !wrap;
        undo.setInTransaction(merged.inTransaction, merged.inTransaction && !wrap);
        const prepared = writes[i] ? await undo.prepare(statements[i].sql, { returning: true, around: true, statement: statements[i] }) : null;
        const extra: RunOptions = prepared?.rewritten
            ? { maxRows: UNDO_MAX_ROWS + 1 }
            : { stopAtLimit: options.stopAtLimit && statements.length === 1 };
        const limit = open ? null : (options.maxChanges?.[i] ?? null);
        const rewritten = prepared?.rewritten ?? false;
        let response: RunResponse;
        if (prepared?.around) {
            response = await pictured(prepared.sql, prepared.around, extra, merged.inTransaction, send, limit === null ? null : { limit, rewritten });
        } else if (limit !== null && !merged.inTransaction) {
            // Its own transaction, rolled back by the engine past the limit.
            response = await send([prepared?.sql ?? statements[i].sql], { ...extra, transaction: true, maxChanges: limit });
            for (const error of response.errors) {
                if (error.code === 'TooManyChanges') error.message += ' The data changed after you approved. Run it again to see the new count.';
            }
        } else {
            response = await send([prepared?.sql ?? statements[i].sql], extra);
            // Inside the script's own transaction: the error rolls all of it back below.
            if (limit !== null && response.errors.length === 0 && changedBy(response, rewritten) > limit) {
                response.errors.push(tooMany(changedBy(response, rewritten), limit));
            }
        }
        if (open && !merged.inTransaction) await undo.transactionEnded(/^(ROLLBACK|ABORT)$/.test(statements[i].verb)).catch(() => undefined);
        for (const result of response.results) {
            merged.results.push({ ...(prepared?.rewritten ? asCount(result) : result), statement: i });
        }
        if (response.errors.length > 0) {
            merged.errors.push(...response.errors.map((error) => ({ ...error, statement: i })));
            prepared?.dropped();
            if (wrap) {
                await send(['ROLLBACK']).catch(() => undefined);
                merged.rolledBack = true;
                for (const p of kept) p.dropped();
                return merged;
            }
            if (options.transaction || response.errors.some((e) => e.cancelled)) return merged;
            continue;
        }
        if (prepared) {
            // Saved now: an INSERT's new rowids, or a new table's row count,
            // have to be read before the next statement changes them.
            if (!prepared.around) await prepared.saved(prepared.rewritten ? response.results[response.results.length - 1] : undefined);
            kept.push(prepared);
        }
    }

    if (wrap) {
        const committed = await send(['COMMIT']);
        if (committed.errors.length > 0) {
            merged.errors.push({ ...committed.errors[0], statement: last });
            await send(['ROLLBACK']).catch(() => undefined);
            merged.rolledBack = true;
            for (const p of kept) p.dropped();
        }
    }
    return merged;
}
