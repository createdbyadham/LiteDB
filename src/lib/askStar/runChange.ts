// Review and run: a change Star wrote, run because the user chose to.
//
// It takes the road an agent's write takes (mcp/src/tools/query.ts): counted
// first, shown on the approval card with the rows it changes, held to the
// count on the card when it runs, saved for Undo and written to the audit
// log. The card always comes up, whatever mode the connection is in: a click
// on "Review and run" asks to see it, not to skip it.

import { buildRequest, type AppAnswer } from '../../../mcp/src/approvalRequest';
import { TTL_MS } from '../../../mcp/src/approvals';
import { undoFields, type DecisionRecord } from '../../../mcp/src/audit';
import type { Database } from '../../../mcp/src/catalog';
import { reviewAndRun, type ToolContext } from '../../../mcp/src/tools/query';
import { captureUndo } from '../../../mcp/src/undoCapture';
import { askInWindow } from '../agentApprovals';
import type { OpenConnection } from '../db/connections';
import { saveUndoRecord } from '../db/undoCapture';
import { databaseForModel } from '../mcp/appDatabase';
import type { AuditEntry } from '../auditLog';
import { mcpPolicyFromApp } from '../mcpHandoff';
import { policyFor, recordDecision } from '../queryGate';
import { countsRows, whyReadOnly, withoutOwnTransaction, type ChangeState } from './changes';

/** The card's answer, or `waiting` once it has expired: it leaves the screen without one. */
function untilExpired(answer: Promise<AppAnswer>, createdAt: number): Promise<AppAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<AppAnswer>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), Math.max(0, createdAt + TTL_MS - Date.now()));
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runChange(conn: OpenConnection, sql: string, asked: { model: string; prompt: string }): Promise<ChangeState> {
    const readOnly = whyReadOnly(conn.dataFile, policyFor(conn.id));
    if (readOnly) return { status: 'failed', message: readOnly };
    if (conn.inTransaction) {
        return {
            status: 'failed',
            message: 'The SQL editor has a transaction open on this connection. Commit it or roll it back first, or open this in the editor to run it as part of it.',
        };
    }

    const policy = mcpPolicyFromApp(policyFor(conn.id));
    const script = withoutOwnTransaction(sql, conn.dialect);
    // Entered as the app's own, with the model and the question, so the window does not announce an agent.
    let undoable: AuditEntry | undefined;
    const record = async (entry: DecisionRecord) => {
        const written = await recordDecision({
            ...entry,
            provenance: 'ai',
            policy,
            connection: { label: conn.label, dialect: conn.dialect },
            model: asked.model,
            prompt: asked.prompt,
            undo: new Map(
                entry.statements.map((s) => {
                    const { undo, noUndo } = undoFields(entry, s);
                    return [s, { link: undo ?? null, reason: noUndo ?? null }];
                }),
            ),
        });
        undoable = written.find((e) => e.undo) ?? undoable;
    };

    let db: Database | null = null;
    try {
        const opened = (db = databaseForModel({ id: conn.id, dialect: conn.dialect, path: conn.detail }, true));
        const ctx: ToolContext = {
            db: opened,
            config: { dialect: conn.dialect, target: conn.detail, connectionId: conn.id, label: conn.label, policy, maxRows: 0, embeddingModelId: '' },
            record,
            undo: (statements) => captureUndo(opened, statements, conn.id, saveUndoRecord),
        };
        const run = await reviewAndRun(
            {
                ...ctx,
                approve: (approval) =>
                    untilExpired(
                        askInWindow(approval.token, async () => ({ ...(await buildRequest(ctx, approval)), from: 'star' as const })),
                        approval.createdAt,
                    ),
            },
            script,
        );
        switch (run.status) {
            case 'done':
                // The grid reloads, as it does when another program writes the file.
                window.dispatchEvent(new CustomEvent('dbExternalChange', { detail: { id: conn.id } }));
                return {
                    status: 'done',
                    rows: countsRows(script, conn.dialect) ? run.actualRows : null,
                    ...(run.note.trim() ? { note: run.note.trim() } : {}),
                    ...(undoable ? { entry: undoable } : {}),
                };
            case 'declined':
                return { status: 'declined' };
            case 'waiting':
                return { status: 'expired' };
            case 'failed':
                return { status: 'failed', message: run.stale ? `The data changed after you saw it, so it was rolled back. ${run.message}` : run.message };
            default:
                return { status: 'failed', message: run.message };
        }
    } catch (error) {
        return { status: 'failed', message: errorText(error) };
    } finally {
        await db?.release().catch(() => undefined);
    }
}
