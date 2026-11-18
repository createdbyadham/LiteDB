// The SQL editor's run, one statement at a time, so each write is saved for
// Undo just before it runs. A script's statements depend on each other: the
// rows the second one changes are the rows as the first one left them, so a
// snapshot of them all taken up front would be wrong.
//
// It keeps the editor's one-call behaviour otherwise: a script in Transaction
// mode is all or nothing (BEGIN first, ROLLBACK on the first error, COMMIT at
// the end), other scripts carry on past a failed statement, Cancel stops the
// run, and the response looks as if the whole script had been sent at once.

import type { StatementClassification } from '@/lib/sqlClassifier';
import { UNDO_MAX_ROWS } from '@/lib/undoWrite';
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
    if (wrap) {
        const begun = await send(['BEGIN']);
        if (begun.errors.length > 0) {
            merged.errors.push({ ...begun.errors[0], statement: 0 });
            return merged;
        }
    }

    const kept: PreparedWrite[] = [];
    const last = statements.length - 1;
    for (let i = 0; i < statements.length; i++) {
        undo.setInTransaction(merged.inTransaction);
        const prepared = writes[i] ? await undo.prepare(statements[i].sql, { returning: true, statement: statements[i] }) : null;
        const extra: RunOptions = prepared?.rewritten
            ? { maxRows: UNDO_MAX_ROWS + 1 }
            : { stopAtLimit: options.stopAtLimit && statements.length === 1 };
        const response = await send([prepared?.sql ?? statements[i].sql], extra);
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
            await prepared.saved(prepared.rewritten ? response.results[response.results.length - 1] : undefined);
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
