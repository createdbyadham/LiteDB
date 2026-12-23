import OpenAI from "openai";
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { loadAllApiKeys, adoptLegacyApiKeys, markLegacyApiKeysMigrated } from './secretStorage';
import {
  forProvider,
  looksLikeSql,
  stripSqlFences,
  withoutThinking,
  type ChatMessage,
} from './promptBuilder';
import { activeConnection } from './queryGate';
import { MaskSession, maskContext, maskingApplies, reportFor, type MaskReport, type MaskingMode } from './privacy';
import { isLocalEndpoint } from './privacy/policy';
import { closesAfter } from './askStar/draft';
import { ToolsUnsupportedError, type ModelMessage, type ModelTurn } from './askStar/loop';
import type { Protocol, ToolSpec } from './askStar/prompt';
import { chatMessages, chatTools, refusedStreaming, refusedTools, StreamedReply, turnOf } from './askStar/wire';
import { aiFetch } from './aiFetch';
import {
  explainErrorMessages,
  explainQueryMessages,
  fixQueryMessages,
  inlinePrompt,
  repairMessages,
  textToSqlMessages,
  unmaskProseReply,
  unmaskSqlReply,
  unmaskSuggestion,
  type Masker,
} from './privacy/requests';
import { textToSqlReadiness, type ServerAnswer, type TextToSqlReadiness } from './aiReadiness';
import { attachSampleValues, type QueryRunner } from './schemaSamples';
import type { DatabaseSchema } from './schemaTypes';
import { FEW_SHOT, REPLY_TOKENS, knownContextWindow, withoutSampleValues } from './contextBudget';
import {
  INLINE_MAX_TOKENS,
  INLINE_REASONING_TOKENS,
  INLINE_STOP,
  cleanSuggestion,
  fimPrompt,
  inlineChatMessages,
  spentOnThinking,
  type ChatReply,
  type InlinePrompt,
} from './inlineSuggest';

export type { ColumnSchema, DatabaseSchema, SqlDialect, TableSchema } from './schemaTypes';

export const AI_PROVIDERS = ['openai', 'anthropic', 'gemini', 'openai-compatible', 'ollama'] as const;

/**
 * Hosted providers with a fixed address. Anthropic and Google both serve the
 * OpenAI chat API, so they share the client below and only need their key.
 */
const HOSTED_ENDPOINTS: Partial<Record<AIProvider, string>> = {
  anthropic: 'https://api.anthropic.com/v1/',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/',
};

/** Providers whose address the user types: everything not hosted. */
export function needsEndpoint(provider: AIProvider): boolean {
  return provider === 'openai-compatible' || provider === 'ollama';
}
export type AIProvider = (typeof AI_PROVIDERS)[number];

export type AIProviderConfig = {
  apiKey: string;
  endpoint?: string;
  modelName?: string;
  /**
   * The model for inline suggestions, when it should not be the one above:
   * a small fill-in-the-middle model (qwen2.5-coder:1.5b) answers in a
   * fraction of the time a chat model takes. Empty means the same model.
   */
  inlineModelName?: string;
};

export type AISettings = {
  activeProvider: AIProvider;
  configs: Record<AIProvider, AIProviderConfig>;
  /**
   * Whether to include a few distinct values of low-cardinality text columns
   * in the schema sent to the model. Materially improves accuracy on
   * enumerated columns ('DE' vs 'Germany'), at the cost of putting real cell
   * values in the prompt, so it is a visible choice, not a silent default.
   */
  includeSampleValues: boolean;
  /**
   * Ghost-text suggestions in the SQL editor. Off by default: every pause in
   * typing sends the statement and table names to the provider, which is
   * for the user to choose, not to discover.
   */
  inlineSuggestions: boolean;
  /**
   * Replace personal data with stand-ins before a request leaves the
   * machine: with hosted providers (the default), with every provider, or
   * never. A provider on localhost counts as this machine.
   */
  masking: MaskingMode;
  /**
   * Also look for names and addresses in free text with a 15 MB model that
   * runs on this machine, downloaded from Hugging Face the first time it is
   * needed. Off, only patterns and column names decide.
   */
  maskNames: boolean;
};

export const defaultSettings: AISettings = {
  activeProvider: 'ollama',
  configs: {
    openai: {
      apiKey: '',
      modelName: 'gpt-4o-mini',
      inlineModelName: ''
    },
    anthropic: {
      apiKey: '',
      modelName: 'claude-sonnet-5-5',
      inlineModelName: 'claude-haiku-5-5'
    },
    gemini: {
      apiKey: '',
      modelName: 'gemini-2.5-flash',
      inlineModelName: ''
    },
    'openai-compatible': {
      apiKey: '',
      endpoint: '',
      modelName: '',
      inlineModelName: ''
    },
    ollama: {
      apiKey: 'ollama',
      endpoint: 'http://localhost:11434/v1',
      modelName: 'llama3',
      inlineModelName: ''
    }
  },
  includeSampleValues: true,
  inlineSuggestions: false,
  masking: 'hosted',
  maskNames: true
};

type StoredProviderConfig = {
  endpoint?: string;
  modelName?: string;
  inlineModelName?: string;
};

type StoredAISettings = {
  activeProvider: AIProvider;
  configs: Record<AIProvider, StoredProviderConfig>;
  includeSampleValues?: boolean;
  inlineSuggestions?: boolean;
  masking?: MaskingMode;
  maskNames?: boolean;
};

/** GitHub Models / Azure used to be first-class; they are just OpenAI-compatible endpoints now. */
function coerceProvider(value: unknown): AIProvider {
  if (typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value)) return value as AIProvider;
  if (value === 'github' || value === 'azure') return 'openai-compatible';
  return defaultSettings.activeProvider;
}

function storedConfig(
  configs: Record<string, StoredProviderConfig> | undefined,
  key: string,
): StoredProviderConfig | undefined {
  return configs?.[key];
}

