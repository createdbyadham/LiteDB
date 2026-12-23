// Ask Star's turns in the chat completion shape every provider here speaks
// (OpenAI, Claude and Gemini through their compatible endpoints, OpenRouter,
// Ollama, LM Studio), shared by the app and the eval harness so both send the
// same requests.
//
// Pure: no network.

import type OpenAI from 'openai';
import type { ModelMessage, ModelTurn, ToolCall } from './loop';
import { isJson, type ToolSpec } from './prompt';

/** System text joined at the start, as forProvider does for every other request: many chat templates refuse a second one. */
export function chatMessages(messages: ModelMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const rest = messages
        .filter((m) => m.role !== 'system')
        .map((m): OpenAI.Chat.Completions.ChatCompletionMessageParam => {
            if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
            if (m.role === 'assistant' && m.toolCalls?.length) {
                return {
                    role: 'assistant',
                    content: m.content || null,
                    tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.arguments } })),
                };
            }
            return m.role === 'assistant' ? { role: 'assistant', content: m.content } : { role: 'user', content: m.content };
        });
    return system ? [{ role: 'system', content: system }, ...rest] : rest;
}

export function chatTools(tools: ToolSpec[]): OpenAI.Chat.Completions.ChatCompletionTool[] {
    return tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/**
 * The provider refused the request for its tools. Ollama answers 400 "llama3
 * does not support tools", OpenRouter 404 "No endpoints found that support
 * tool use". A refusal for another reason that mentions a function costs one
 * retry without tools, which is harmless.
 */
export function refusedTools(error: unknown): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    const message = error instanceof Error ? error.message : String(error);
    return typeof status === 'number' && [400, 404, 422, 501].includes(status) && /tool|function/i.test(message);
}

/**
 * The provider refused to stream. OpenAI answers 400 "Your organization must
 * be verified to stream this model" for some of its models, older llama.cpp
 * servers 500 "Cannot use tools with stream", and a few gateways do not
 * stream at all. The whole reply at once is as good. An "upstream" that
 * failed is a gateway's trouble with its model, not this.
 */
export function refusedStreaming(error: unknown): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    const message = error instanceof Error ? error.message : String(error);
    return typeof status === 'number' && [400, 403, 404, 422, 500, 501].includes(status) && /stream/i.test(message.replace(/(up|down)stream/gi, ''));
}

/** Reasoning some servers return beside the answer, which the OpenAI types do not know. */
type ReasoningFields = { reasoning?: unknown; reasoning_content?: unknown };

export function turnOf(response: OpenAI.Chat.Completions.ChatCompletion): ModelTurn {
    const choice = response.choices[0];
    const message = choice?.message as (OpenAI.Chat.Completions.ChatCompletionMessage & ReasoningFields) | undefined;
    const reasoned =
        [message?.reasoning, message?.reasoning_content].some((r) => typeof r === 'string' && r.trim() !== '') ||
        (response.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0;
    return {
        text: message?.content ?? '',
        toolCalls: (message?.tool_calls ?? []).flatMap((c) => (c.type === 'function' ? [{ id: c.id, name: c.function.name, arguments: c.function.arguments }] : [])),
        thought: reasoned || choice?.finish_reason === 'length',
        ...(choice?.finish_reason === 'length' ? { cut: true } : {}),
    };
}

type CallDelta = OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta.ToolCall;

/** A reply put together from the pieces it is streamed in: what turnOf reads from a whole one. */
export class StreamedReply {
    text = '';
    /** False for a server that was asked to stream and answered some other way: there was nothing to read. */
    begun = false;
    /** The reply said it was over. One that did not was cut off, however tidily its connection closed. */
    finished = false;
    private thought = false;
    private cut = false;
    private calls: ToolCall[] = [];
    private byIndex = new Map<number, ToolCall>();

    add(chunk: OpenAI.Chat.Completions.ChatCompletionChunk): void {
        this.begun = true;
        if ((chunk.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) this.thought = true;
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) this.finished = true;
        if (choice?.finish_reason === 'length') this.thought = this.cut = true;
        const delta = choice?.delta as (OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & ReasoningFields) | null | undefined;
        if (!delta) return;
        if (typeof delta.content === 'string') this.text += delta.content;
        if ([delta.reasoning, delta.reasoning_content].some((r) => typeof r === 'string' && r.trim() !== '')) this.thought = true;
        for (const piece of delta.tool_calls ?? []) {
            const call = this.callFor(piece);
            call.id ||= piece.id ?? '';
            call.name ||= piece.function?.name ?? '';
            call.arguments += piece.function?.arguments ?? '';
        }
    }

    /**
     * The call a piece belongs to. By OpenAI's rules the index says it. Others
     * bend them: some send every call whole as number 0 (Ollama, Gemini), some
     * leave the number out, and some make up a new id for every piece. A name
     * is what starts a call, so only a piece with one can be the next.
     */
    private callFor(piece: CallDelta): ToolCall {
        const index = piece.index as number | undefined;
        const current = index === undefined ? this.calls.at(-1) : this.byIndex.get(index);
        const next = !!piece.function?.name && !!current && (piece.id && current.id ? piece.id !== current.id : isJson(current.arguments));
        if (current && !next) return current;
        const call: ToolCall = { id: '', name: '', arguments: '' };
        this.calls.push(call);
        if (index !== undefined) this.byIndex.set(index, call);
        return call;
    }

    turn(): ModelTurn {
        return { text: this.text, toolCalls: this.calls, thought: this.thought, ...(this.cut ? { cut: true } : {}) };
    }
}
