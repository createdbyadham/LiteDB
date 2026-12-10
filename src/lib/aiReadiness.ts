// Whether Text to SQL can work as set up, decided as its dialog opens, so it
// can say what is missing before a question is typed. On a fresh install the
// provider is Ollama, which most people do not run.
//
// A hosted provider needs a saved key. Ollama, or an OpenAI compatible server
// on this machine or the network (LM Studio), has to answer, and Ollama has
// to have the model. aiService asks the server; this decides, so the decision
// can be tested without a network.

import type { AIProvider } from './aiService';

/** The active provider as saved, keys included. */
export interface ProviderSetup {
  provider: AIProvider;
  /** The saved key, empty when there is none. */
  apiKey: string;
  endpoint?: string;
  /** The model that would run, after defaulting. */
  model: string;
}

/** What a server said when asked for its models. */
export type ServerAnswer =
  | { reached: false }
  /** It answered. `models` is null when the answer had no list in it: an older server, or one that wants a key. */
  | { reached: true; models: string[] | null };

export type TextToSqlReadiness =
  | { status: 'ready' }
  /** Ask the server at `endpoint` for its models, then decide again with its answer. */
  | { status: 'ask'; endpoint: string }
  /**
   * What is missing and what to do about it. `command`, when there is one,
   * appears in `detail` word for word, to be set as code.
   */
  | { status: 'missing'; title: string; detail: string; command?: string };

const READY: TextToSqlReadiness = { status: 'ready' };

/** The hosted providers, their names, and the key each takes. */
const HOSTED: Partial<Record<AIProvider, { name: string; key: string }>> = {
  openai: { name: 'OpenAI', key: 'an OpenAI API key' },
  anthropic: { name: 'Claude', key: 'an Anthropic API key' },
  gemini: { name: 'Gemini', key: 'a Google AI Studio key' },
};

/**
 * Ollama names a model with a tag, and `llama3` means `llama3:latest`. Case
 * is ignored: only a model that is surely not there counts as missing.
 */
function hasModel(models: string[], model: string): boolean {
  const wanted = model.toLowerCase();
  const tagged = wanted.includes(':') ? wanted : `${wanted}:latest`;
  return models.some((id) => {
    const name = id.toLowerCase();
    return name === wanted || name === tagged;
  });
}

/**
 * Ready, missing something, or a server to ask first. Called once without
 * an answer, and when it says to ask, again with what the server said.
 *
 * Only what is certain counts as missing. A compatible endpoint over https is
 * a hosted service, and whether it takes a key only a request can tell, so it
 * is ready; so is a server that answered without a list of models.
 */
export function textToSqlReadiness(setup: ProviderSetup, answer?: ServerAnswer): TextToSqlReadiness {
  const { provider } = setup;
  const hosted = HOSTED[provider];
  if (hosted) {
    if (setup.apiKey.trim()) return READY;
    return {
      status: 'missing',
      title: `${hosted.name} needs an API key`,
      detail: `Paste ${hosted.key} in Settings, or choose another provider.`,
    };
  }

  const ollama = provider === 'ollama';
  const endpoint = setup.endpoint?.trim() ?? '';
  if (!endpoint) {
    return {
      status: 'missing',
      title: 'Text to SQL needs an endpoint',
      detail: ollama
        ? 'Set the endpoint of your Ollama server in Settings, or add an OpenAI, Claude or Gemini key.'
        : 'Set the endpoint of your OpenAI compatible server in Settings, or choose another provider.',
    };
  }
  if (!ollama && /^https:\/\//i.test(endpoint)) return READY;
  if (!answer) return { status: 'ask', endpoint };

  if (!answer.reached) {
    return {
      status: 'missing',
      title: 'Text to SQL needs a model',
      detail: ollama
        ? `Ollama did not answer at ${endpoint}. Start Ollama, or add an OpenAI, Claude or Gemini key.`
        : `Nothing answered at ${endpoint}. Start the server, or choose another provider.`,
    };
  }
  // A blank name is the request's to refuse: there is no download to name.
  const model = setup.model.trim();
  if (ollama && answer.models && model && !hasModel(answer.models, model)) {
    const command = `ollama pull ${model}`;
    return {
      status: 'missing',
      title: `Ollama does not have ${model}`,
      detail: `Download it with ${command}, or choose a model it has in Settings.`,
      command,
    };
  }
  return READY;
}
