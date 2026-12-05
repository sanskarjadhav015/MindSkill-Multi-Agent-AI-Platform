/**
 * ============================================================================
 * REACT / JSX / TSX PREVIEW BUNDLER CONTROLLER (`reactPreviewBundler.js`)
 * ============================================================================
 * Bounded singleton Web Worker coordinator for client-side React/JSX/TSX/ESM
 * compilation powered by self-hosted `esbuild-wasm@0.28.2` (`/esbuild.wasm`).
 *
 * Key Guarantees (Task 3.6I):
 * - Lazy initialization: zero Web Worker or WASM fetch occurs at import time
 *   or during classic HTML/CSS/JS preview rendering.
 * - Bounded worker lifecycle: maintains at most one active Web Worker instance.
 * - Request IDs, superseding cancellation, stale-result rejection, and hard
 *   build timeout with safe worker termination/recovery.
 * - Does not manipulate DOM or iframes directly.
 * ============================================================================
 */
import {
  ALLOWED_SANDBOX_PACKAGES,
  ESBUILD_WASM_VERSION,
  PINNED_SANDBOX_LUCIDE_VERSION,
  PINNED_SANDBOX_REACT_VERSION,
  buildPinnedImportMap,
  buildVirtualFileMap,
  selectReactEntryPoint,
} from "./reactVirtualFs.js";

export {
  ALLOWED_SANDBOX_PACKAGES,
  ESBUILD_WASM_VERSION,
  PINNED_SANDBOX_LUCIDE_VERSION,
  PINNED_SANDBOX_REACT_VERSION,
  buildPinnedImportMap,
};

export const DEFAULT_WASM_URL = "/esbuild.wasm";
export const DEFAULT_REACT_BUILD_TIMEOUT_MS = 15_000;

const emptyFailureResult = ({
  buildId = "",
  diagnostics = [],
  canceled = false,
  stale = false,
  timedOut = false,
} = {}) => ({
  success: false,
  buildId: String(buildId),
  bundledJs: "",
  bundledCss: "",
  usedDependencies: [],
  importMap: buildPinnedImportMap([]),
  entryFile: "",
  diagnostics,
  ...(canceled ? { canceled: true } : {}),
  ...(stale ? { stale: true } : {}),
  ...(timedOut ? { timedOut: true } : {}),
});

/**
 * Dependency-injectable factory creating a bounded single-worker React bundler.
 */
