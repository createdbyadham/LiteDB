import { pipeline, env } from '@huggingface/transformers';

// The package loads its ONNX runtime from cdn.jsdelivr.net. The webview CSP
// does not allow that host, so the app serves the runtime's .mjs and .wasm
// itself (see vite.config.ts). Only the app: the MCP server imports this
// module under Node, where there is no Vite and `import.meta.env` is
// undefined, and onnxruntime-node finds its own files there.
//
// The path is made absolute against the page because onnxruntime-web loads
// the .mjs with import(), and a relative import() resolves against the
// bundled chunk in /assets/ rather than the page. `globalThis` rather than
// `location` so this compiles under a tsconfig with no DOM types.
//
// A folder, not the { mjs, wasm } pair transformers.js 4 sets by default:
// given the pair, it caches the .mjs and imports it from a blob: URL, which
// the CSP's script-src does not allow. Given a folder, onnxruntime-web names
// the files itself, and vite.config.ts serves the ones it asks for.
const vite = (import.meta as ImportMeta & { env?: { PROD?: boolean } }).env;
const onnxWasm = env.backends.onnx.wasm;
if (vite && onnxWasm) {
  const page = (globalThis as unknown as { location: { href: string } }).location.href;
  onnxWasm.wasmPaths = new URL(vite.PROD ? './onnx/' : '/onnx/', page).href;
}

type FeatureExtractor = {
  (text: string, options?: { pooling?: string; normalize?: boolean }): Promise<{ data: Float32Array }>;
};

type PipelineProgress = {
  status?: string;
  progress?: number;
  file?: string;
};

// Models are fetched from the Hugging Face CDN rather than looked for on
// disk first, in both hosts.
env.allowLocalModels = false;

// Only a browser has a Cache API. transformers.js does not degrade when asked
// for one it cannot provide, it throws "Browser cache is not available in
// this environment" before the first byte is fetched, so this has to be a
// question about the host rather than a constant. Node falls back to the
// filesystem cache, which transformers.js enables on its own. Probed with `in`
// rather than `typeof` so it compiles under a tsconfig with no DOM types.
env.useBrowserCache = 'caches' in globalThis;

/**
 * Where downloaded model files are kept, outside the browser.
 *
 * Left alone in a browser, where the Cache API decides. In Node the default
 * is a directory inside `node_modules/@huggingface/transformers`, which is the
 * wrong place for a published package to write to; the MCP server points this
 * at the app's own data directory so a model downloaded once is reused.
 */
export function configureEmbeddingCache(directory: string): void {
    env.cacheDir = directory;
}

// Available models
export interface EmbeddingModel {
  id: string;
  name: string;
  huggingFaceId: string;
  dimensions: number;
  size: string;
  description: string;
}

export const AVAILABLE_MODELS: EmbeddingModel[] = [
  {
    id: 'minilm',
    name: 'all-MiniLM-L6-v2',
    huggingFaceId: 'Xenova/all-MiniLM-L6-v2',
    dimensions: 384,
    size: '~23MB',
    description: 'Fast & lightweight'
  },
  {
    id: 'bge-base',
    name: 'bge-base-en-v1.5',
    huggingFaceId: 'Xenova/bge-base-en-v1.5',
    dimensions: 768,
    size: '~110MB',
    description: 'Balanced quality/speed'
  },
  {
    id: 'bge-large',
    name: 'bge-large-en-v1.5',
    huggingFaceId: 'Xenova/bge-large-en-v1.5',
    dimensions: 1024,
    size: '~335MB',
    description: 'Best quality'
  }
];

// Current loaded model state
let currentModel: EmbeddingModel | null = null;
let embedder: FeatureExtractor | null = null;
let isLoading = false;
let loadError: string | null = null;

export interface LocalEmbeddingService {
  isReady: boolean;
  isLoading: boolean;
  error: string | null;
  currentModel: EmbeddingModel | null;
  availableModels: EmbeddingModel[];
  initialize: (modelId: string) => Promise<boolean>;
  embed: (text: string) => Promise<number[]>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
  unload: () => void;
}

// Progress callback type
type ProgressCallback = (progress: { status: string; progress?: number; file?: string }) => void;

let progressCallback: ProgressCallback | null = null;

export function setProgressCallback(callback: ProgressCallback | null) {
  progressCallback = callback;
}

async function initializeEmbedder(modelId: string): Promise<boolean> {
  const model = AVAILABLE_MODELS.find(m => m.id === modelId);
  if (!model) {
    loadError = `Unknown model: ${modelId}`;
    return false;
  }

  // If same model is already loaded, return true
  if (embedder && currentModel?.id === modelId) {
    return true;
  }

  // If different model, unload first
  if (embedder && currentModel?.id !== modelId) {
    embedder = null;
    currentModel = null;
  }

  if (isLoading) {
    // Wait for existing initialization
    while (isLoading) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return embedder !== null && currentModel?.id === modelId;
  }

  isLoading = true;
  loadError = null;

  try {
    embedder = (await pipeline('feature-extraction', model.huggingFaceId, {
      // The 8-bit weights, onnx/model_quantized.onnx, in both hosts. Version 2
      // of transformers.js loaded them by default and every vector already
      // stored was made with them. Versions 3 and 4 pick full precision under
      // Node, whose vectors would not match.
      dtype: 'q8',
      progress_callback: (data: PipelineProgress) => {
        if (progressCallback) {
          progressCallback({
            status: data.status || 'loading',
            progress: data.progress,
            file: data.file
          });
        }
      }
    })) as unknown as FeatureExtractor;

    currentModel = model;
    isLoading = false;
    return true;
  } catch (error) {
    console.error('Failed to initialize embedding model:', error);
    loadError = error instanceof Error ? error.message : 'Failed to load model';
    isLoading = false;
    embedder = null;
    currentModel = null;
    return false;
  }
}

async function embed(text: string): Promise<number[]> {
  if (!embedder || !currentModel) {
    throw new Error('No embedding model loaded. Call initialize() first.');
  }

  try {
    const output = await embedder(text, { pooling: 'mean', normalize: true });
    return Array.from(output.data as Float32Array);
  } catch (error) {
    console.error('Embedding error:', error);
    throw error;
  }
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  if (!embedder || !currentModel) {
    throw new Error('No embedding model loaded. Call initialize() first.');
  }

  try {
    const results: number[][] = [];
    for (const text of texts) {
      const output = await embedder(text, { pooling: 'mean', normalize: true });
      results.push(Array.from(output.data as Float32Array));
    }
    return results;
  } catch (error) {
    console.error('Batch embedding error:', error);
    throw error;
  }
}

function unload() {
  embedder = null;
  currentModel = null;
  loadError = null;
}

export const localEmbeddings: LocalEmbeddingService = {
  get isReady() {
    return embedder !== null && currentModel !== null;
  },
  get isLoading() {
    return isLoading;
  },
  get error() {
    return loadError;
  },
  get currentModel() {
    return currentModel;
  },
  availableModels: AVAILABLE_MODELS,
  initialize: initializeEmbedder,
  embed,
  embedBatch,
  unload
};

export default localEmbeddings;
