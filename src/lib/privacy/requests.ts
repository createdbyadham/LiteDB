// Every AI request that can carry a value from the database, masked in one
// place: aiService sends what these build, and the self-test's leak check
// builds the same requests and looks for the values in them. A request built
// anywhere else would not be covered by that check.
//
// Pure: no network, no browser. Without a masker every function builds the
// request as it was before masking existed.

import {
    buildExplainErrorMessages,
    buildExplainQueryMessages,
    buildFixQueryMessages,
    buildRepairMessages,
    buildTextToSqlMessages,
    type ChatMessage,
    type PromptOptions,
} from '../promptBuilder';
import type { InlinePrompt } from '../inlineSuggest';
import type { DatabaseSchema } from '../schemaTypes';
import { maskError, maskProse, maskQuestion, maskSchemaSamples, maskSql, withMaskNote, type MaskContext, type MaskSession } from './session';

export interface Masker {
    session: MaskSession;
    ctx: MaskContext;
}

const prose = (m: Masker | null, text: string) => (m ? maskProse(text, m.session, m.ctx) : Promise.resolve(text));
/** A database's error about `statement`. */
const failure = (m: Masker | null, text: string, statement: string) => (m ? maskError(text, m.session, m.ctx, statement) : Promise.resolve(text));
const sql = (m: Masker | null, text: string) => (m ? maskSql(text, m.session, m.ctx) : Promise.resolve(text));
const noted = (m: Masker | null, messages: ChatMessage[]) => (m ? withMaskNote(messages, m.session) : messages);
/** Sample values travel in the schema of every request that has one: masked or dropped in all of them. */
const samples = (m: Masker | null, schema: DatabaseSchema | null) =>
    m && schema ? maskSchemaSamples(schema, m.ctx) : Promise.resolve(schema);

export async function textToSqlMessages(m: Masker | null, prompt: string, schema: DatabaseSchema | null, options: PromptOptions): Promise<ChatMessage[]> {
    const sent = await samples(m, schema);
    const question = m ? await maskQuestion(prompt, m.session, m.ctx) : prompt;
    return noted(m, buildTextToSqlMessages(question, sent, options));
}

/** A model's SQL that failed to compile, sent back with the database's error. `modelSql` is as the model wrote it, stand-ins and all. */
export async function repairMessages(m: Masker | null, previous: ChatMessage[], modelSql: string, error: string): Promise<ChatMessage[]> {
    return buildRepairMessages(previous, modelSql, await failure(m, error, modelSql));
}

export async function explainErrorMessages(m: Masker | null, statement: string, error: string, schema: DatabaseSchema | null): Promise<ChatMessage[]> {
    const masked = await sql(m, statement);
    return noted(m, buildExplainErrorMessages(masked, await failure(m, error, statement), await samples(m, schema)));
}

export async function fixQueryMessages(m: Masker | null, statement: string, error: string, schema: DatabaseSchema | null): Promise<ChatMessage[]> {
    const masked = await sql(m, statement);
    return noted(m, buildFixQueryMessages(masked, await failure(m, error, statement), await samples(m, schema)));
}

export async function explainQueryMessages(m: Masker | null, statement: string, plan: string | null, schema: DatabaseSchema | null): Promise<ChatMessage[]> {
    const masked = await sql(m, statement);
    return noted(m, buildExplainQueryMessages(masked, plan === null ? null : await prose(m, plan), await samples(m, schema)));
}

/** The statement around the cursor. Its cache key stays the unmasked one: it never leaves the machine. */
export async function inlinePrompt(m: Masker | null, prompt: InlinePrompt): Promise<InlinePrompt> {
    if (!m) return prompt;
    return { ...prompt, prefix: await sql(m, prompt.prefix), suffix: await sql(m, prompt.suffix) };
}

/** SQL a model wrote, with the real values back in. */
export function unmaskSqlReply(m: Masker | null, reply: string): string {
    return m ? m.session.unmaskSql(reply, m.ctx.dialect) : reply;
}

/** Prose a model wrote, with the real values back in. */
export function unmaskProseReply(m: Masker | null, reply: string): string {
    return m ? m.session.unmaskText(reply) : reply;
}

/**
 * An inline suggestion with the real values back in. Stand-ins in it are
 * read in the context of the statement before it, so a value inside an open
 * string literal is escaped for that literal.
 */
export function unmaskSuggestion(m: Masker | null, original: InlinePrompt, sent: InlinePrompt, suggestion: string): string {
    if (!m || !/</.test(suggestion)) return suggestion;
    const whole = m.session.unmaskSql(sent.prefix + suggestion, m.ctx.dialect);
    return whole.startsWith(original.prefix) ? whole.slice(original.prefix.length) : m.session.unmaskText(suggestion);
}