function mergeWithDefaults(stored: Partial<StoredAISettings>): AISettings {
  const settings: AISettings = {
    activeProvider: stored.activeProvider ?? defaultSettings.activeProvider,
    configs: { ...defaultSettings.configs },
    includeSampleValues:
      stored.includeSampleValues ?? defaultSettings.includeSampleValues,
    inlineSuggestions: stored.inlineSuggestions ?? defaultSettings.inlineSuggestions,
    masking: stored.masking ?? defaultSettings.masking,
    maskNames: stored.maskNames ?? defaultSettings.maskNames,
  };

  for (const provider of AI_PROVIDERS) {
    const storedConfig = stored.configs?.[provider];
    if (!storedConfig) continue;

    settings.configs[provider] = {
      ...settings.configs[provider],
      apiKey: '',
      endpoint: storedConfig.endpoint ?? settings.configs[provider].endpoint,
      modelName: storedConfig.modelName ?? settings.configs[provider].modelName,
      inlineModelName: storedConfig.inlineModelName ?? settings.configs[provider].inlineModelName,
    };
  }

  return settings;
}

function readStoredSettings(): StoredAISettings | null {
  const savedSettings = localStorage.getItem('aiSettings');
  if (!savedSettings) return null;

  const parsed = JSON.parse(savedSettings);
  if (!parsed.configs) return null;

  const raw = parsed.configs as Record<string, StoredProviderConfig>;
  const compatible =
    storedConfig(raw, 'openai-compatible') ??
    (parsed.activeProvider === 'azure' ? storedConfig(raw, 'azure') : undefined) ??
    (parsed.activeProvider === 'github' ? storedConfig(raw, 'github') : undefined) ??
    storedConfig(raw, 'github') ??
    storedConfig(raw, 'azure');

  const configs = {
    openai: {
      endpoint: raw.openai?.endpoint,
      modelName: raw.openai?.modelName,
      inlineModelName: raw.openai?.inlineModelName,
    },
    anthropic: {
      modelName: raw.anthropic?.modelName,
      inlineModelName: raw.anthropic?.inlineModelName,
    },
    gemini: {
      modelName: raw.gemini?.modelName,
      inlineModelName: raw.gemini?.inlineModelName,
    },
    'openai-compatible': {
      endpoint: compatible?.endpoint,
      modelName: compatible?.modelName,
      inlineModelName: compatible?.inlineModelName,
    },
    ollama: {
      endpoint: raw.ollama?.endpoint,
      modelName: raw.ollama?.modelName,
      inlineModelName: raw.ollama?.inlineModelName,
    },
  } as Record<AIProvider, StoredProviderConfig>;

  return {
    activeProvider: coerceProvider(parsed.activeProvider),
    configs,
    includeSampleValues: parsed.includeSampleValues,
    inlineSuggestions: parsed.inlineSuggestions === true,
    masking: parsed.masking === 'always' || parsed.masking === 'off' || parsed.masking === 'hosted' ? parsed.masking : undefined,
    maskNames: typeof parsed.maskNames === 'boolean' ? parsed.maskNames : undefined,
  };
}

export function saveNonSecretSettings(settings: AISettings): void {
  const toStore: StoredAISettings = {
    activeProvider: settings.activeProvider,
    configs: Object.fromEntries(
      AI_PROVIDERS.map((provider) => [
        provider,
        {
          endpoint: settings.configs[provider].endpoint,
          modelName: settings.configs[provider].modelName,
          inlineModelName: settings.configs[provider].inlineModelName,
        },
      ]),
    ) as Record<AIProvider, StoredProviderConfig>,
    includeSampleValues: settings.includeSampleValues,
    inlineSuggestions: settings.inlineSuggestions,
    masking: settings.masking,
    maskNames: settings.maskNames,
  };

  localStorage.setItem('aiSettings', JSON.stringify(toStore));
}

let cachedSettings: AISettings | null = null;

export function loadAISettings(): AISettings {
  const stored = readStoredSettings();
  if (!stored) return defaultSettings;
  return mergeWithDefaults(stored);
}

export async function loadAISettingsAsync(): Promise<AISettings> {
  const settings = loadAISettings();

  const apiKeys = await loadAllApiKeys();
  if (!apiKeys['openai-compatible']) {
    let preferAzure = false;
    try {
      const raw = JSON.parse(localStorage.getItem('aiSettings') || 'null');
      preferAzure = raw?.activeProvider === 'azure';
    } catch {
      preferAzure = false;
    }
    apiKeys['openai-compatible'] = await adoptLegacyApiKeys(preferAzure);
  } else {
    markLegacyApiKeysMigrated();
  }
  for (const provider of AI_PROVIDERS) {
    settings.configs[provider] = {
      ...settings.configs[provider],
      apiKey: apiKeys[provider] || settings.configs[provider].apiKey,
    };
  }

  cachedSettings = settings;
  return settings;
}

function getSettings(): AISettings {
  return cachedSettings ?? loadAISettings();
}

/**
 * Build a client for an explicit provider and config.
 *
 * Taking the config as an argument rather than reading the saved settings is
 * what lets the settings dialog test a key the user has typed but not yet
 * saved. Testing the *previous* credentials and reporting success would be
 * worse than not testing at all.
 */
function clientFor(provider: AIProvider, config: AIProviderConfig) {
  // The OpenAI SDK refuses an empty key even when the server ignores it
  // (Ollama, LM Studio, and some compatible proxies).
  const apiKey = config.apiKey || (needsEndpoint(provider) ? 'local' : '');

  const baseURL = needsEndpoint(provider) ? config.endpoint?.trim() || undefined : HOSTED_ENDPOINTS[provider];
  if (needsEndpoint(provider) && !baseURL) {
    throw new Error('Set an endpoint for this provider.');
  }
  // The SDK refuses an empty key too, with a message about environment
  // variables this app never reads.
  if (!apiKey) {
    throw new Error(`No ${PROVIDER_NAMES[provider]} API key. Paste one in Settings → AI provider.`);
  }

  return new OpenAI({
    baseURL,
    apiKey: apiKey,
    dangerouslyAllowBrowser: true,
    // A model on this computer can take longer than the SDK's ten minutes, and giving up only has it start over. Stop ends one.
    timeout: 24 * 60 * 60 * 1000,
    fetch: async (url, init) => {
      // Convert headers to Record<string, string>
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers[key] = value;
        });
      }
      
      // Ollama and similar local servers reject unknown origins, so claim
      // localhost for them. Never for hosted APIs: Anthropic reads an Origin
      // header as a browser request and answers 401 without the
      // direct-browser-access opt-in, though this request comes from Rust.
      if (needsEndpoint(provider)) headers['Origin'] = 'http://localhost';

      try {
        return await aiFetch(url.toString(), { method: init?.method, headers, body: init?.body, signal: init?.signal });
      } catch (e) {
        if (!init?.signal?.aborted) console.error('Proxy request failed:', e);
        throw e;
      }
    }
  });
}

