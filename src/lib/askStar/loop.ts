// Ask Star's question loop: the model asks for a query, LiteDB runs it, the
// model reads the result, until it answers. Written for LiteDB rather than
// taken from an agent framework: the loop is small, and what matters is what
// happens around each step, where values are masked on the way out and put
// back on the way in, and where every query passes the same read-only check
// the editor uses before a connection that cannot write runs it.
//
// Pure, with the model and the database passed in: the self-test runs it
// with a scripted model, and the eval harness with a real one on a fixture.

import { withoutThinking } from '../promptBuilder';
import { classifyStatement } from '../sqlClassifier';
import { guardReadOnly } from '../sqlGuard';
import { splitStatements } from '../sqlTokenizer';
import type { DatabaseSchema, SqlDialect } from '../schemaTypes';
import { HIDDEN, maskError, maskQuestion, maskRows, usesHidden, type SentCell } from '../privacy/session';
import { resultColumns } from '../privacy/resultColumns';
import type { Masker } from '../privacy/requests';
import { changeNewsText, type ChangeNews } from './changes';
import { checkAgain, unsupportedNumbers } from './grounding';
import {
    MAX_QUERIES,
    MAX_ROWS,
    TOOLS,
    countSql,
    readTextReply,
    resultText,
    sqlArgument,
    systemPrompt,
    type Protocol,
    type ToolSpec,
} from './prompt';

export interface ToolCall {
    id: string;
    name: string;
    /** The arguments as the model sent them: JSON, usually. */
    arguments: string;
}

/** A message as it goes to the model. */
export type ModelMessage =
    | { role: 'system' | 'user'; content: string }
    | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
    | { role: 'tool'; toolCallId: string; content: string };

export interface ModelTurn {
    text: string;
    toolCalls: ToolCall[];
    /** The model reasoned, or ran out of room: an empty reply then means it spent its turn thinking. */
    thought?: boolean;
}

/** The provider refused the tools: the model in use has no tool calling. The loop goes on with ```sql blocks. */
export class ToolsUnsupportedError extends Error {}

export interface AskModel {
    turn(messages: ModelMessage[], tools: ToolSpec[] | null, signal?: AbortSignal): Promise<ModelTurn>;
}

export interface ReadResult {
    columns: string[];
    rows: unknown[][];
    truncated: boolean;
}

export interface AskDatabase {
    dialect: SqlDialect;
    schema: DatabaseSchema | null;
    /** One statement, on a connection that cannot write whatever the statement says, keeping at most `maxRows` rows. */
    read(sql: string, maxRows: number, signal?: AbortSignal): Promise<ReadResult>;
    /** A value that is not text, a number or a boolean, as text for the model: a blob as its size. */
    cellText?(value: unknown): string;
}

/** One query Star ran or tried, for the list under its answer. */
export interface AskStep {
    /** As it ran, with the real values. */
    sql: string;
    /** As the model wrote it, stand-ins and all. */
    sentSql: string;
    /** `write`: a change, left for the user to review and never run here. `refused`: not run, for the reason in `error`. */
    status: 'ok' | 'error' | 'write' | 'refused';
    columns?: string[];
    rows?: unknown[][];
    /** Rows the query returns in all, when more than were kept; null when counting them failed. */
    total?: number | null;
    truncated?: boolean;
    error?: string;
    ms?: number;
}

interface Call {
    id: string;
    /** As the model wrote it. */
    sql: string;
    /** The result as the model read it. */
    result: string;
}

/** One reply that asked for queries, and what came back. */
interface Round {
    text: string;
    calls: Call[];
    /** Instead of calls: the reply was an answer, and this is what LiteDB said was wrong with it. */
    check?: string;
}

/** A question and its answer, as the model saw them: masked. Earlier ones are sent back with each new question. */
export interface Turn {
    question: string;
    /** What the user did with Star's changes before asking this (changes.ts). */
    news?: string;
    rounds: Round[];
    answer: string | null;
}

/**
 * What Star is doing right now, for the panel to show while it works. A
 * query and Star's note before it carry the real values: they are for the
 * user, never for the model.
 */
