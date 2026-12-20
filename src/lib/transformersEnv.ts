// transformers.js, set up once for every local model the app runs: the
// embedding models for semantic search and the name model that masks personal
// data. Import transformers.js from here, so the setup has run before a model
// loads.

import { AutoModelForTokenClassification, AutoTokenizer, env, pipeline } from '@huggingface/transformers';

// By name: esbuild cannot share an `export *` of a package between the chunks
// of litedb-mcp that load a model.
export { AutoModelForTokenClassification, AutoTokenizer, env, pipeline };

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
  // In a worker the location is the worker's own script, in assets/.
  const here = (globalThis as unknown as { location: { href: string } }).location.href;
  const built = 'document' in globalThis ? './onnx/' : '../onnx/';
  onnxWasm.wasmPaths = new URL(vite.PROD ? built : '/onnx/', here).href;
}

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