const PROVIDER_NAMES: Record<AIProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Claude',
  gemini: 'Gemini',
  'openai-compatible': 'the AI endpoint',
  ollama: 'Ollama',
};

/**
 * What to tell the user when an AI request fails. The SDK reports an
 * unreachable server as a bare "Connection error.", which on a first run
 * without Ollama reads as "AI does not work here". Say what was tried and
 * that the hosted providers need nothing installed.
 */
export function describeAIError(
  error: unknown,
  // The settings dialog tests a provider it has not saved yet.
  target: { provider: AIProvider; endpoint?: string } = { provider: getSettings().activeProvider },
): string {
  const provider = target.provider;
  const message = error instanceof Error ? error.message : String(error ?? '');
  const unreachable = error instanceof OpenAI.APIConnectionError || /^connection error\.?$/i.test(message.trim());
  if (unreachable && provider === 'ollama') {
    const endpoint = target.endpoint || getSettings().configs.ollama.endpoint || defaultSettings.configs.ollama.endpoint;
    return `Could not reach Ollama at ${endpoint}. Start Ollama, or choose OpenAI, Claude or Gemini in Settings → AI provider and paste an API key.`;
  }
  if (unreachable) return `Could not reach ${PROVIDER_NAMES[provider]}. Check your network and Settings → AI provider.`;
  if (error instanceof OpenAI.APIError && typeof error.status === 'number') {
    return describeStatus(PROVIDER_NAMES[provider], error.status, serverMessage(error.message));
  }
  return message || 'Check Settings → AI provider and try again.';
}

/**
 * The server's own words from an SDK error, readable in a toast. The SDK puts
 * the status first ("401 Invalid API key"), and a proxy or gateway in front
 * of a model answers with an HTML page, which is markup, not a message.
 */
function serverMessage(message: string): string {
  let text = message.replace(/^\d{3}\s+/, '');
  if (/<\/?[a-z][^>]*>/i.test(text)) {
    // An error page: its heading or title says it, the rest is decoration.
    const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text) ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
    text = (heading ? heading[1] : text.replace(/<(head|script|style)[\s\S]*?<\/\1>/gi, ' ')).replace(/<[^>]+>/g, ' ');
  }
  text = text.replace(/\s+/g, ' ').trim().replace(/^\d{3}\s+(?=[A-Za-z])/, '');
  if (/^(status code|\d{3} status code)/i.test(text) || /^\(no body\)$/i.test(text)) text = '';
  return text.length > 220 ? `${text.slice(0, 219)}…` : text;
}

function describeStatus(name: string, status: number, said: string): string {
  const who = name.charAt(0).toUpperCase() + name.slice(1);
  const detail = said ? ` It said: ${said.replace(/\.?$/, '.')}` : '';
  if (status === 401 || status === 403) return `${who} refused the API key (${status}).${detail} Check the key in Settings → AI provider.`;
  if (status === 404) return `${who} could not find the model or the address (404).${detail} Check the model name and endpoint in Settings → AI provider.`;
  if (status === 408 || status === 504) return `${who} took too long to answer (${status}). Try again, or try a smaller model.`;
  if (status === 413) return `The request is too large for ${name} (413). Turn on Compact in the context meter and try again.`;
  if (status === 429) return `${who} is limiting requests (429).${detail} Wait a moment and try again.`;
  if (status >= 500) return `${who} had a problem on its side (${status}).${detail} Try again in a moment.`;
  return `${who} refused the request (${status}).${detail}`;
}

/**
 * The SQL in a reply, or an error saying why there is none. A reply that is
 * empty, or is a sentence rather than a query, is never handed to the editor:
 * the user would find a lone `;` or the model's apology in their script.
 */
function sqlFrom(reply: ChatReply): string {
  const sql = stripSqlFences(reply.text);
  if (!sql) {
    throw new Error(
      spentOnThinking(reply)
        ? 'The model spent its whole reply reasoning and wrote no SQL. Try again, or choose a model without thinking in Settings → AI provider.'
        : 'The model sent back an empty reply. Try again, or try another model in Settings → AI provider.',
    );
  }
  if (!looksLikeSql(sql)) {
    const said = sql.replace(/\s+/g, ' ');
    throw new Error(`The model answered in words instead of SQL: “${said.length > 240 ? `${said.slice(0, 239)}…` : said}”`);
  }
  return sql;
}

/** Prose from a reply, without reasoning, or an error saying why there is none. */
function proseFrom(reply: ChatReply): string {
  const text = withoutThinking(reply.text).trim();
  if (text) return text;
  throw new Error(
    spentOnThinking(reply)
      ? 'The model spent its whole reply reasoning and wrote no explanation. Try again, or choose a model without thinking in Settings → AI provider.'
      : 'The model returned an empty explanation.',
  );
}

function createClient() {
  const settings = getSettings();
  return clientFor(settings.activeProvider, settings.configs[settings.activeProvider]);
}

/** Fallback model when none is configured. */
function defaultModelFor(provider: AIProvider): string {
  switch (provider) {
    case 'ollama':
      return 'llama3';
    case 'anthropic':
      return 'claude-sonnet-5-5';
    case 'gemini':
      return 'gemini-2.5-flash';
    default:
      return 'gpt-4o-mini';
  }
}

/**
 * Send the smallest possible completion, retrying with the newer parameter
 * name if the model rejects the older one.
 *
 * Newer models reject `max_tokens` in favour of `max_completion_tokens`. A
 * connection test that failed on that would report a bad key when the key is
 * fine, which is the one thing a test must not do.
 */
