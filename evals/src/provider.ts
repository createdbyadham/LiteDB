// Model access for the harness.
//
// Mirrors the provider matrix the app ships (OpenAI, OpenAI-compatible, Ollama)
// but talks to them directly rather than through the Tauri proxy, which does
// not exist outside the desktop shell.

import OpenAI from 'openai';
import { forProvider, type ChatMessage } from '../../src/lib/promptBuilder';

export interface ProviderConfig {
    provider: string;
    model: string;
    baseURL?: string;
    apiKey: string;
}

export interface GenerationResult {
    content: string;
    latencyMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
}

const DEFAULT_MODELS: Record<string, string> = {
    openai: 'gpt-4o-mini',
    'openai-compatible': 'gpt-4o-mini',
    ollama: 'qwen2.5-coder:7b',
};

function requireEnv(name: string, provider: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Provider "${provider}" needs ${name} to be set.`);
    }
    return value;
}

export function resolveProvider(provider: string, modelOverride?: string): ProviderConfig {
    if (provider === 'github' || provider === 'azure') {
        throw new Error(
            `"${provider}" is no longer a first-class eval provider (GitHub Models ` +
                'retired July 2026). Use --provider openai, or --provider openai-compatible ' +
                'with OPENAI_BASE_URL.',
        );
    }

    const model = modelOverride || DEFAULT_MODELS[provider];
    if (!model) {
        throw new Error(`Unknown provider "${provider}". Use openai, openai-compatible, or ollama.`);
    }

    switch (provider) {
        case 'openai':
            return { provider, model, apiKey: requireEnv('OPENAI_API_KEY', provider) };

        case 'openai-compatible':
            return {
                provider,
                model,
                baseURL: requireEnv('OPENAI_BASE_URL', provider),
                apiKey:
                    process.env.OPENAI_COMPAT_API_KEY ||
                    process.env.OPENAI_API_KEY ||
                    'local',
            };

        case 'ollama':
            return {
                provider,
                model,
                baseURL: process.env.OLLAMA_HOST || 'http://localhost:11434/v1',
                // Ollama ignores the key but the OpenAI client requires one.
                apiKey: 'ollama',
            };

        default:
            throw new Error(`Unknown provider "${provider}". Use openai, openai-compatible, or ollama.`);
    }
}

export function createClient(config: ProviderConfig): OpenAI {
    return new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        maxRetries: 2,
    });
}

/**
 * Which request parameters a given model actually accepts.
 *
 * The chat-completions surface is not uniform. Newer OpenAI models reject
 * `max_tokens` and require `max_completion_tokens`; Ollama's compatibility
 * layer knows only the older name; reasoning models reject `temperature` and
 * `top_p` outright. Hardcoding either shape breaks half the provider matrix,
 * so the shape is negotiated once per model and remembered.
 */
interface RequestShape {
    tokenParam: 'max_tokens' | 'max_completion_tokens';
    sampling: boolean;
}

const shapeCache = new Map<string, RequestShape>();

function defaultShape(config: ProviderConfig): RequestShape {
    // Ollama's OpenAI-compatible endpoint only implements max_tokens.
    const legacy = config.provider === 'ollama';
    return { tokenParam: legacy ? 'max_tokens' : 'max_completion_tokens', sampling: true };
}

/** Adjust the shape in response to a 400, or return null if unrecognised. */
function adaptShape(shape: RequestShape, message: string): RequestShape | null {
    if (/max_completion_tokens/i.test(message) && shape.tokenParam === 'max_tokens') {
        return { ...shape, tokenParam: 'max_completion_tokens' };
    }
    if (/max_tokens/i.test(message) && shape.tokenParam === 'max_completion_tokens') {
        return { ...shape, tokenParam: 'max_tokens' };
    }
    if (/temperature|top_p/i.test(message) && shape.sampling) {
        return { ...shape, sampling: false };
    }
    return null;
}

/**
 * One chat completion, in whatever request shape the model accepts: the token
 * parameter and sampling are negotiated on the first 400 and remembered.
 */
export async function complete(
    client: OpenAI,
    config: ProviderConfig,
    body: Record<string, unknown>,
    options: { maxTokens: number; temperature: number; signal?: AbortSignal },
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    let shape = shapeCache.get(config.model) ?? defaultShape(config);

    // At most two adaptations: one for the token parameter, one for sampling.
    for (let attempt = 0; ; attempt++) {
        // A fixed temperature and top_p 1 match the app and keep runs
        // comparable. Models that reject them run at their own defaults,
        // which the console notes, because it makes that run less
        // reproducible.
        const params: Record<string, unknown> = {
            model: config.model,
            ...body,
            [shape.tokenParam]: options.maxTokens,
        };
        if (shape.sampling) {
            params.temperature = options.temperature;
            params.top_p = 1.0;
        }

        try {
            const response = await client.chat.completions.create(
                params as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
                options.signal ? { signal: options.signal } : undefined,
            );
            shapeCache.set(config.model, shape);
            return response;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const next = attempt < 2 ? adaptShape(shape, message) : null;
            if (!next) throw error;

            if (!next.sampling && shape.sampling) {
                process.stderr.write(
                    `note: ${config.model} rejects temperature/top_p; ` +
                    `running at model defaults, so this run is less reproducible\n`,
                );
            }
            shape = next;
        }
    }
}

export async function generate(
    client: OpenAI,
    config: ProviderConfig,
    messages: ChatMessage[],
): Promise<GenerationResult> {
    const started = Date.now();
    // temperature 0 matches the app's Text to SQL.
    const response = await complete(client, config, { messages: forProvider(messages) }, { maxTokens: 1000, temperature: 0 });
    return {
        content: response.choices[0]?.message?.content ?? '',
        latencyMs: Date.now() - started,
        promptTokens: response.usage?.prompt_tokens ?? null,
        completionTokens: response.usage?.completion_tokens ?? null,
    };
}
