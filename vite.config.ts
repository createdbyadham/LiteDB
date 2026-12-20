import { defaultClientConditions, defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import fs from "fs";
import path from "path";

/**
 * Serve the ONNX runtime @huggingface/transformers would fetch from jsDelivr
 * from this app instead. transformers.js 4 runs onnxruntime-web's webgpu
 * build, which import()s its asyncify .mjs from the folder wasmPaths names,
 * and the .mjs loads the .wasm beside it. Only that pair: the package's other
 * builds are never loaded.
 */
function onnxWasm(): Plugin {
  const src = path.resolve("node_modules/onnxruntime-web/dist");
  const files = ["ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm"];
  const types: Record<string, string> = { ".wasm": "application/wasm", ".mjs": "text/javascript" };
  return {
    name: "onnx-wasm",
    // onnxruntime-web's default build embeds the .mjs and names the .wasm in
    // a `new URL(..., import.meta.url)`, which Vite copies into assets/: a
    // second 27 MB copy nothing loads once wasmPaths is set. This condition
    // picks its build that expects both files to be served, as they are here.
    config: () => ({
      resolve: { conditions: ["onnxruntime-web-use-extern-wasm", ...defaultClientConditions] },
    }),
    configureServer(server) {
      server.middlewares.use("/onnx", (req, res, next) => {
        const name = path.basename((req.url || "").split("?")[0]);
        if (!files.includes(name)) return next();
        res.setHeader("Content-Type", types[path.extname(name)]);
        fs.createReadStream(path.join(src, name)).pipe(res);
      });
    },
    generateBundle(_, bundle) {
      // An upgrade that moved transformers.js to another onnxruntime-web
      // build would ask for files this does not ship, and only fail once a
      // model loads. The build fails instead.
      const loads = Object.values(bundle).some((out) => out.type === "chunk" && out.code.includes(files[0]));
      if (!loads) this.error(`no chunk loads ${files[0]}; serve the runtime files onnxruntime-web asks for`);
      for (const name of files) {
        this.emitFile({
          type: "asset",
          fileName: `onnx/${name}`,
          source: fs.readFileSync(path.join(src, name)),
        });
      }
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), onnxWasm()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  // 4. to make use of `TAURI_DEBUG` and other env variables
  envPrefix: ["VITE_", "TAURI_"],
  // The name finder's worker (src/lib/privacy/names.worker.ts) loads
  // transformers.js, which is split into chunks: only an ES module worker can be.
  worker: { format: 'es' },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: "assets",
    // Tauri supports es2021
    target: process.env.TAURI_PLATFORM == "windows" ? "chrome105" : "safari15",
    // don't minify for debug builds
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    // produce sourcemaps for debug builds
    sourcemap: !!process.env.TAURI_DEBUG,
  },
}));
