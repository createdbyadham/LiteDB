// The gate, as a protocol.
//
// In the desktop app the write-safety layer ends in a dialog. Here it ends in
// a tool result, and the shape of that result is the whole design:
//
//   * A read runs and returns rows.
//   * A write does not run. It returns what it *would* do, the statement, the
//     row count, the plan, and a single-use token.
//   * Running it is a second, separately named tool call: `execute_approved`.
//   * A statement the policy forbids gets neither, and says why.
//
// Why that is worth doing, when the model could just be handed a connection
// string: an MCP host asks its user before it calls a tool. Splitting a write
// into preview-then-execute means the call the user is asked to approve is the
// one that says `execute_approved`, attached to a result that already told
// them "4,812 rows in orders". Approving a write becomes a decision with the
// number in front of it, rather than a yes to `query({sql: "..."})`.
//
// The honest limit, because a safety feature that overclaims is worse than
// none: LiteDB cannot make the host ask. A user who allowlists
// `execute_approved` has turned the prompt off, and this server has no way to
// know or prevent that. What it can guarantee is narrower and still worth
// having, that the write was classified, that its impact was measured and
// reported before anything ran, that what runs is byte-for-byte what was
// previewed, and that all of it reaches the audit log either way.

import { z } from 'zod';
import {
    previewStatement,
    tableTotal,
    type ImpactEstimate,
    type PreviewRunner,
} from '../../../src/lib/impactPreview';
import type { StatementClassification } from '../../../src/lib/sqlClassifier';
import { evaluateScript, type GateDecision } from '../../../src/lib/sqlPolicy';
import type { AppAnswer } from '../approvalRequest';
import * as approvals from '../approvals';
import { record } from '../audit';
import { TooManyChangesError, type Database, type QueryResult } from '../catalog';
import { countedRows, directVerdict, type DirectWrites } from '../directWrites';
import { formatCount, pluralRows, renderTable } from '../render';
import type { ToolConfig } from '../toolConfig';
import type { UndoNote } from '../../../src/lib/undoWrite';
import { runPictured, type CaptureResult } from '../undoCapture';

/**
 * One tool call's view of its host. The npm server and the desktop app each
 * build one; the tools never ask which.
 */
export interface ToolContext {
    db: Database;
    config: ToolConfig;
    /** The MCP host's own name for itself, as it said during initialize. */
    client?: string | null;
    /**
     * Ask the person at the LiteDB window before an approved write runs.
     * Absent when nobody is watching the window: the MCP host's own prompt is
     * then the only ask.
     */
    approve?: (approval: approvals.PendingApproval) => Promise<AppAnswer>;
    /** Save what a write is about to change, for Undo. Absent: no Undo. */
    undo?: (statements: StatementClassification[]) => Promise<CaptureResult>;
}

export interface ToolResult {
    text: string;
    isError?: boolean;
}

/** A preview must never be able to change anything, so it reads. */
function previewRunner(db: Database): PreviewRunner {
    return async (sql: string) => (await db.read(sql)).rows;
}

function describeStatement(statement: StatementClassification, index: number): string {
    const parts: string[] = [statement.kind];
    if (statement.table) parts.push(`table: ${statement.table}`);
    if (statement.unbounded) parts.push('unbounded (no WHERE clause)');
    return `  ${index + 1}. ${statement.sql}\n     ${parts.join(' · ')}, ${statement.reason}`;
}