export type AskProgress =
    | { phase: 'masking' }
    /** `checking`: a number in the answer is in no result, and the model is looking again. */
    | { phase: 'thinking'; queries: number; checking?: boolean }
    | { phase: 'querying'; sql: string; note: string; queries: number };

export interface AskOptions {
    question: string;
    history: Turn[];
    /** Changes of Star's the user decided on since the last question. */
    news?: ChangeNews[];
    model: AskModel;
    db: AskDatabase;
    /** Null: values leave as they are (masking is off for this provider). */
    masker: Masker | null;
    protocol: Protocol;
    /** `table.column` the user or the rules hide, named in the prompt. */
    hidden?: string[];
    now?: Date;
    signal?: AbortSignal;
    /** Each query as it finishes, for the panel to show progress. */
    onStep?: (step: AskStep) => void;
    onProgress?: (progress: AskProgress) => void;
}

export interface AskResult {
    /** With the real values back in. */
    answer: string;
    /** For the history sent with the next question. */
    turn: Turn;
    steps: AskStep[];
    /** The last request, exactly as it was sent: it holds every earlier one. */
    sent: ModelMessage[];
    /** The final reply as the model wrote it, placeholders and all. */
    reply: string;
    /** Numbers in the answer that no query returned, still there after the model looked again. */
    unsupported: number[];
    /** The model was asked to look again. */
    rechecked: boolean;
    /** The protocol it finished on: `text` after the provider refused tools. */
    protocol: Protocol;
}

function stopIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
}

/** The conversation as messages for one protocol. Earlier questions go as question and answer only: their rows are spent. */
export function render(history: Turn[], turn: Turn, protocol: Protocol, system: string): ModelMessage[] {
    const out: ModelMessage[] = [{ role: 'system', content: system }];
    const asked = (t: Turn): ModelMessage => ({ role: 'user', content: t.news ? `${t.news}\n\n${t.question}` : t.question });
    for (const t of history) {
        if (t.answer === null) continue;
        out.push(asked(t), { role: 'assistant', content: t.answer });
    }
    out.push(asked(turn));
    for (const round of turn.rounds) {
        if (round.check) {
            out.push({ role: 'assistant', content: round.text }, { role: 'user', content: round.check });
        } else if (protocol === 'tools') {
            out.push({
                role: 'assistant',
                content: round.text,
                toolCalls: round.calls.map((c) => ({ id: c.id, name: 'run_query', arguments: JSON.stringify({ sql: c.sql }) })),
            });
            for (const c of round.calls) out.push({ role: 'tool', toolCallId: c.id, content: c.result });
        } else {
            for (const c of round.calls) {
                out.push({ role: 'assistant', content: `${round.text ? `${round.text}\n\n` : ''}\`\`\`sql\n${c.sql}\n\`\`\`` });
                out.push({ role: 'user', content: `Result of that query:\n${c.result}` });
            }
        }
    }
    return out;
}

const isRead = (sql: string, dialect: SqlDialect) => classifyStatement(sql, dialect).kind === 'read' && guardReadOnly(sql).ok;

const plain = (v: unknown, text: (value: unknown) => string): SentCell =>
    v === null || v === undefined ? null : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? v : typeof v === 'bigint' ? String(v) : text(v);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * An answer with the real values back in: prose as text, and a change Star
 * suggests in a ```sql block as SQL, each value quoted the way the dialect
 * needs, so O'Brien comes back as 'O''Brien' and the statement still runs.
 */
export function unmaskAnswer(text: string, masker: Masker | null, dialect: SqlDialect): string {
    if (!masker) return text;
    let out = '';
    let at = 0;
    for (const m of text.matchAll(/(```[^\n]*\n)([\s\S]*?)```/g)) {
        const start = m.index ?? 0;
        out += masker.session.unmaskText(text.slice(at, start)) + m[1] + masker.session.unmaskSql(m[2], dialect) + '```';
        at = start + m[0].length;
    }
    return out + masker.session.unmaskText(text.slice(at));
}

