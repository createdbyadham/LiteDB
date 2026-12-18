// Ask Star's turns in the chat completion shape every provider here speaks
// (OpenAI, Claude and Gemini through their compatible endpoints, OpenRouter,
// Ollama, LM Studio), shared by the app and the eval harness so both send the
// same requests.
//
// Pure: no network.

import type OpenAI from 'openai';
import type { ModelMessage, ModelTurn } from './loop';
import type { ToolSpec } from './prompt';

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
    };
}
