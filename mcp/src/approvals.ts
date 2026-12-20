// Holds a write between being previewed and being run.
//
// In the desktop app, approving a write is one uninterrupted act: the dialog
// opens, the user reads the row count, the user clicks. Over MCP that act
// splits in two, `query` returns a preview and stops, and a later
// `execute_approved` runs it, with an unknown amount of time, and an
// arbitrary amount of model reasoning, in between. This module is the gap.
//
// Three properties the gap has to have, all of them because the thing holding
// the token is the same model whose SQL is being gated:
//
//   * The SQL is stored here, not echoed back and re-submitted.
//     `execute_approved` takes a token and nothing else, so there is no
//     argument through which a different statement could arrive. What runs is
//     byte-for-byte what was previewed, not a paraphrase of it, and not a
//     second statement appended to it.
//   * One use. A token is removed when claimed, so an approval for one DELETE
//     cannot become an approval for that DELETE three times.
//   * A deadline. An approval is about a database in a particular state, and
//     the row count that justified it goes stale. After TTL_MS the token is
//     gone and the preview has to be taken again.

import type { ImpactEstimate } from '../../src/lib/impactPreview';
import type { GateDecision } from '../../src/lib/sqlPolicy';

/**
 * How long a preview stands.
 *
 * Five minutes is long enough for a model to think, ask the user, and come
 * back, and short enough that the row count it reported is probably still
 * true. It is not a security boundary, it is an expiry on a claim about the
 * data.
 */
export const TTL_MS = 5 * 60 * 1000;

/** Cap on outstanding approvals, so a chatty client cannot grow the process. */
const MAX_PENDING = 32;

export interface PendingApproval {
    token: string;
    /** Exactly what was previewed, and exactly what will run. */
    sql: string;
    /** Each statement as the agent wrote it, where personal values are placeholders: for telling the agent what ran. */
    written?: string[];
    /** The connection the preview was taken against. */
    connectionId: string;
    /**
     * The live target (path or URL) at preview time.
     *
     * connectionId is host/port/database and excludes the user. Two roles on
     * the same database share an id; the target does not. Binding both means
     * a token issued as ada cannot execute as admin.
     */
    target: string;
    decision: GateDecision;
    estimates: ImpactEstimate[];
    createdAt: number;
}

const pending = new Map<string, PendingApproval>();

function sweep(now: number): void {
    for (const [token, approval] of pending) {
        if (now - approval.createdAt > TTL_MS) pending.delete(token);
    }
}

export function create(
    sql: string,
    decision: GateDecision,
    estimates: ImpactEstimate[],
    connectionId: string,
    target: string,
    now = Date.now(),
    written?: string[],
): PendingApproval {
    sweep(now);
    // Oldest first, so a flood of proposals evicts stale ones rather than
    // being refused. Nothing is lost that a second `query` cannot recreate.
    while (pending.size >= MAX_PENDING) {
        const oldest = pending.keys().next();
        if (oldest.done) break;
        pending.delete(oldest.value);
    }

    const approval: PendingApproval = {
        token: globalThis.crypto.randomUUID(),
        sql,
        written,
        connectionId,
        target,
        decision,
        estimates,
        createdAt: now,
    };
    pending.set(approval.token, approval);
    return approval;
}

/**
 * What an agent is told when it calls execute_approved without a token.
 *
 * The usual cause is skipping the preview and reaching for execute_approved
 * with SQL in hand. A bare "token: Required" leaves it guessing, so this
 * names the step it missed.
 */
export const NO_TOKEN_MESSAGE =
    'execute_approved takes a token, not SQL. Call query with the statement first: ' +
    'a write comes back as a preview with a token, and that token is what ' +
    'execute_approved runs.';

export class MissingTokenError extends Error {
    constructor() {
        super(NO_TOKEN_MESSAGE);
        this.name = 'MissingTokenError';
    }
}

export class UnknownApprovalError extends Error {
    constructor() {
        super(
            'No pending approval with that token. It was already used, it expired ' +
                `after ${TTL_MS / 60000} minutes, or it was never issued. Call query ` +
                'again to take a fresh preview.',
        );
        this.name = 'UnknownApprovalError';
    }
}

export class StaleApprovalError extends Error {
    constructor() {
        super(
            'This approval was issued against a different database than the one now ' +
                'open. The token is still valid, switch back, or call query again to ' +
                'preview against the current database.',
        );
        this.name = 'StaleApprovalError';
    }
}

/**
 * The approval for `token`, checked as `claim` checks it but left in the
 * store: the LiteDB window may still be deciding, and the agent will ask again.
 */
export function peek(
    token: string,
    connectionId: string,
    target: string,
    now = Date.now(),
): PendingApproval {
    if (token.trim() === '') throw new MissingTokenError();
    sweep(now);
    const approval = pending.get(token);
    if (!approval) throw new UnknownApprovalError();
    if (approval.connectionId !== connectionId || approval.target !== target) {
        throw new StaleApprovalError();
    }
    return approval;
}

/** Take an approval out of the store. Succeeds at most once per token. */
export function claim(
    token: string,
    connectionId: string,
    target: string,
    now = Date.now(),
): PendingApproval {
    const approval = peek(token, connectionId, target, now);
    pending.delete(token);
    return approval;
}

/** Outstanding approvals. Exists for the self-test and for diagnostics. */
export function size(): number {
    return pending.size;
}

/** Drop everything. Used between self-test cases. */
export function reset(): void {
    pending.clear();
}