function describeImpact(estimate: ImpactEstimate): string {
    const lines: string[] = [];

    if (estimate.exactRows !== null) {
        let total = '';
        if (estimate.tableRows !== null) {
            const where = estimate.statement.table ? ` in ${estimate.statement.table}` : '';
            // A count that reaches the probe stands alone, as on the card in the window.
            const size = tableTotal(estimate.exactRows, estimate.tableRows, estimate.tableRowsCapped);
            const of = size === null ? '' : ` of ${estimate.tableRowsCapped ? 'at least ' : ''}${formatCount(size)}`;
            total = `${of}${where}`;
        }
        const everyRow =
            estimate.tableRows !== null &&
            !estimate.tableRowsCapped &&
            estimate.exactRows === estimate.tableRows &&
            estimate.exactRows > 0;
        lines.push(
            `     affects: ${pluralRows(estimate.exactRows)}${total}` +
                (everyRow ? '  <- every row in the table' : ''),
        );
    } else if (estimate.estimatedRows !== null) {
        // Labelled as the planner's guess, not measured. The difference
        // matters to whoever is deciding whether to say yes.
        lines.push(
            `     affects: ~${formatCount(estimate.estimatedRows)} rows (planner estimate)`,
        );
    } else {
        lines.push('     affects: could not be determined');
    }

    if (estimate.error) lines.push(`     preview problem: ${estimate.error}`);
    if (estimate.plan) {
        const plan = estimate.plan.split('\n').slice(0, 6).join('\n       ');
        lines.push(`     plan: ${plan}`);
    }
    return lines.join('\n');
}

function footer(decision: GateDecision): string {
    return `Policy in force: ${decision.appliedPolicy} · assessed as: ${decision.kind}`;
}

/** Execute one statement at a time, so a failure names the statement. */
async function readStatements(
    db: Database,
    statements: StatementClassification[],
): Promise<QueryResult[]> {
    const results: QueryResult[] = [];
    for (const statement of statements) {
        results.push(await db.read(statement.sql));
    }
    return results;
}

/**
 * Run approved statements, all of them, or none.
 *
 * A script is approved as a unit. Letting the first `UPDATE` commit and the
 * second fail would leave the database in a state nobody agreed to, and the
 * caller reading "Execution failed" would reasonably conclude nothing
 * happened. So more than one statement runs inside a transaction.
 *
 * A single statement is left alone deliberately. It is already atomic, and
 * wrapping it would break the handful of statements that cannot run inside a
 * transaction at all, `VACUUM`, `CREATE INDEX CONCURRENTLY`, for no gain.
 */
async function runApprovedStatements(
    db: Database,
    statements: StatementClassification[],
): Promise<QueryResult[]> {
    if (statements.length <= 1) {
        return statements.length === 0 ? [] : [await db.write(statements[0].sql)];
    }
    return db.writeAll(statements.map((statement) => statement.sql));
}

function renderResults(
    statements: StatementClassification[],
    results: QueryResult[],
    maxRows: number,
): string {
    return results
        .map((result, i) => {
            const prefix = results.length > 1 ? `Statement ${i + 1}: ${statements[i].sql}\n` : '';
            if (result.columns.length === 0) {
                return `${prefix}${pluralRows(result.rowsAffected)} changed.`;
            }
            const returned = result.truncated
                ? `The first ${pluralRows(result.rows.length)}`
                : pluralRows(result.rows.length);
            return `${prefix}${returned} returned.\n\n${renderTable(
                result.columns,
                result.rows,
                { maxRows },
            )}`;
        })
        .join('\n\n');
}

/** Rows the writes in a run changed. RETURNING reports them as rows, not rowsAffected. */
function changedRows(statements: StatementClassification[], results: QueryResult[]): number {
    return results.reduce(
        (sum, result, i) =>
            statements[i]?.kind === 'read' ? sum : sum + (result.rowsAffected || result.rows.length),
        0,
    );
}

/**
 * Make a committed write visible to the app. A failure is a note, not an
 * error: the write happened, and reporting it as failed would be wrong.
 */
async function flushNote(db: Database): Promise<string> {
    try {
        await db.flushWrites();
        return '';
    } catch (error) {
        // Busy is not an exception from SQLite, only a flag; the app catches
        // up when the other program lets go of the file.
        const message = error instanceof Error ? error.message : String(error);
        console.error('Could not checkpoint after an approved write:', error);
        return `\n\nWarning: ${message}`;
    }
}

/**
 * Run a write the person at LiteDB let through without approval. Null when it
 * changed more rows than allowed once it ran: it was rolled back, and the
 * caller falls back to asking.
 */