export const createReactPreviewBundler = ({
  createWorkerFn = () =>
    new Worker(new URL("./reactPreviewWorker.js", import.meta.url), {
      type: "module",
    }),
  wasmURL = DEFAULT_WASM_URL,
  timeoutMs = DEFAULT_REACT_BUILD_TIMEOUT_MS,
} = {}) => {
  let worker = null;
  let workerSpawnCount = 0;
  let buildCounter = 0;
  let latestBuildId = null;

  /** @type {Map<string, { resolve: Function, timer: any }>} */
  const pendingBuilds = new Map();
  const inactiveBuildIds = new Set();

  const settlePending = (buildId, result) => {
    const entry = pendingBuilds.get(buildId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingBuilds.delete(buildId);
    entry.resolve(result);
  };

  const terminateWorker = () => {
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination cleanup errors
      }
      worker = null;
    }
  };

  const cancelAllPending = ({
    canceled = true,
    stale = true,
    timedOut = false,
    reason = "Build superseded by a newer request.",
  } = {}) => {
    for (const [pendingId] of Array.from(pendingBuilds.entries())) {
      inactiveBuildIds.add(pendingId);
      settlePending(
        pendingId,
        emptyFailureResult({
          buildId: pendingId,
          canceled,
          stale,
          timedOut,
          diagnostics: reason
            ? [{ severity: "error", message: reason, file: "", line: null, column: null }]
            : [],
        })
      );
    }
  };

  const handleWorkerMessage = (event) => {
    const payload = event?.data;
    if (!payload || payload.type !== "COMPILE_RESULT") return;

    const id = String(payload.buildId ?? "");
    if (!id || inactiveBuildIds.has(id) || id !== latestBuildId || !pendingBuilds.has(id)) {
      return;
    }

    const res = payload.result || emptyFailureResult({
      buildId: id,
      diagnostics: [{ severity: "error", message: "Empty compiler worker response.", file: "", line: null, column: null }],
    });
    settlePending(id, { ...res, buildId: id });
  };

  const handleWorkerError = (event) => {
    const errorMsg = event?.message || "React compiler worker failed unexpectedly.";
    terminateWorker();
    for (const [pendingId] of Array.from(pendingBuilds.entries())) {
      inactiveBuildIds.add(pendingId);
      settlePending(
        pendingId,
        emptyFailureResult({
          buildId: pendingId,
          diagnostics: [{ severity: "error", message: errorMsg, file: "", line: null, column: null }],
        })
      );
    }
  };

  const ensureWorker = () => {
    if (worker) return worker;
    worker = createWorkerFn();
    workerSpawnCount += 1;
    worker.onmessage = handleWorkerMessage;
    worker.onerror = handleWorkerError;
    return worker;
  };

  const cancelBuild = (buildId) => {
    const id = String(buildId ?? "");
    if (!id || !pendingBuilds.has(id)) return false;
    inactiveBuildIds.add(id);
    settlePending(
      id,
      emptyFailureResult({
        buildId: id,
        canceled: true,
        stale: true,
        diagnostics: [{ severity: "error", message: "Compilation canceled.", file: "", line: null, column: null }],
      })
    );
    return true;
  };

  const bundleReactArtifact = async (artifactOrFiles, options = {}) => {
    buildCounter += 1;
    const buildId = options?.buildId != null ? String(options.buildId) : `react-build-${buildCounter}`;
    latestBuildId = buildId;

    // Supersede any still-running older build so stale results are rejected cleanly
    cancelAllPending({
      canceled: true,
      stale: true,
      reason: "Superseded by a newer preview compilation.",
    });

    // Fast fail invalid VFS / traversal / duplicate filenames before spinning up WASM worker
    const precheck = buildVirtualFileMap(artifactOrFiles);
    if (!precheck.ok) {
      return emptyFailureResult({
        buildId,
        diagnostics: precheck.diagnostics,
      });
    }

    const entryPoint = selectReactEntryPoint(precheck.fileMap, precheck.orderedPaths);
    if (!entryPoint) {
      return emptyFailureResult({
        buildId,
        diagnostics: [{
          severity: "error",
          message: "No JavaScript, TypeScript, JSX, or TSX entry file was found.",
          file: "",
          line: null,
          column: null,
        }],
      });
    }

    const effectiveTimeoutMs = Math.max(10, Number(options?.timeoutMs) || timeoutMs);
    const activeWorker = ensureWorker();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        inactiveBuildIds.add(buildId);
        // Terminate potentially hung WASM worker and clear reference so next build recovers cleanly
        terminateWorker();
        settlePending(
          buildId,
          emptyFailureResult({
            buildId,
            timedOut: true,
            diagnostics: [{
              severity: "error",
              message: `React preview compilation timed out after ${effectiveTimeoutMs}ms.`,
              file: "",
              line: null,
              column: null,
            }],
          })
        );
      }, effectiveTimeoutMs);

      pendingBuilds.set(buildId, { resolve, timer });

      try {
        activeWorker.postMessage({
          type: "COMPILE",
          buildId,
          wasmURL: options?.wasmURL || wasmURL,
          artifact: artifactOrFiles,
          options: {
            autoMount: options?.autoMount !== false,
          },
        });
      } catch (postErr) {
        inactiveBuildIds.add(buildId);
        terminateWorker();
        settlePending(
          buildId,
          emptyFailureResult({
            buildId,
            diagnostics: [{
              severity: "error",
              message: postErr?.message || "Failed to dispatch compile request to worker.",
              file: "",
              line: null,
              column: null,
            }],
          })
        );
      }
    });
  };

  const dispose = () => {
    cancelAllPending({ canceled: true, stale: true, reason: "Bundler disposed." });
    terminateWorker();
  };

  return {
    bundleReactArtifact,
    cancelBuild,
    cancelAllPending,
    dispose,
    hasActiveWorker: () => Boolean(worker),
    getWorkerSpawnCount: () => workerSpawnCount,
    getLatestBuildId: () => latestBuildId,
  };
};

export const defaultReactPreviewBundler = createReactPreviewBundler();

export const bundleReactArtifact = (artifactOrFiles, options = {}) =>
  defaultReactPreviewBundler.bundleReactArtifact(artifactOrFiles, options);

export const cancelReactArtifactBuild = (buildId) =>
  defaultReactPreviewBundler.cancelBuild(buildId);

export const disposeReactPreviewBundler = () =>
  defaultReactPreviewBundler.dispose();
