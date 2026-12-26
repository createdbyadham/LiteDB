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
import { isServer, openTransaction } from '@/lib/sqlDialect';
import { closesItself } from '@/lib/sqlTokenizer';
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

/** One try at a write between its pictures, not yet committed. */
interface Tried {
    /** Of the write alone, as statement 0; the errors are those of whatever failed. */
    response: RunResponse;
    /** Whether it was the write that failed, and not a picture. */
    own: boolean;
    before: unknown[][][];
    after: unknown[][][];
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
    /** Where the pictures may be saved while the script goes on. Left out, they are saved before this returns. */
    later: Promise<void>[] | null = null,
): Promise<RunResponse> {
    const { queries, dialect } = around;
    const whole: RunOptions = { maxRows: UNDO_MAX_ROWS * 2, stopAtLimit: false };
    const rows = (r: RunResponse, skip = 0) => queries.map((_, i) => r.results.filter((x) => x.statement === i + skip).pop()?.rows ?? []);
    const back = async (r: RunResponse): Promise<RunResponse> => {
        if (!inTransaction) r.inTransaction = (await send(['ROLLBACK'])).inTransaction;
        return { ...r, errors: r.errors.map((e) => ({ ...e, statement: 0 })), results: r.results.filter((x) => x.statement === 0 && x.columns.length === 0) };
    };
    /** Past the approved rows the write is an error, and what it did is rolled back. */
    const within = (r: RunResponse) => {
        const changed = cap ? changedBy(r, cap.rewritten) : 0;
        if (!r.errors.length && cap && changed > cap.limit) r.errors.push(tooMany(changed, cap.limit));
        return r.errors.length === 0;
    };
    const only = (r: RunResponse, at: number): RunResponse => ({ ...r, results: r.results.filter((x) => x.statement === at).map((x) => ({ ...x, statement: 0 })) });

    const inTurn = async (first: string[]): Promise<Tried> => {
        const before = await send([...first, ...queries], whole);
        if (before.errors.length) return { response: before, own: false, before: [], after: [] };
        const response = await send([sql], extra);
        if (!within(response)) return { response, own: true, before: [], after: [] };
        const after = await send(queries, whole);
        if (after.errors.length) return { response: after, own: false, before: [], after: [] };
        return { response, own: true, before: rows(before, first.length), after: rows(after) };
    };

    const inOneCall = async (first: string[]): Promise<Tried> => {
        const at = first.length + queries.length;
        const all = await send([...first, ...queries, sql, ...queries], whole);
        const own = !all.errors.length || all.errors[0].statement === at;
        const response = only(all, at);
        within(response);
        return { response, own, before: rows(all, first.length), after: rows(all, at + 1) };
    };

    /** SQL Server: as one batch, which is one message. Where the statement leaves a string or comment open, it is a batch of its own. */
    const inOneBatch = async (first: string[]): Promise<Tried> => {
        const count = queries.length;
        const pictures = `${(around.kept ?? queries).join(';\n')};`;
        // Past the approved rows there is nothing to picture.
        const last = cap ? `IF ROWCOUNT_BIG() <= ${cap.limit} BEGIN\n${pictures}\nEND;` : pictures;
        const one = closesItself(sql, 'mssql');
        const at = one ? 0 : first.length + 1;
        const lead = `${first.map((s) => `${s};\n`).join('')}${pictures}\n`;
        const all = await send(one ? [`${lead}${sql}\n;\n${last}`] : [...first, pictures, sql, last], whole);
        if (one) {
            // The pictures' results are the first and the last; what is between them is the write's.
            const from = all.results.slice(0, count).every((r) => r.returnsRows) ? Math.min(count, all.results.length) : 0;
            const end = all.results.slice(from).slice(-count);
            const to = !all.errors.length && end.length === count && end.every((r) => r.returnsRows) ? all.results.length - count : all.results.length;
            all.results = all.results.map((r, i) => ({ ...r, statement: i < from ? -1 : i < to ? 0 : 1 }));
            // The server counts lines from the start of the batch.
            const before = [...lead].length;
            all.errors = all.errors.map((e) => ({ ...e, position: e.position !== null && e.position > before ? e.position - before : null }));
        }
        const own = !all.errors.length || all.errors[0].statement === at;
        const response = only(all, at);
        if (!within(response)) return { response, own, before: [], after: [] };
        const sets = (statement: number) => all.results.filter((r) => r.statement === statement && r.returnsRows).map((r) => r.rows);
        const after = sets(at + 1);
        if (after.length === count) return { response, own, before: sets(at - 1), after };
        const again = await send(queries, whole);
        return again.errors.length ? { response: again, own: false, before: [], after: [] } : { response, own, before: sets(at - 1), after: rows(again) };
    };

    // Not together when the write returns rows, which the pictures' row limit would cut short. Oracle gained nothing from it.
    const returnsRows = (dialect === 'mssql' ? /\bOUTPUT\b/i : /\bRETURNING\b/i).test(sql);
    const run = returnsRows || dialect === 'oracle' ? inTurn : dialect === 'mssql' ? inOneBatch : inOneCall;
    for (let attempt = 0; ; attempt++) {
        const { response, own, before, after } = await run(inTransaction ? [] : beginFor(dialect, attempt));
        const again = (r: RunResponse) => !inTransaction && attempt < ISOLATED_TRIES && r.errors.some((e) => isSerializationFailure(e.message));
        if (response.errors.length) {
            const retry = own && again(response);
            const failed = await back(response);
            if (retry) continue;
            return own ? failed : { ...failed, results: [] };
        }
        if (!inTransaction) {
            const done = await send(['COMMIT']);
            if (done.errors.length) {
                const retry = again(done);
                const failed = await back(done);
                if (retry) continue;
                return { ...failed, results: [] };
            }
            response.inTransaction = done.inTransaction;
        }
        const saved = around.pictures(before, after);
        if (later) later.push(saved);
        else await saved;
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
    // On a server the catalog is read once for the whole script, when all of it can be taken back.
    // If someone changed the triggers or keys of a table it writes, rows may be missing from the
    // pictures: it is taken back and run again, the last time reading the catalog before every write.
    const keep = isServer(statements[0]?.dialect ?? 'sqlite') && options.transaction && !options.inTransaction;
    for (let tries = 0; keep && tries < 2; tries++) {
        const response = await runOnce(client, statements, writes, options, undo, true);
        if (response) return response;
    }
    return (await runOnce(client, statements, writes, options, undo, false)) as RunResponse;
}

/** Null when the catalog that was kept did not hold, and nothing is changed. Only with `keep`. */
async function runOnce(
    client: ScriptRunner,
    statements: StatementClassification[],
    writes: boolean[],
    options: ScriptRunOptions,
    undo: UndoCollector,
    keep: boolean,
): Promise<RunResponse | null> {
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
    // In the script's own transaction nothing sticks before COMMIT, so the records only have to be there by then.
    const saving: Promise<void>[] | null = wrap && dialect === 'sqlite' ? [] : null;
    const last = statements.length - 1;
    const takeBack = async () => {
        if (merged.inTransaction) await send(['ROLLBACK']).catch(() => undefined);
        for (const p of kept) p.dropped();
        return null;
    };
    undo.keepCatalog(keep);
    for (let i = 0; i < statements.length; i++) {
        const open = merged.inTransaction && !wrap;
        undo.setInTransaction(merged.inTransaction, merged.inTransaction && !wrap);
        if (keep && !(await undo.mayGoOn(statements[i], writes[i]))) return takeBack();
        const prepared = writes[i] ? await undo.prepare(statements[i].sql, { returning: true, around: true, statement: statements[i] }) : null;
        const extra: RunOptions = prepared?.rewritten
            ? { maxRows: UNDO_MAX_ROWS + 1 }
            : { stopAtLimit: options.stopAtLimit && statements.length === 1 };
        const limit = open ? null : (options.maxChanges?.[i] ?? null);
        const rewritten = prepared?.rewritten ?? false;
        let response: RunResponse;
        if (prepared?.around) {
            response = await pictured(prepared.sql, prepared.around, extra, merged.inTransaction, send, limit === null ? null : { limit, rewritten }, saving);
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
                await Promise.all(saving ?? []);
                undo.setInTransaction(false);
                // A picture may have asked for a column that someone has dropped since.
                if (keep && !undo.altered && !response.errors.some((e) => e.cancelled) && !(await undo.catalogHeld())) return takeBack();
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
        if (keep && !(await undo.catalogHeld())) return takeBack();
        await Promise.all(saving ?? []);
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