async function pingModel(client: OpenAI, model: string): Promise<void> {
  const base = {
    model,
    messages: [{ role: 'user' as const, content: 'ping' }],
  };
  try {
    await client.chat.completions.create({ ...base, max_tokens: 1 });
  } catch (error) {
    if (!/max_tokens|max_completion_tokens/i.test(String(error))) throw error;
    await client.chat.completions.create({ ...base, max_completion_tokens: 1 });
  }
}

export interface ConnectionTestResult {
  ok: boolean;
  /** The provider's own message. Shown verbatim, it is usually specific. */
  error?: string;
  /** The model actually tested, after defaulting. */
  model?: string;
}

/**
 * Settles once the saved settings and their keys, which come from the OS
 * keychain, are loaded: at start, and again after each save. Until then
 * getSettings() has no keys, so a check that needs them waits for this.
 */
let settingsLoaded: Promise<void>;

function reloadSettings(): void {
  settingsLoaded = loadAISettingsAsync().then(() => {
    client = null;
  });
}

// Re-create client when settings change
window.addEventListener('aiSettingsChanged', () => {
  noFillInMiddle.clear();
  reasoningModels.clear();
  noToolCalling.clear();
  noStreaming.clear();
  reloadSettings();
});

reloadSettings();

/**
 * The client for the saved settings, built when an AI feature first asks for
 * it and again after each save. Never built while this module loads: the
 * keys are not back from the keychain yet, so a hosted provider has none and
 * clientFor throws, and a throw here stops the whole app from starting.
 */
let client: OpenAI | null = null;

async function activeClient(): Promise<OpenAI> {
  await settingsLoaded.catch(() => undefined);
  client ??= createClient();
  return client;
}

// Hold current schema context in-memory. It's ephemeral and recomputed on connection/load.
let currentSchema: DatabaseSchema | null = null;

/** What the last Text to SQL, Explain or Fix request masked, for the line under its answer. */
let lastMasking: MaskReport | null = null;

/**
 * A fresh set of stand-ins for one request, or null when masking does not
 * apply to the provider in use. `names` is off for inline suggestions, which
 * run on every pause in typing and cannot wait for the name model.
 */
function newMasker(options: { names: boolean }): { masker: Masker | null; names: boolean } {
  const settings = getSettings();
  const provider = settings.activeProvider;
  if (!maskingApplies(settings.masking, provider, settings.configs[provider].endpoint)) return { masker: null, names: false };
  const dialect = currentSchema?.dialect ?? activeConnection()?.dialect ?? 'sqlite';
  const names = options.names && settings.maskNames;
  return { masker: { session: new MaskSession(), ctx: maskContext(dialect, { names, schema: currentSchema }) }, names };
}

function noteMasking(masker: Masker | null, names: boolean): void {
  lastMasking = masker ? reportFor(masker.session, names) : null;
}

// ---- Ask Star ----

/** Room for an answer, or a query and a sentence before it, with some for reasoning. */
const ASK_TOKENS = 1500;

/** Provider, endpoint and model that refused tool calls: Ask Star asks them with ```sql blocks from then on. */
const noToolCalling = new Set<string>();

/** The same for streaming: Ask Star waits for their whole reply from then on. */
const noStreaming = new Set<string>();

/**
 * Whether each model closes its reasoning without opening it, as one does
 * whose prompt template opens it for it. Until a whole reply has shown which,
 * Ask Star shows none of what the model is writing. Kept across restarts, so
 * that a model is waited for once; every reply after that can correct it.
 */
const CLOSES_KEY = 'askStarClosesThinking';