async function runDirect(
    ctx: ToolContext,
    decision: GateDecision,
    limit: DirectWrites,
    counted: number,
): Promise<ToolResult | null> {
    const { statements } = decision;
    // Saved for Undo before it runs, as for an approved write.
    const captured = await capture(ctx, statements);
    const started = Date.now();
    try {
        const direct = { maxChanges: limit.maxRows };
        const { results, undo } = await runCaptured(ctx.db, captured, statements, (sqls) => ctx.db.writeAll(sqls, direct), direct);
        const actualRows = changedRows(statements, results);
        const note = await flushNote(ctx.db);
        await record(ctx, {
            statements,
            decision: 'allowed',
            outcome: 'ok',
            durationMs: Date.now() - started,
            estimatedRows: counted,
            actualRows,
            undo,
            directLimit: limit.maxRows,
        });
        return {
            text:
                `Executed without approval: this connection lets agents change up to ` +
                `${pluralRows(limit.maxRows)} in one call.\n\n` +
                renderResults(statements, results, ctx.config.maxRows) +
                note,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // It ran, so it is logged, even though the rollback left nothing behind.
        await record(ctx, {
            statements,
            decision: 'allowed',
            outcome: 'error',
            error: message,
            estimatedRows: counted,
            durationMs: Date.now() - started,
            directLimit: limit.maxRows,
        });
        if (error instanceof TooManyChangesError) return null;
        return { text: `Execution failed: ${message}`, isError: true };
    }
}

/** Picture what is about to change. A failure here only means no Undo. */
const capture = (ctx: ToolContext, statements: StatementClassification[]): Promise<CaptureResult> =>
    ctx.undo
        ? ctx.undo(statements).catch(() => ({ undo: null, reason: 'LiteDB could not read what it changes beforehand.' }))
        : Promise.resolve({ undo: null, reason: null });

/** Run an approved write with what Undo needs around it. One record covers all of it. */
async function runCaptured(
    db: Database,
    { undo, reason }: CaptureResult,
    statements: StatementClassification[],
    run: (sqls: string[]) => Promise<QueryResult[]>,
    options?: { maxChanges?: number },
): Promise<{ results: QueryResult[]; undo: UndoNote }> {
    const sqls = statements.map((s) => s.sql);
    if (undo?.around) {
        const done = await runPictured(db, undo.around, sqls, options);
        return { results: done.results, undo: { link: done.link, reason: done.link ? null : (undo.reason?.() ?? null) } };
    }
    const results = await run(sqls);
    const link = undo ? await undo.save(results[results.length - 1]).catch(() => null) : null;
    return { results, undo: { link, reason: link ? null : (undo?.reason?.() ?? reason) } };
}

/** Total of the per-statement estimates, or null when none could be made. */
function totalEstimate(estimates: ImpactEstimate[]): number | null {
    return estimates.reduce<number | null>((total, e) => {
        const rows = e.exactRows ?? e.estimatedRows;
        return rows === null ? total : (total ?? 0) + rows;
    }, null);
}

export interface QueryOptions {
    /**
     * The `write` tool: run a write now when this connection allows it
     * without approval (directWrites.ts). `query` never does.
     */
    direct?: boolean;
}

export async function runQuery(ctx: ToolContext, sql: string, options: QueryOptions = {}): Promise<ToolResult> {
    // Provenance is always 'ai'. That is not a default, it is what MCP means,
    // and it is what holds generated SQL to the policy floor no matter how
    // permissively the server was started.
    const decision = evaluateScript(sql, ctx.config.policy, 'ai', ctx.config.readOnlyCopy ?? false, ctx.db.dialect);

    if (decision.action === 'block') {
        await record(ctx, {
            statements: decision.statements,
            decision: 'blocked',
            outcome: 'not-run',
            error: decision.reason,
        });
        return {
            text: ['REFUSED: nothing ran.', '', decision.reason, '', footer(decision)].join('\n'),
            isError: true,
        };
    }

    if (decision.action === 'allow') {
        // Only reads reach here: `unrestricted` is floored to `guarded` for
        // generated SQL and `yolo` is rejected at startup, so "a write ran
        // without a preview" is not a path this server has.
        const started = Date.now();
        try {
            const results = await readStatements(ctx.db, decision.statements);
            await record(ctx, {
                statements: decision.statements,
                decision: 'allowed',
                outcome: 'ok',
                durationMs: Date.now() - started,
                actualRows: results.reduce((sum, r) => sum + r.rows.length, 0),
            });
            return { text: renderResults(decision.statements, results, ctx.config.maxRows) };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await record(ctx, {
                statements: decision.statements,
                decision: 'allowed',
                outcome: 'error',
                error: message,
                durationMs: Date.now() - started,
            });
            return { text: `Query failed: ${message}`, isError: true };
        }
    }

    // confirm, measure the impact, hand back a token, run nothing.
    const runner = previewRunner(ctx.db);
    const estimates: ImpactEstimate[] = [];
    for (const statement of decision.statements) {
        if (statement.kind === 'read') continue;
        estimates.push(await previewStatement(statement, ctx.db.dialect, runner));
    }

    // Asked to write now: run it if it is small enough and the person at
    // LiteDB allowed that for this connection, else say why it waits.
    let notDirect: string | null = null;
    if (options.direct) {
        const limit = ctx.config.directWrites;
        const verdict = limit ? directVerdict(decision, estimates, limit) : null;
        if (limit && verdict?.run) {
            const ran = await runDirect(ctx, decision, limit, verdict.rows);
            if (ran) return ran;
            notDirect = `it changed more than ${pluralRows(limit.maxRows)} when it ran, so it was rolled back`;
        } else {
            notDirect = verdict && !verdict.run
                ? verdict.why
                : 'this connection does not allow writes without approval (Settings → Agents in LiteDB)';
        }
    }

    const approval = approvals.create(
        sql,
        decision,
        estimates,
        ctx.config.connectionId,
        ctx.config.target,
    );

    // Logged now, before anything is approved. A write the agent proposed and
    // never came back for is worth being able to see.
    await record(ctx, {
        statements: decision.statements,
        decision: 'pending',
        outcome: 'not-run',
        estimatedRows: totalEstimate(estimates),
    });

    const body = decision.statements.map((statement, i) => {
        const estimate = estimates.find((e) => e.statement === statement);
        return estimate
            ? `${describeStatement(statement, i)}\n${describeImpact(estimate)}`
            : describeStatement(statement, i);
    });

    const typedWarning = decision.requireTypedConfirmation
        ? '\nThis destroys data with no predicate bounding it. Check the row count ' +
          'above with the person you are working for before calling execute_approved.'
        : '';

    return {
        text: [
            'APPROVAL REQUIRED: nothing has run.',
            '',
            decision.reason,
            ...(notDirect ? [`Not run directly: ${notDirect}.`] : []),
            '',
            ...body,
            '',
            footer(decision),
            '',
            'To run exactly the statements above, call execute_approved with:',
            `  token: ${approval.token}`,
            '',
            `The token is single-use and expires in ${approvals.TTL_MS / 60000} minutes. ` +
                'The SQL is held server-side, so execute_approved takes no SQL argument and ' +
                'nothing can be substituted for what was previewed.' +
                typedWarning,
        ].join('\n'),
    };
}

/**
 * execute_approved's arguments. Token only, see approvals.ts for why.
 *
 * The SDK rejects a call without a token before runApproved sees it, so the
 * hint has to live on the schema too. `message` rather than `required_error`
 * because `npx litedb-mcp` may resolve zod 3 or 4, and only `message` means
 * the same thing in both.
 */
export const executeApprovedInput = {
    token: z
        .string({ message: approvals.NO_TOKEN_MESSAGE })
        .describe("The token from the query tool's preview."),
};

/** What the agent hears while the request is still on screen. */
function waitingText(approval: approvals.PendingApproval): string {
    const expires = new Date(approval.createdAt + approvals.TTL_MS);
    const at = `${String(expires.getHours()).padStart(2, '0')}:${String(expires.getMinutes()).padStart(2, '0')}`;
    return [
        'WAITING FOR APPROVAL IN LITEDB: nothing has run.',
        '',
        'The statement, its row count and the rows it changes are on screen in the ' +
            'LiteDB window. Tell the person you are working for, and once they have ' +
            'answered there, call execute_approved again with the same token:',
        `  token: ${approval.token}`,
        '',
        `The token expires at ${at}, five minutes after the preview.`,
    ].join('\n');
}

const DECLINED_TEXT = [
    'DECLINED in LiteDB, nothing ran.',
    '',
    'The person at the LiteDB window said no to this write. Do not run it again ' +
        'or work around it; ask them what they want instead.',
].join('\n');

export async function runApproved(ctx: ToolContext, token: string): Promise<ToolResult> {
    // With LiteDB open, the window decides: the host may have asked, or may
    // run tools without asking (Cursor's auto-run), and either way nothing
    // runs until someone clicks Approve in the app.
    if (ctx.approve) {
        let held: approvals.PendingApproval;
        try {
            held = approvals.peek(token, ctx.config.connectionId, ctx.config.target);
        } catch (error) {
            return { text: error instanceof Error ? error.message : String(error), isError: true };
        }
        const answer = await ctx.approve(held);
        if (answer === 'waiting') return { text: waitingText(held) };
        if (answer === 'declined') {
            try {
                approvals.claim(token, ctx.config.connectionId, ctx.config.target);
            } catch {
                // Expired while the window was open. It did not run either way.
            }
            await record(ctx, {
                statements: held.decision.statements,
                decision: 'declined',
                outcome: 'not-run',
                estimatedRows: totalEstimate(held.estimates),
            });
            return { text: DECLINED_TEXT, isError: true };
        }
    }

    let approval: approvals.PendingApproval;
    try {
        approval = approvals.claim(token, ctx.config.connectionId, ctx.config.target);
    } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
    }

    const { decision, estimates } = approval;
    const estimated = totalEstimate(estimates);
    // Saved for Undo before it runs. A failure here only means no Undo.
    const captured = await capture(ctx, decision.statements);
    const started = Date.now();

    try {
        // Held to the rows the approval showed, when they were counted exactly.
        const approved = countedRows(decision.statements, estimates);
        const held = approved === null ? undefined : { maxChanges: approved };
        const { results, undo } = await runCaptured(
            ctx.db,
            captured,
            decision.statements,
            (sqls) => (held ? ctx.db.writeAll(sqls, held) : runApprovedStatements(ctx.db, decision.statements)),
            held,
        );
        const actualRows = results.reduce((sum, r) => sum + r.rowsAffected, 0);
        const note = await flushNote(ctx.db);

        await record(ctx, {
            statements: decision.statements,
            decision: 'approved',
            outcome: 'ok',
            durationMs: Date.now() - started,
            estimatedRows: estimated,
            actualRows,
            undo,
        });

        // Saying so when the two disagree is the point of keeping both. A log
        // holding only the estimate cannot tell you the preview was wrong.
        const surprise =
            estimated !== null && actualRows !== estimated
                ? `\n\nNote: the preview said ${pluralRows(estimated)} and the database ` +
                  `reported ${pluralRows(actualRows)}. Either the data changed between ` +
                  "the preview and now, or the number shown was the planner's estimate " +
                  'rather than an exact count.'
                : '';

        return {
            text:
                `Executed.\n\n${renderResults(decision.statements, results, ctx.config.maxRows)}` +
                surprise +
                note,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await record(ctx, {
            statements: decision.statements,
            decision: 'approved',
            outcome: 'error',
            error: message,
            estimatedRows: estimated,
            durationMs: Date.now() - started,
        });
        if (error instanceof TooManyChangesError) {
            return {
                text:
                    `Not run: the data changed after it was approved. ${message} ` +
                    'Call query again to preview it as it is now and ask for approval again.',
                isError: true,
            };
        }
        return { text: `Execution failed: ${message}`, isError: true };
    }
}
