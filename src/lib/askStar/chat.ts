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
import { MaskSession, maskSchemaSamples } from '../privacy/session';
import { activePolicy, recordDecision } from '../queryGate';
import { classifyStatement } from '../sqlClassifier';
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
    error?: string;
    steps: AskStep[];
    /** The last request as it was sent, for "What Star sent". */
    sent?: ModelMessage[];
    /** The final reply as the model wrote it, placeholders and all. */
    reply?: string;
    masking?: MaskReport | null;
    /** Numbers in the answer that no query returned (grounding.ts). */
    unsupported?: number[];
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
        c = { view: EMPTY, history: [], session: new MaskSession(), masked: null, abort: null };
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

/** Every query a model wrote goes in the audit log, run or not: it is the record of what the model was allowed to see. */
function audit(step: AskStep, dialect: OpenConnection['dialect'], question: string): void {
    if (step.status === 'refused') return;
    void recordDecision({
        statements: [classifyStatement(step.sql, dialect)],
        decision: step.status === 'write' ? 'blocked' : 'allowed',
        outcome: step.status === 'ok' ? 'ok' : step.status === 'error' ? 'error' : 'not-run',
        provenance: 'ai',
        policy: activePolicy(),
        error: step.status === 'write' ? 'Ask Star only reads. It showed the statement with Open in editor.' : (step.error ?? null),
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
        c.session = new MaskSession();
        ({ masker, names } = aiService.chatMasker(c.session));
    }
    c.masked = !!masker;

    const abort = new AbortController();
    c.abort = abort;
    const entry: ChatEntry = { id: crypto.randomUUID(), question, status: 'running', startedAt: Date.now(), steps: [] };
    update(conn.id, (view) => ({ entries: [...view.entries, entry], busy: true }));
    mascot.setMood('thinking');

    try {
        const raw = aiService.getSchema();
        const schema = masker && raw ? await maskSchemaSamples(raw, masker.ctx) : raw;
        const result = await ask({
            question,
            history: c.history,
            model: { turn: (messages, tools, signal) => aiService.chatTurn(messages, tools, signal) },
            db: databaseFor(conn, schema),
            masker,
            protocol: aiService.chatProtocol(),
            hidden: masker ? hiddenColumns(raw) : [],
            signal: abort.signal,
            onStep: (step) => {
                audit(step, conn.dialect, question);
                updateEntry(conn.id, entry.id, (e) => ({ steps: [...e.steps, step] }));
                if (step.status === 'write') mascot.gesture('refuse');
            },
            onProgress: (progress) => updateEntry(conn.id, entry.id, { progress }),
        });
        c.history = [...c.history, result.turn].slice(-HISTORY_TURNS);
        updateEntry(conn.id, entry.id, {
            status: 'done',
            endedAt: Date.now(),
            answer: result.answer,
            steps: result.steps,
            sent: result.sent,
            reply: result.reply,
            unsupported: result.unsupported,
            masking: masker ? reportFor(masker.session, names) : null,
        });
        mascot.gesture('nod');
        mascot.setMood('happy', 1600);
    } catch (error) {
        const stopped = abort.signal.aborted;
        updateEntry(conn.id, entry.id, stopped ? { status: 'stopped', endedAt: Date.now() } : { status: 'failed', endedAt: Date.now(), error: describeAIError(error) });
        if (stopped) mascot.setMood('idle');
        else mascot.setMood('error', 2400);
    } finally {
        if (conversations.get(conn.id) === c) {
            c.abort = null;
            update(conn.id, (view) => ({ ...view, busy: false }));
        }
    }
}
