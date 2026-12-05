/**
 * ============================================================================
 * DEDICATED ESBUILD-WASM COMPILER WEB WORKER (`reactPreviewWorker.js`)
 * ============================================================================
 * Keeps React/JSX/TSX/ESM bundling off the main React UI thread.
 * Initializes `esbuild-wasm@0.28.2` lazily on the first compile request using
 * the self-hosted `/esbuild.wasm` binary with `worker: false` (since we already
 * execute inside a dedicated Web Worker).
 * ============================================================================
 */
import * as esbuild from "esbuild-wasm/esm/browser.js";
import { compileWithEsbuild } from "./reactVirtualFs.js";

let initPromise = null;
let initializedWasmUrl = null;

const ensureEsbuildInitialized = async (wasmURL = "/esbuild.wasm") => {
  if (initPromise && initializedWasmUrl === wasmURL) {
    return initPromise;
  }

  initializedWasmUrl = wasmURL;
  initPromise = esbuild
    .initialize({
      wasmURL,
      worker: false,
    })
    .catch((err) => {
      initPromise = null;
      initializedWasmUrl = null;
      throw err;
    });

  return initPromise;
};

self.onmessage = async (event) => {
  const payload = event?.data;
  if (!payload || payload.type !== "COMPILE") {
    return;
  }

  const { buildId, wasmURL = "/esbuild.wasm", artifact, options = {} } = payload;

  try {
    await ensureEsbuildInitialized(wasmURL);
    const result = await compileWithEsbuild(esbuild, artifact, {
      ...options,
      buildId,
    });

    self.postMessage({
      type: "COMPILE_RESULT",
      buildId,
      result,
    });
  } catch (err) {
    self.postMessage({
      type: "COMPILE_RESULT",
      buildId,
      result: {
        success: false,
        buildId: String(buildId ?? ""),
        bundledJs: "",
        bundledCss: "",
        usedDependencies: [],
        importMap: { imports: {} },
        entryFile: "",
        diagnostics: [{
          severity: "error",
          message: err?.message || "Failed to initialize React sandbox compiler.",
          file: "",
          line: null,
          column: null,
        }],
      },
    });
  }
};