function closesThinking(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CLOSES_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function noteClosing(key: string, turn: ModelTurn): void {
  const all = closesThinking();
  const was = all[key] ?? null;
  const closes = closesAfter(turn, was);
  if (closes === was || closes === null) return;
  try {
    localStorage.setItem(CLOSES_KEY, JSON.stringify({ ...all, [key]: closes }));
  } catch (error) {
    console.error('Failed to save how a model marks its reasoning:', error);
  }
}

/** One turn as it is written, or null when it has to be asked for whole. */
async function streamedTurn(
  client: OpenAI,
  body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  key: string,
  signal: AbortSignal | undefined,
  onText: ((text: string) => void) | undefined,
): Promise<ModelTurn | null> {
  const reply = new StreamedReply();
  try {
    for await (const chunk of await client.chat.completions.create({ ...body, stream: true }, { signal })) {
      const before = reply.text.length;
      reply.add(chunk);
      if (reply.text.length > before) onText?.(reply.text);
    }
  } catch (error) {
    if (!refusedStreaming(error)) throw error;
    noStreaming.add(key);
    return null;
  }
  // Stopped, the SDK ends the reply where it was instead of throwing.
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
  if (!reply.begun) noStreaming.add(key);
  // A connection can close tidily in the middle of a reply, and an UPDATE cut there may be one without its WHERE.
  return reply.finished ? reply.turn() : null;
}

function modelKey(): string {
  const settings = getSettings();
  const provider = settings.activeProvider;
  const config = settings.configs[provider];
  return `${provider}|${config.endpoint ?? ''}|${config.modelName || defaultModelFor(provider)}`;
}

/** Size of the active model's context window, and where that number came from. */
export interface ContextWindow {
  tokens: number | null;
  /** Shown under the meter, so an assumed number is never presented as measured. */
  source: string;
  /** For Ollama: the most the model itself supports, when it is more than the window in use. */
  modelMax?: number;
}

const windowCache = new Map<string, ContextWindow>();

/** GET or POST through the Tauri proxy, as the OpenAI client does. Null on any failure. */
async function proxyJson(url: string, method: 'GET' | 'POST', body?: unknown): Promise<Record<string, unknown> | null> {
  try {
    const response = await tauriInvoke<{ status: number; body: string }>('proxy_request', {
      url,
      method,
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: body === undefined ? null : JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) return null;
    return JSON.parse(response.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Ollama's window is a runtime setting (num_ctx), not a property of the
 * model, and a prompt longer than it is cut from the start, which drops the
 * schema first. Ask the server rather than assume: a loaded model reports
 * the window it runs with, and a Modelfile may set num_ctx.
 */
async function ollamaWindow(endpoint: string, model: string): Promise<ContextWindow> {
  const base = endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const wanted = model.includes(':') ? model : `${model}:latest`;

  let modelMax: number | undefined;
  const show = await proxyJson(`${base}/api/show`, 'POST', { model, name: model });
  if (show) {
    const info = (show.model_info ?? {}) as Record<string, unknown>;
    const max = Object.entries(info).find(([key]) => key.endsWith('.context_length'))?.[1];
    if (typeof max === 'number') modelMax = max;
  }

  const ps = await proxyJson(`${base}/api/ps`, 'GET');
  const loaded = Array.isArray(ps?.models)
    ? (ps.models as Record<string, unknown>[]).find(m => m.name === wanted || m.model === wanted)
    : undefined;
  if (typeof loaded?.context_length === 'number') {
    return { tokens: loaded.context_length, source: 'as loaded in Ollama', modelMax };
  }

  const numCtx = /(?:^|\n)\s*num_ctx\s+(\d+)/.exec(String(show?.parameters ?? ''));
  if (numCtx) return { tokens: Number(numCtx[1]), source: 'num_ctx in its Modelfile', modelMax };

  return { tokens: 4096, source: 'assumed Ollama default', modelMax };
}

/** Room for a short explanation of an error: a few sentences, not an essay. */
const EXPLAIN_TOKENS = 220;

/**
 * Sampling settings in a form the provider accepts. Claude 4.7 and later
 * (the Claude 5 defaults included) return a 400 for a temperature below 1,
 * for a top_p other than its default, and for the two together, so Claude is
 * sent neither and runs at its defaults.
 */
function samplingFor(provider: AIProvider, temperature: number): { temperature?: number; top_p?: number } {
  return provider === 'anthropic' ? {} : { temperature, top_p: 1.0 };
}

/** Claude takes only stop sequences with something besides whitespace in them: `\n\n` is a 400. */
function stopFor(provider: AIProvider, stop: string[] | undefined): string[] | undefined {
  const usable = provider === 'anthropic' ? stop?.filter((s) => s.trim() !== '') : stop;
  return usable && usable.length > 0 ? usable : undefined;
}

/**
 * Reasoning some servers return beside the answer: `reasoning` (OpenRouter,
 * Ollama) or `reasoning_content` (DeepSeek, vLLM). Not in the OpenAI types.
 */
type ReasoningFields = { reasoning?: unknown; reasoning_content?: unknown };

function replyOf(response: OpenAI.Chat.Completions.ChatCompletion): ChatReply {
  const choice = response.choices[0];
  const message = choice?.message as (OpenAI.Chat.Completions.ChatCompletionMessage & ReasoningFields) | undefined;
  const reasoningText = [message?.reasoning, message?.reasoning_content].some((r) => typeof r === 'string' && r.trim() !== '');
  const reasoningTokens = response.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    text: message?.content ?? '',
    finishReason: choice?.finish_reason ?? null,
    reasoned: reasoningText || reasoningTokens > 0,
  };
}

/** One chat completion with the active provider, and its model unless another is given. */
async function chat(
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  options: { model?: string; stop?: string[]; maxRetries?: number; extra?: Record<string, unknown> } = {},
): Promise<ChatReply> {
  const settings = getSettings();
  const provider = settings.activeProvider;
  const model = options.model || settings.configs[provider].modelName || defaultModelFor(provider);
  const stop = stopFor(provider, options.stop);
  const body = {
    messages: forProvider(messages) as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
    ...samplingFor(provider, temperature),
    max_tokens: maxTokens,
    model,
    ...(stop ? { stop } : {}),
    // Fields the OpenAI types do not know, for a provider that does.
    ...options.extra,
  } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
  const response = await (await activeClient()).chat.completions.create(
    body,
    options.maxRetries === undefined ? undefined : { maxRetries: options.maxRetries },
  );
  return replyOf(response);
}

/**
 * Request fields for inline suggestions that only OpenRouter understands. Its
 * default routing spreads requests across providers by price: measured with
 * gpt-oss-120b, a suggestion took 4 to 13 seconds that way, and under one
 * second from the fastest provider at low reasoning effort. Text to SQL keeps
 * the defaults, where the answer is worth the wait.
 */
function inlineHintsFor(settings: AISettings): Record<string, unknown> | undefined {
  const endpoint = settings.configs[settings.activeProvider].endpoint;
  if (!needsEndpoint(settings.activeProvider) || !endpoint) return undefined;
  let host: string;
  try {
    host = new URL(endpoint.trim()).hostname;
  } catch {
    return undefined;
  }
  if (host !== 'openrouter.ai' && !host.endsWith('.openrouter.ai')) return undefined;
  // `low`, not `none`: a model that must reason (gpt-oss) refuses `none`.
  return { provider: { sort: 'latency' }, reasoning: { effort: 'low' } };
}

/** The model inline suggestions use: their own if one is set, otherwise the provider's. */
function inlineModelFor(settings: AISettings): string {
  const config = settings.configs[settings.activeProvider];
  return config.inlineModelName?.trim() || config.modelName || defaultModelFor(settings.activeProvider);
}

/**
 * Endpoint and model pairs that refused fill-in-the-middle while chat
 * worked: a model without an insert template ("does not support insert"),
 * or a server without /completions. Asked through chat from then on, so a
 * pause costs one request, not two.
 */
const noFillInMiddle = new Set<string>();

/** A 4xx that means "not like this", unlike 408 and 429, which mean "not now". */
function refusedRequest(error: unknown): boolean {
  return (
    error instanceof OpenAI.APIError &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/**
 * Provider, endpoint and model combinations that reason before they answer.
 * Asked with room to think from then on, so a pause costs one request, not
 * two.
 */
const reasoningModels = new Set<string>();

/** How long a server gets to list its models before Text to SQL says it did not answer, ms. */
const SERVER_WAIT = 1500;

/**
 * Ask a server for its models, once, and wait at most SERVER_WAIT. Requests
 * go through the Tauri proxy, which cannot be cancelled, so this is a race:
 * an answer that comes later is dropped.
 */
async function askServer(provider: AIProvider, config: AIProviderConfig): Promise<ServerAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ServerAnswer>((resolve) => {
    timer = setTimeout(() => resolve({ reached: false }), SERVER_WAIT);
  });
  const asked = aiService.listModels(provider, config, { maxRetries: 0 }).then(
    (models): ServerAnswer => ({ reached: true, models }),
    // A status code is an answer, a 401 or a 404 included. A refused connection is not.
    (error): ServerAnswer =>
      error instanceof OpenAI.APIError && typeof error.status === 'number' ? { reached: true, models: null } : { reached: false },
  );
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** An inline suggestion through chat, for providers and models without fill-in-the-middle. */
async function chatSuggestion(prompt: InlinePrompt, model: string, key: string): Promise<string | null> {
  const messages = inlineChatMessages(prompt);
  const extra = inlineHintsFor(getSettings());
  const ask = async (thinks: boolean): Promise<ChatReply> => {
    // Room to think, and no stop sequences: OpenRouter applies them to the
    // reasoning too, which then ends at its first `;` with no answer. The
    // answer is cut where the statement ends anyway.
    if (thinks) return chat(messages, INLINE_REASONING_TOKENS, 0, { model, maxRetries: 0, extra });
    try {
      return await chat(messages, INLINE_MAX_TOKENS, 0, { model, stop: INLINE_STOP, maxRetries: 0, extra });
    } catch (error) {
      // Some models refuse `stop` ("stop", "'stop'", "stop_sequences"). The answer is cut where the statement ends anyway.
      if (!refusedRequest(error) || !/\bstop/i.test(error instanceof Error ? error.message : '')) throw error;
      return chat(messages, INLINE_MAX_TOKENS, 0, { model, maxRetries: 0, extra });
    }
  };

  const known = reasoningModels.has(key);
  let reply = await ask(known);
  if (!known && spentOnThinking(reply)) {
    // The short budget went on reasoning and nothing was written: ask again
    // with room, once, and remember the model.
    reasoningModels.add(key);
    console.info(`Inline suggestions: ${model} reasons before it answers, so it gets room to think. A model that does not reason answers faster.`);
    reply = await ask(true);
  }
  if (reply.finishReason === 'length' && spentOnThinking(reply)) {
    console.warn(`Inline suggestion: ${model} spent all ${INLINE_REASONING_TOKENS} tokens reasoning and wrote no answer.`);
  }
  return cleanSuggestion(reply.text, prompt.prefix, prompt.suffix);
}

export const aiService = {
  setSchema(schema: DatabaseSchema) {
    currentSchema = schema;
  },
  /** The schema the next request will send, for measuring it. */
  getSchema(): DatabaseSchema | null {
    return currentSchema;
  },
  /** The active provider and the model that will actually run. */
  activeModel(): { provider: AIProvider; model: string } {
    const settings = getSettings();
    const config = settings.configs[settings.activeProvider];
    return { provider: settings.activeProvider, model: config.modelName || defaultModelFor(settings.activeProvider) };
  },
  /**
   * The active model's context window. Asked of Ollama, looked up by name
   * otherwise, and null when unknown, the meter then shows usage without
   * inventing a limit to warn about.
   */
  async contextWindow(): Promise<ContextWindow> {
    const settings = getSettings();
    const provider = settings.activeProvider;
    const config = settings.configs[provider];
    const model = config.modelName || defaultModelFor(provider);
    const key = `${provider}|${config.endpoint ?? ''}|${model}`;
    const cached = windowCache.get(key);
    if (cached) return cached;

    let result: ContextWindow;
    if (provider === 'ollama' && config.endpoint) {
      result = await ollamaWindow(config.endpoint, model);
    } else {
      const known = knownContextWindow(model);
      result = known
        ? { tokens: known, source: 'published limit' }
        : { tokens: null, source: 'window unknown for this model' };
    }
    // An assumed Ollama default may change once the model is loaded; ask again next time.
    if (result.source !== 'assumed Ollama default') windowCache.set(key, result);
    return result;
  },
  /**
   * The model currently configured to generate SQL.
   *
   * Recorded in the audit log so an entry says which model wrote the
   * statement. "A model deleted these rows" is a much weaker record than
   * "qwen2.5-coder:7b deleted these rows", especially after switching
   * providers.
   */
  activeModelName(): string | null {
    const settings = getSettings();
    return settings.configs[settings.activeProvider].modelName ?? null;
  },
  /**
   * Whether inline suggestions are on. Read from storage rather than the
   * cached settings, which reload asynchronously, so switching them off
   * applies at the very next pause.
   */
  inlineSuggestionsEnabled(): boolean {
    try {
      return loadAISettings().inlineSuggestions;
    } catch {
      return false;
    }
  },
  /** The model inline suggestions use, for the audit log. */
  inlineModelName(): string {
    return inlineModelFor(getSettings());
  },
  /**
   * Ghost text for the cursor: the text to insert there, cleaned, or null
   * when the model has nothing usable.
   *
   * Ollama is asked fill-in-the-middle, with the text after the cursor sent
   * as `suffix`: FIM-trained models such as qwen2.5-coder complete that far
   * better than they follow a chat prompt. A model or server that refuses it
   * is asked through chat instead, as the other providers are. A model that
   * reasons first is given room to (see chatSuggestion).
   */
  async suggestInline(original: InlinePrompt): Promise<string | null> {
    const settings = getSettings();
    const provider = settings.activeProvider;
    const model = inlineModelFor(settings);
    const key = `${provider}|${settings.configs[provider].endpoint ?? ''}|${model}`;
    // Patterns and column names only: the name model is too slow for a pause in typing.
    const { masker } = newMasker({ names: false });
    const prompt = await inlinePrompt(masker, original);
    const back = (text: string | null) => (text === null ? null : unmaskSuggestion(masker, original, prompt, text));
    if (provider !== 'ollama' || noFillInMiddle.has(key)) return back(await chatSuggestion(prompt, model, key));
    try {
      const fim = fimPrompt(prompt);
      const response = await (await activeClient()).completions.create(
        { model, prompt: fim.prompt, suffix: fim.suffix, max_tokens: INLINE_MAX_TOKENS, temperature: 0, stop: INLINE_STOP },
        { maxRetries: 0 },
      );
      return back(cleanSuggestion(response.choices[0]?.text ?? '', prompt.prefix, prompt.suffix, { fim: true }));
    } catch (error) {
      if (!refusedRequest(error)) throw error;
      const text = back(await chatSuggestion(prompt, model, key));
      noFillInMiddle.add(key);
      return text;
    }
  },
  /**
   * The models a provider says it has, so they can be picked rather than
   * typed from memory.
   *
   * Uses the OpenAI-compatible `/models` endpoint. A host that does not
   * implement it leaves the field typeable; an empty list is a normal
   * outcome, not an error the user has to interpret.
   *
   * `maxRetries: 0` asks once: a server that is not running refuses at once,
   * and the SDK's retries would only make that answer late.
   */
  async listModels(provider: AIProvider, config: AIProviderConfig, options?: { maxRetries?: number }): Promise<string[]> {
    const client = clientFor(provider, config);
    const response = await client.models.list(options);
    return response.data
      .map((model) => model.id)
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
  },
  /**
   * Whether Text to SQL can work as set up, asked when its dialog opens so it
   * can say what is missing before a question is typed: a hosted provider's
   * key, or for Ollama and servers you run, an answer within 1.5 s, and
   * Ollama's model. The decision is textToSqlReadiness (aiReadiness.ts).
   */
  async readiness(): Promise<TextToSqlReadiness> {
    // Without the keys from the keychain, every hosted provider looks unset.
    await settingsLoaded.catch(() => undefined);
    const settings = getSettings();
    const provider = settings.activeProvider;
    const config = settings.configs[provider];
    const setup = { provider, apiKey: config.apiKey, endpoint: config.endpoint, model: config.modelName || defaultModelFor(provider) };
    const first = textToSqlReadiness(setup);
    return first.status === 'ask' ? textToSqlReadiness(setup, await askServer(provider, config)) : first;
  },
  /**
   * Check that the configured provider, key and model actually work, by
   * doing the smallest real thing: a one-token completion.
   *
   * Listing models is not enough, it proves the key is valid but not that
   * the chosen model exists or is accessible to this account, which is the
   * failure people actually hit.
   */
  async testConnection(
    provider: AIProvider,
    config: AIProviderConfig,
  ): Promise<ConnectionTestResult> {
    const model = config.modelName || defaultModelFor(provider);
    try {
      await pingModel(clientFor(provider, config), model);
      return { ok: true, model };
    } catch (error) {
      return {
        ok: false,
        model,
        error: describeAIError(error, { provider, endpoint: config.endpoint }),
      };
    }
  },
  /**
   * Set the schema, enriching enumerated columns with sample values when the
   * user has left that enabled. Failure to sample is not failure to connect:
   * the plain schema is still installed.
   */
  async setSchemaWithSamples(schema: DatabaseSchema, runQuery: QueryRunner): Promise<void> {
    if (!getSettings().includeSampleValues) {
      currentSchema = schema;
      return;
    }
    try {
      currentSchema = await attachSampleValues(schema, runQuery);
    } catch {
      currentSchema = schema;
    }
  },
  clearSchema() {
    currentSchema = null;
  },
  /**
   * Generate SQL for a natural-language prompt.
   *
   * When `validate` is supplied, a statement that fails to compile is fed back
   * to the model once with the engine's own error message. This recovers a
   * failure class no prompt wording fixed, hallucinated column names, which
   * the database reports precisely.
   *
   * `validate` compiles rather than executes (see sqlValidator.ts), which is
   * what lets the loop cover writes. The previous version dry-ran the query
   * and was gated behind the read-only guard, so it could only ever check
   * SELECTs, and a SELECT that fails to run is the case the user was least
   * likely to be hurt by.
   */
  async generateSqlQuery(
    prompt: string,
    validate?: (sql: string) => Promise<string | null>,
    options: { compact?: boolean } = {},
  ): Promise<string> {
    try {
      const settings = getSettings();
      const config = settings.configs[settings.activeProvider];
      // Shared with the connection test, so the model the test checks is the
      // model that actually runs.
      const modelName = config.modelName || defaultModelFor(settings.activeProvider);

      // K=3 retrieved exemplars. Measured on the eval harness as the single
      // largest win for a small local model (+8.3pp overall, +8.9pp on
      // held-out cases it was never tuned against) and the plateau: K=4
      // scored identically for more tokens and latency. Costs a strong model
      // ~31% more prompt tokens for no gain, which is a routing decision
      // rather than a reason to withhold it from everyone.
      // Compact (chosen in the dialog's context meter) drops the sample values
      // and the examples so the request fits a small window.
      const schema = options.compact && currentSchema ? withoutSampleValues(currentSchema) : currentSchema;
      // Personal data in the question and the samples goes as stand-ins; the
      // SQL that comes back has the real values put in again before anyone,
      // the validator included, sees it.
      const { masker, names } = newMasker({ names: true });
      let messages = await textToSqlMessages(masker, prompt, schema, { fewShot: options.compact ? 0 : FEW_SHOT });

      // One extra round at most: a second failure means the model is not
      // converging, and a third request is latency the user pays for nothing.
      const maxAttempts = validate ? 2 : 1;
      let sql = '';

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const reply = await chat(messages, REPLY_TOKENS, 0, { model: modelName });
        const last = !validate || attempt === maxAttempts - 1;
        // Prose on the first attempt goes back through validation, whose
        // syntax error tells the model to answer in SQL. On the last it is
        // refused rather than placed in the editor.
        let written = last ? sqlFrom(reply) : stripSqlFences(reply.text);
        if (!written) written = sqlFrom(reply);
        sql = unmaskSqlReply(masker, written);
        if (last) break;

        // No read-only gate here, deliberately. `validate` compiles the
        // statement instead of running it, so a write is as safe to check as
        // a read, and gating on read-only is precisely what stopped the old
        // loop from catching the errors that mattered.
        const error = await validate(sql);
        if (!error) break;

        messages = await repairMessages(masker, messages, written, error);
      }

      noteMasking(masker, names);
      return sql;
    } catch (error) {
      console.error('Error generating SQL query:', error);
      throw error;
    }
  },
  /**
   * Explain, in two or three sentences, why a query failed. Uses the engine's
   * real error and the schema, so it can point at the column that does exist.
   */
  async explainError(sql: string, error: string): Promise<string> {
    const { masker, names } = newMasker({ names: true });
    const text = proseFrom(await chat(await explainErrorMessages(masker, sql, error, currentSchema), EXPLAIN_TOKENS, 0.2));
    noteMasking(masker, names);
    return unmaskProseReply(masker, text);
  },
  /**
   * A corrected version of a query that failed, keeping its intent. When
   * `validate` is supplied the fix is compiled against the live database and,
   * if it still fails, sent back once with the new error, as Text to SQL does.
   */
  async fixQuery(sql: string, error: string, validate?: (sql: string) => Promise<string | null>): Promise<string> {
    const { masker, names } = newMasker({ names: true });
    let messages = await fixQueryMessages(masker, sql, error, currentSchema);
    const attempts = validate ? 2 : 1;
    let fixed = '';
    for (let attempt = 0; attempt < attempts; attempt++) {
      const reply = await chat(messages, REPLY_TOKENS, 0);
      const last = !validate || attempt === attempts - 1;
      let written = last ? sqlFrom(reply) : stripSqlFences(reply.text);
      if (!written) written = sqlFrom(reply);
      fixed = unmaskSqlReply(masker, written);
      if (last) break;
      const failure = await validate(fixed);
      if (!failure) break;
      messages = await repairMessages(masker, messages, written, failure);
    }
    noteMasking(masker, names);
    return fixed;
  },
  /**
   * Explain a query that has not failed: what it does and what to watch out
   * for. `plan` is plain EXPLAIN output, which describes the statement
   * without running it. Sample values are left out; the shape is enough.
   */
  async explainQuery(sql: string, plan: string | null): Promise<string> {
    const schema = currentSchema ? withoutSampleValues(currentSchema) : null;
    const { masker, names } = newMasker({ names: true });
    const text = proseFrom(await chat(await explainQueryMessages(masker, sql, plan, schema), 700, 0.2));
    noteMasking(masker, names);
    return unmaskProseReply(masker, text);
  },
  /** What the last Text to SQL, Explain or Fix request masked, or null when masking did not apply. */
  lastMasking(): MaskReport | null {
    return lastMasking;
  },
  /** Whether masking applies to the provider in use. */
  maskingOn(): boolean {
    const settings = getSettings();
    const provider = settings.activeProvider;
    return maskingApplies(settings.masking, provider, settings.configs[provider].endpoint);
  },
  /** Ask Star: whether the provider in use runs on this computer (Ollama, or an endpoint on localhost). */
  providerIsLocal(): boolean {
    const settings = getSettings();
    const provider = settings.activeProvider;
    return provider === 'ollama' || isLocalEndpoint(settings.configs[provider].endpoint);
  },
  /** Ask Star: the provider and where it is, which a consent to send data is given for. */
  providerKey(): string {
    const settings = getSettings();
    const provider = settings.activeProvider;
    const endpoint = settings.configs[provider].endpoint?.trim();
    let host = '';
    try {
      host = endpoint && needsEndpoint(provider) ? new URL(endpoint).host : '';
    } catch {
      host = endpoint ?? '';
    }
    return host ? `${provider}@${host}` : provider;
  },
  /** Ask Star: the provider's name as the panel shows it. */
  providerName(): string {
    return PROVIDER_NAMES[getSettings().activeProvider];
  },
  /**
   * Ask Star: the masker for a conversation's stand-ins, or null when masking
   * does not apply to the provider in use. The session is the conversation's,
   * so a value keeps its stand-in from one question to the next.
   */
  chatMasker(session: MaskSession): { masker: Masker | null; names: boolean } {
    const settings = getSettings();
    const provider = settings.activeProvider;
    if (!maskingApplies(settings.masking, provider, settings.configs[provider].endpoint)) return { masker: null, names: false };
    const dialect = currentSchema?.dialect ?? activeConnection()?.dialect ?? 'sqlite';
    return { masker: { session, ctx: maskContext(dialect, { names: settings.maskNames, schema: currentSchema }) }, names: settings.maskNames };
  },
  /** Ask Star: tool calls first, unless this model already refused them. */
  chatProtocol(): Protocol {
    return noToolCalling.has(modelKey()) ? 'text' : 'tools';
  },
  /**
   * Ask Star: whether the model closes its reasoning without opening it, or
   * null before its first whole reply. OpenAI, Claude and Gemini keep theirs
   * out of the answer.
   */
  chatClosesThinking(): boolean | null {
    return needsEndpoint(getSettings().activeProvider) ? (closesThinking()[modelKey()] ?? null) : false;
  },
  /**
   * Ask Star: one turn of the model, offered the tools when given them.
   * `onText` hears the reply's words as they are written, all of them so far.
   */
  async chatTurn(messages: ModelMessage[], tools: ToolSpec[] | null, signal?: AbortSignal, onText?: (text: string) => void): Promise<ModelTurn> {
    const settings = getSettings();
    const provider = settings.activeProvider;
    const model = settings.configs[provider].modelName || defaultModelFor(provider);
    const key = modelKey();
    if (tools && noToolCalling.has(key)) throw new ToolsUnsupportedError(`${model} has no tool calling.`);
    const body = {
      model,
      messages: chatMessages(messages),
      max_tokens: ASK_TOKENS,
      ...samplingFor(provider, 0.1),
      ...(tools ? { tools: chatTools(tools) } : {}),
    } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
    const noted = (turn: ModelTurn) => {
      noteClosing(key, turn);
      return turn;
    };
    try {
      const client = await activeClient();
      if (!noStreaming.has(key)) {
        const streamed = await streamedTurn(client, body, key, signal, onText);
        if (streamed) return noted(streamed);
      }
      return noted(turnOf(await client.chat.completions.create(body, { signal })));
    } catch (error) {
      if (tools && refusedTools(error)) {
        noToolCalling.add(key);
        throw new ToolsUnsupportedError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  },
};