export async function ask(o: AskOptions): Promise<AskResult> {
    const { db, masker } = o;
    const now = o.now ?? new Date();
    const hidden = o.hidden ?? [];
    const cellText = db.cellText ?? ((v: unknown) => JSON.stringify(v) ?? String(v));

    if (masker) o.onProgress?.({ phase: 'masking' });
    const question = masker ? await maskQuestion(o.question, masker.session, masker.ctx) : o.question;
    const news = await changeNewsText(o.news ?? [], masker);
    const turn: Turn = { question, ...(news ? { news } : {}), rounds: [], answer: null };
    const steps: AskStep[] = [];
    let protocol = o.protocol;
    let queries = 0;
    let rechecked = false;
    let sent: ModelMessage[] = [];

    /** Run one query the model asked for, and say what came back, masked. */
    const runOne = async (sentSql: string): Promise<{ step: AskStep; result: string }> => {
        const made = masker ? masker.session.unknownIn(sentSql) : [];
        if (made.length) {
            const error = `${made.join(', ')} ${made.length === 1 ? 'is not a placeholder' : 'are not placeholders'} from this conversation. Use only placeholders you were given, or filter another way.`;
            return { step: { sql: sentSql, sentSql, status: 'refused', error }, result: `Not run: ${error}` };
        }
        const sql = masker ? masker.session.unmaskSql(sentSql, db.dialect) : sentSql;
        const statements = splitStatements(sql, db.dialect).filter((s) => s.sql.trim());
        if (statements.length !== 1) {
            const error = statements.length ? 'Send one statement at a time.' : 'The query was empty.';
            return { step: { sql, sentSql, status: 'refused', error }, result: `Not run: ${error}` };
        }
        const statement = statements[0].sql;
        if (masker && usesHidden(statement, db.dialect)) {
            const error = `${HIDDEN} stands for a value the user keeps from you, so it cannot be compared with or written. Leave that column out.`;
            return { step: { sql, sentSql, status: 'refused', error }, result: `Not run: ${error}` };
        }
        if (!isRead(statement, db.dialect)) {
            return {
                step: { sql, sentSql, status: 'write' },
                result: 'Not run: you only read. The statement is shown to the user under your answer, where they can review it, see the rows it changes and run it.',
            };
        }
        const started = Date.now();
        try {
            const read = await db.read(statement, MAX_ROWS, o.signal);
            let total: number | null = read.rows.length;
            if (read.truncated) {
                total = null;
                try {
                    const counted = await db.read(countSql(statement), 1, o.signal);
                    const n = Number(counted.rows[0]?.[0]);
                    total = Number.isFinite(n) ? n : null;
                } catch (error) {
                    stopIfAborted(o.signal);
                    console.warn('Counting the rows of a query failed:', error);
                }
            }
            const ms = Date.now() - started;
            const sentRows = masker
                ? await maskRows(read.rows, resultColumns(statement, db.dialect, read.columns, masker.ctx.levelOf, db.schema), masker.session, masker.ctx, cellText)
                : read.rows.map((row) => row.map((v) => plain(v, cellText)));
            return {
                step: { sql, sentSql, status: 'ok', columns: read.columns, rows: read.rows, total, truncated: read.truncated, ms },
                result: resultText(read.columns, sentRows, total, read.truncated),
            };
        } catch (error) {
            stopIfAborted(o.signal);
            const message = errorText(error);
            return { step: { sql, sentSql, status: 'error', error: message, ms: Date.now() - started }, result: `Error: ${masker ? await maskError(message, masker.session, masker.ctx, statement) : message}` };
        }
    };

    /** Numbers in an answer that no query of this question returned. Nothing to compare with when none ran. */
    const unsupportedIn = (answer: string): number[] => {
        const evidence = steps.filter((s) => s.status === 'ok').map((s) => ({ rows: s.rows ?? [], total: s.total, sql: s.sql }));
        if (!evidence.length) return [];
        return unsupportedNumbers(answer, evidence, [o.question, turn.news ?? '', ...o.history.flatMap((t) => [t.question, t.news ?? '', t.answer ?? ''])]);
    };

    const finish = (answer: string, reply: string): AskResult => {
        turn.answer = answer;
        return { answer: unmaskAnswer(answer, masker, db.dialect), turn, steps, sent, reply, unsupported: unsupportedIn(answer), rechecked, protocol };
    };

    for (let round = 0; round <= MAX_QUERIES + 3; round++) {
        stopIfAborted(o.signal);
        // Out of queries: ask for the answer, in a request that offers no tool to call.
        const last = queries >= MAX_QUERIES || round === MAX_QUERIES + 3;
        const p: Protocol = last ? 'text' : protocol;
        const messages = render(o.history, turn, p, systemPrompt(db.schema, { protocol: p, masked: !!masker, parts: masker?.session.namesNote(), hidden, now }));
        if (last && !turn.rounds.at(-1)?.check) messages.push({ role: 'user', content: 'That was the last query for this question. Answer now, in plain words, with what you found.' });
        sent = messages;
        o.onProgress?.({ phase: 'thinking', queries, ...(turn.rounds.at(-1)?.check ? { checking: true } : {}) });

        let reply: ModelTurn;
        try {
            reply = await o.model.turn(messages, p === 'tools' ? TOOLS : null, o.signal);
        } catch (error) {
            if (error instanceof ToolsUnsupportedError && p === 'tools') {
                protocol = 'text';
                round--;
                continue;
            }
            throw error;
        }
        stopIfAborted(o.signal);

        let asked: { id: string; sql: string }[] = [];
        let preface = withoutThinking(reply.text).trim();
        let answer = false;
        if (p === 'tools' && reply.toolCalls.length) {
            asked = reply.toolCalls.map((c, i) => ({ id: c.id || `call_${round}_${i}`, sql: c.name === 'run_query' ? sqlArgument(c.arguments) : '' }));
        } else {
            // A query in a block: how the text protocol asks, and what some models with tools write anyway. A change
            // for the user to review, with words around it, is an answer, not a query to try.
            const r = readTextReply(reply.text);
            if (r.type === 'query' && !last && (isRead(r.sql, db.dialect) || !r.preface)) {
                asked = [{ id: `q${round}`, sql: r.sql }];
                preface = r.preface;
            } else {
                answer = true;
            }
        }

        if (answer) {
            const text = withoutThinking(reply.text).trim();
            if (!text) {
                throw new Error(
                    reply.thought
                        ? 'The model spent its whole reply reasoning and wrote no answer. Try again, or choose a model without thinking in Settings, AI provider.'
                        : 'The model sent back an empty answer. Try again, or try another model in Settings, AI provider.',
                );
            }
            const loose = rechecked ? [] : unsupportedIn(text);
            if (loose.length) {
                rechecked = true;
                turn.rounds.push({ text, calls: [], check: checkAgain(loose, queries < MAX_QUERIES) });
                continue;
            }
            return finish(text, reply.text);
        }

        const done: Round = { text: preface, calls: [] };
        for (const call of asked) {
            if (queries >= MAX_QUERIES) {
                done.calls.push({ id: call.id, sql: call.sql, result: `Not run: the limit of ${MAX_QUERIES} queries for one question is reached.` });
                continue;
            }
            queries++;
            if (call.sql) {
                const real = (text: string) => (masker ? masker.session.unmaskText(text) : text);
                o.onProgress?.({ phase: 'querying', sql: masker ? masker.session.unmaskSql(call.sql, db.dialect) : call.sql, note: real(preface), queries });
            }
            const { step, result } = call.sql
                ? await runOne(call.sql)
                : { step: { sql: '', sentSql: '', status: 'refused' as const, error: 'The only tool is run_query.' }, result: 'Not run: the only tool is run_query.' };
            stopIfAborted(o.signal);
            done.calls.push({ id: call.id, sql: call.sql, result });
            if (call.sql) {
                steps.push(step);
                o.onStep?.(step);
            }
        }
        turn.rounds.push(done);
    }
    throw new Error('Star ran out of steps before it had an answer. Try asking in a narrower way.');
}
