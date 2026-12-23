// Ask Star's conversations, one per open connection, and what runs a
// question in the app: the open connection read-only, the AI provider in
// Settings, the audit log, and Star's moods.
//
// A conversation holds rows of data, so it lives in memory only: never in
// localStorage, and gone when its connection closes.

import { useSyncExternalStore } from 'react';
import { aiService, describeAIError, type DatabaseSchema } from '../aiService';
import { OmittedBlob } from '../db/blob';
import { getOpenConnection, onConnectionsChange, type OpenConnection } from '../db/connections';
import { dbCancel } from '../db/native';
import { mascot } from '../mascot';
import { levelFor, reportFor, type MaskReport } from '../privacy';
import { MaskSession, maskSchemaSamples, usesHidden } from '../privacy/session';
import { policyFor, recordDecision } from '../queryGate';
import { classifyStatement } from '../sqlClassifier';
import { UNDO_DONE } from '../undoEvents';
import { changeKey, whyReadOnly, type ChangeNews, type ChangeState } from './changes';
import { ask, type AskDatabase, type AskProgress, type AskStep, type ModelMessage, type Turn } from './loop';

/** One question in the panel, and what became of it. */
export interface ChatEntry {
    id: string;
    question: string;
    status: 'running' | 'done' | 'failed' | 'stopped';
    /** When the question was asked, ms. */
    startedAt: number;
    /** What Star is doing, while it runs. */
    progress?: AskProgress;
    /** When it stopped running, ms. */
    endedAt?: number;
    answer?: string;
    /** The answer was on screen as it was written. */
    written?: boolean;
    error?: string;
    steps: AskStep[];
    /** The last request as it was sent, for "What Star sent". */
    sent?: ModelMessage[];
    /** The final reply as the model wrote it, placeholders and all. */
    reply?: string;
    masking?: MaskReport | null;
    /** Numbers in the answer that no query returned (grounding.ts). */
    unsupported?: number[];
    /** What became of the changes in it the user chose to review, by changeKey. */
    changes?: Record<string, ChangeState>;
}

export interface ChatView {
    entries: ChatEntry[];
    busy: boolean;
}

interface Conversation {
    view: ChatView;
    /** As the model saw it: masked. */
    history: Turn[];
    session: MaskSession;
    /** Whether masking applied to the history so far; null before the first question. */
    masked: boolean | null;
    /** Changes decided on since the last question, for the next one to tell the model about. */
    news: ChangeNews[];
    abort: AbortController | null;
}

/** Earlier questions sent with each new one. Older ones drop off: their answers are still on screen. */
const HISTORY_TURNS = 8;
const EMPTY: ChatView = { entries: [], busy: false };

const conversations = new Map<string, Conversation>();
const listeners = new Set<() => void>();

function emit(): void {
    for (const listener of listeners) listener();
}

function conversation(id: string): Conversation {
    let c = conversations.get(id);
    if (!c) {
        c = { view: EMPTY, history: [], session: new MaskSession(), masked: null, news: [], abort: null };
        conversations.set(id, c);
    }
    return c;
}

function update(id: string, change: (view: ChatView) => ChatView): void {
    const c = conversations.get(id);
    if (!c) return;
    c.view = change(c.view);
    emit();
}

function updateEntry(id: string, entryId: string, change: Partial<ChatEntry> | ((entry: ChatEntry) => Partial<ChatEntry>)): void {
    update(id, (view) => ({
        ...view,
        entries: view.entries.map((e) => (e.id === entryId ? { ...e, ...(typeof change === 'function' ? change(e) : change) } : e)),
    }));
}

// A closed connection takes its conversation, and the rows in it, with it.
onConnectionsChange(() => {
    for (const [id, c] of conversations) {
        if (getOpenConnection(id)) continue;
        c.abort?.abort();
        conversations.delete(id);
    }
    emit();
});

// Undo is also in the toast and the Audit panel: wherever it was pressed, the
// change it took back says so here, and the model hears of it with the next question.
globalThis.addEventListener?.(UNDO_DONE, (event) => {
    const link = (event as CustomEvent<string>).detail;
    const undone: ChangeState = { status: 'undone' };
    for (const [id, c] of conversations) {
        for (const entry of c.view.entries) {
            for (const [key, state] of Object.entries(entry.changes ?? {})) {
                if (state.status !== 'done' || !link || state.entry?.undo !== link) continue;
                updateEntry(id, entry.id, (e) => ({ changes: { ...e.changes, [key]: undone } }));
                c.news = [...c.news.filter((n) => changeKey(n.sql) !== key), { sql: key, state: undone }];
            }
        }
    }
});

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function useChat(connectionId: string): ChatView {
    return useSyncExternalStore(subscribe, () => conversations.get(connectionId)?.view ?? EMPTY);
}

/** Start over: the panel empties and Star forgets the conversation and its stand-ins. */
export function clearChat(connectionId: string): void {
    const c = conversations.get(connectionId);
    c?.abort?.abort();
    conversations.delete(connectionId);
    emit();
}

export function stopChat(connectionId: string): void {
    conversations.get(connectionId)?.abort?.abort();
}

/** A value that is not text, a number or a boolean, as the model reads it. */
function cellText(value: unknown): string {
    if (value instanceof OmittedBlob) return `[binary, ${value.toString()}]`;
    if (value instanceof Uint8Array) return `[binary, ${value.length.toLocaleString()} bytes]`;
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

/** The open connection as Ask Star reads it: one statement at a time, on a connection that cannot write. */
function databaseFor(conn: OpenConnection, schema: DatabaseSchema | null): AskDatabase {
    return {
        dialect: conn.dialect,
        schema,
        cellText,
        async read(sql, maxRows, signal) {
            const queryId = `ask-star-${crypto.randomUUID()}`;
            const stop = () => void dbCancel(queryId).catch(() => undefined);
            signal?.addEventListener('abort', stop, { once: true });
            try {
                const response = await conn.client.run([sql], { readOnly: true, maxRows, stopAtLimit: true, queryId });
                if (response.errors.length) throw new Error(response.errors[0].message);
                const result = response.results[response.results.length - 1];
                return { columns: result?.columns ?? [], rows: result?.rows ?? [], truncated: result?.truncated ?? false };
            } finally {
                signal?.removeEventListener('abort', stop);
            }
        },
    };
}

/** Columns whose values never leave, named in the prompt so the model does not filter on them. */
function hiddenColumns(schema: DatabaseSchema | null): string[] {
    const out: string[] = [];
    for (const table of schema?.tables ?? []) {
        for (const column of table.columns) if (levelFor(column.name, [table.name], schema) === 'hide') out.push(`${table.name}.${column.name}`);
    }
    return out.slice(0, 60);
}

/**
 * Every query a model wrote goes in the audit log, run or not: it is the
 * record of what the model was allowed to see. A change is one it asked to
 * make; the answer, when the user gives one, is an entry of its own.
 */
function audit(step: AskStep, conn: OpenConnection, question: string, readOnly: string | null): void {
    if (step.status === 'refused') return;
    void recordDecision({
        statements: [classifyStatement(step.sql, conn.dialect)],
        decision: step.status !== 'write' ? 'allowed' : readOnly ? 'blocked' : 'pending',
        outcome: step.status === 'ok' ? 'ok' : step.status === 'error' ? 'error' : 'not-run',
        provenance: 'ai',
        policy: policyFor(conn.id),
        error: step.status === 'write' ? readOnly : (step.error ?? null),
        connection: { label: conn.label, dialect: conn.dialect },
        actualRows: step.status === 'ok' ? (step.total ?? step.rows?.length ?? null) : null,
        durationMs: step.ms ?? null,
        model: aiService.activeModel().model,
        prompt: question,
    }).catch((error: unknown) => console.error('Failed to audit an Ask Star query:', error));
}

/** Ask a question about the connection's data, in its conversation. */
export async function askQuestion(conn: OpenConnection, question: string): Promise<void> {
    const c = conversation(conn.id);
    if (c.abort) return;
    let { masker, names } = aiService.chatMasker(c.session);
    // Masking switched on or off since the last question: the history was sent the other way, so Star starts afresh.
    if (c.masked !== null && c.masked !== !!masker) {
        c.history = [];
        c.news = [];
        c.session = new MaskSession();
        ({ masker, names } = aiService.chatMasker(c.session));
    }
    c.masked = !!masker;

    const abort = new AbortController();
    c.abort = abort;
    const entry: ChatEntry = { id: crypto.randomUUID(), question, status: 'running', startedAt: Date.now(), steps: [] };
    update(conn.id, (view) => ({ entries: [...view.entries, entry], busy: true }));
    mascot.setMood('thinking');
    const news = c.news;

    // Words come in faster than the screen draws: once a frame is enough, with the newest.
    let frame = 0;
    const show = (progress: AskProgress) => {
        cancelAnimationFrame(frame);
        const now = () => updateEntry(conn.id, entry.id, { progress });
        if (progress.phase === 'writing') frame = requestAnimationFrame(now);
        else now();
    };

    try {
        const raw = aiService.getSchema();
        const schema = masker && raw ? await maskSchemaSamples(raw, masker.ctx) : raw;
        const result = await ask({
            question,
            history: c.history,
            news,
            model: { turn: (messages, tools, signal, onText) => aiService.chatTurn(messages, tools, signal, onText) },
            db: databaseFor(conn, schema),
            masker,
            protocol: aiService.chatProtocol(),
            hidden: masker ? hiddenColumns(raw) : [],
            closesThinking: aiService.chatClosesThinking(),
            signal: abort.signal,
            onStep: (step) => {
                const readOnly = step.status === 'write' ? whyReadOnly(conn.dataFile, policyFor(conn.id)) : null;
                audit(step, conn, question, readOnly);
                updateEntry(conn.id, entry.id, (e) => ({ steps: [...e.steps, step] }));
                if (readOnly) mascot.gesture('refuse');
            },
            onProgress: show,
        });
        c.history = [...c.history, result.turn].slice(-HISTORY_TURNS);
        // The model knows about these now. One decided while it was answering waits for the next question.
        c.news = c.news.filter((n) => !news.includes(n));
        updateEntry(conn.id, entry.id, (e) => ({
            status: 'done',
            endedAt: Date.now(),
            answer: result.answer,
            written: e.progress?.phase === 'writing',
            steps: result.steps,
            sent: result.sent,
            reply: result.reply,
            unsupported: result.unsupported,
            masking: masker ? reportFor(masker.session, names) : null,
        }));
        mascot.gesture('nod');
        mascot.setMood('happy', 1600);
    } catch (error) {
        const stopped = abort.signal.aborted;
        updateEntry(conn.id, entry.id, stopped ? { status: 'stopped', endedAt: Date.now() } : { status: 'failed', endedAt: Date.now(), error: describeAIError(error) });
        if (stopped) mascot.setMood('idle');
        else mascot.setMood('error', 2400);
    } finally {
        cancelAnimationFrame(frame);
        if (conversations.get(conn.id) === c) {
            c.abort = null;
            update(conn.id, (view) => ({ ...view, busy: false }));
        }
    }
}

/** Why a change is not one to put to the user: it has a word in it that stands for a value, instead of the value. */
function standsForSomething(c: Conversation, sql: string, dialect: OpenConnection['dialect']): string | null {
    if (!c.masked) return null;
    const made = c.session.unknownIn(sql);
    if (made.length) return `Star wrote ${made.join(', ')} where a value belongs, and it stands for none. Ask it to write the change again.`;
    return usesHidden(sql, dialect) ? 'Star wrote [hidden] where a value belongs: that is all it sees of a hidden column. Ask it to leave that column out.' : null;
}

/** Review and run: one change from an answer, put to the user on the approval card. */
export async function reviewChange(conn: OpenConnection, entryId: string, sql: string): Promise<void> {
    const c = conversations.get(conn.id);
    const entry = c?.view.entries.find((e) => e.id === entryId);
    const key = changeKey(sql);
    if (!c || !entry || entry.changes?.[key]?.status === 'asking' || entry.changes?.[key]?.status === 'done') return;
    const set = (state: ChangeState) => updateEntry(conn.id, entryId, (e) => ({ changes: { ...e.changes, [key]: state } }));
    const refused = standsForSomething(c, sql, conn.dialect);
    if (refused) {
        set({ status: 'failed', message: refused });
        return;
    }
    set({ status: 'asking' });
    let state: ChangeState;
    try {
        // Loaded when it is needed: it brings the agents' write pipeline with it.
        const { runChange } = await import('./runChange');
        state = await runChange(conn, sql, { model: aiService.activeModel().model, prompt: entry.question });
    } catch (error) {
        state = { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    set(state);
    if (state.status === 'expired') return;
    // The last word on a change is the one that counts: declined first and run after is run.
    c.news = [...c.news.filter((n) => changeKey(n.sql) !== key), { sql, state }];
}
