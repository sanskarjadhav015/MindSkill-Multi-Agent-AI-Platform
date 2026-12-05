/**
 * ============================================================================
 * VIRTUAL FILESYSTEM, ALLOWLIST & ESBUILD COMPILER PLUGIN (`reactVirtualFs.js`)
 * ============================================================================
 * Pure browser- and Node-compatible helpers powering MindSkill's sandboxed
 * React / JSX / TSX / ES-module preview compiler (`esbuild-wasm@0.28.2`).
 *
 * Security Invariants (Task 3.6I):
 * - Enforces relative workspace paths; rejects path traversal (`..`), absolute
 *   paths (`/..`, `C:\..`), protocol URLs, and duplicate normalized filenames.
 * - Rejects unknown bare imports, HTTP/CDN URLs inside code imports, SSR/Next.js
 *   APIs, and Node built-ins (`fs`, `path`, `express`, `next`, etc.) before any
 *   sandbox execution.
 * - Pins React/ReactDOM/lucide-react to single consistent versions sharing one
 *   React instance cleanly via explicit curated import definitions.
 * ============================================================================
 */

export const ESBUILD_WASM_VERSION = "0.28.2";
export const PINNED_SANDBOX_REACT_VERSION = "19.2.7";
export const PINNED_SANDBOX_LUCIDE_VERSION = "1.25.0";

export const ALLOWED_SANDBOX_PACKAGES = Object.freeze({
  react: Object.freeze({
    specifier: "react",
    version: PINNED_SANDBOX_REACT_VERSION,
    url: `https://esm.sh/react@${PINNED_SANDBOX_REACT_VERSION}`,
  }),
  "react/jsx-runtime": Object.freeze({
    specifier: "react/jsx-runtime",
    version: PINNED_SANDBOX_REACT_VERSION,
    url: `https://esm.sh/react@${PINNED_SANDBOX_REACT_VERSION}/jsx-runtime`,
  }),
  "react/jsx-dev-runtime": Object.freeze({
    specifier: "react/jsx-dev-runtime",
    version: PINNED_SANDBOX_REACT_VERSION,
    url: `https://esm.sh/react@${PINNED_SANDBOX_REACT_VERSION}/jsx-dev-runtime`,
  }),
  "react-dom": Object.freeze({
    specifier: "react-dom",
    version: PINNED_SANDBOX_REACT_VERSION,
    url: `https://esm.sh/react-dom@${PINNED_SANDBOX_REACT_VERSION}?external=react`,
  }),
  "react-dom/client": Object.freeze({
    specifier: "react-dom/client",
    version: PINNED_SANDBOX_REACT_VERSION,
    url: `https://esm.sh/react-dom@${PINNED_SANDBOX_REACT_VERSION}/client?external=react`,
  }),
  "lucide-react": Object.freeze({
    specifier: "lucide-react",
    version: PINNED_SANDBOX_LUCIDE_VERSION,
    url: `https://esm.sh/lucide-react@${PINNED_SANDBOX_LUCIDE_VERSION}?external=react,react-dom`,
  }),
});

const NODE_BUILTIN_MODULES = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "string_decoder", "sys",
  "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm", "wasi",
  "worker_threads", "zlib",
]);

const SERVER_ONLY_PACKAGES = new Set([
  "express", "fastify", "koa", "hono", "next", "nestjs", "mongoose",
  "prisma", "pg", "mysql", "mysql2", "sqlite", "sqlite3", "better-sqlite3",
  "ioredis", "redis", "nodemailer", "dotenv", "cors", "helmet", "multer",
  "puppeteer", "playwright",
]);

const URL_IMPORT_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:(?:[\\/]|$)/;
const EXTENSION_SEARCH_ORDER = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".css", ".json"];
const INDEX_SEARCH_ORDER = ["/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

export const SYNTHETIC_ENTRY_PATH = "__mindskill_entry__.jsx";

/**
 * Generates an explicit `<script type="importmap">` JSON object containing ONLY
 * approved pinned package URLs (`react`, `react-dom`, `lucide-react`, etc.).
 */
export const buildPinnedImportMap = (specifiers = Object.keys(ALLOWED_SANDBOX_PACKAGES)) => {
  const imports = {};
  for (const spec of specifiers) {
    const entry = ALLOWED_SANDBOX_PACKAGES[spec];
    if (entry) {
      imports[entry.specifier] = entry.url;
    }
  }
  return { imports };
};

/**
 * Validates and normalizes an artifact file path strictly as a relative POSIX path.
 * Rejects path traversal (`..`), absolute paths (`/`, `\`, `C:\`), protocol URLs,
 * control characters, and blank filenames.
 */
export const normalizeVirtualFilePath = (rawPath = "") => {
  if (typeof rawPath !== "string") {
    return { ok: false, error: "File path must be a non-empty string." };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: "File path cannot be empty." };
  }

  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: `Invalid control characters in file path "${trimmed}".` };
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || WINDOWS_DRIVE_RE.test(trimmed)) {
    return { ok: false, error: `Absolute file paths are not allowed: "${trimmed}".` };
  }

  if (URL_IMPORT_RE.test(trimmed)) {
    return { ok: false, error: `Protocol/URL file paths are not allowed: "${trimmed}".` };
  }

  const unixified = trimmed.replace(/\\/g, "/");
  const segments = unixified.split("/");
  const cleanSegments = [];

  for (const seg of segments) {
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return { ok: false, error: `Path traversal ("..") is not allowed in "${trimmed}".` };
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    return { ok: false, error: `Invalid file path "${trimmed}".` };
  }

  return { ok: true, path: cleanSegments.join("/") };
};

/**
 * Validates `{ id, type, title, files }` (or raw `files` array) into a canonical
 * virtual filesystem `Map<string, string>` rejecting duplicates & malformed entries.
 */
export const buildVirtualFileMap = (artifactOrFiles) => {
  const rawFiles = Array.isArray(artifactOrFiles)
    ? artifactOrFiles
    : artifactOrFiles?.files;

  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return {
      ok: false,
      fileMap: null,
      diagnostics: [{ severity: "error", message: "No source files supplied for bundling.", file: "", line: null, column: null }],
    };
  }

  const fileMap = new Map();
  const seenLowerPaths = new Map();
  const orderedPaths = [];

  for (let i = 0; i < rawFiles.length; i += 1) {
    const entry = rawFiles[i];
    if (!entry || typeof entry !== "object" || typeof entry.content !== "string") {
      return {
        ok: false,
        fileMap: null,
        diagnostics: [{
          severity: "error",
          message: `Invalid file entry at index ${i}: expected { name, content }.`,
          file: String(entry?.name || ""),
          line: null,
          column: null,
        }],
      };
    }

    const norm = normalizeVirtualFilePath(entry.name);
    if (!norm.ok) {
      return {
        ok: false,
        fileMap: null,
        diagnostics: [{
          severity: "error",
          message: norm.error,
          file: String(entry.name || ""),
          line: null,
          column: null,
        }],
      };
    }

    const lower = norm.path.toLowerCase();
    if (fileMap.has(norm.path) || seenLowerPaths.has(lower)) {
      const existingName = seenLowerPaths.get(lower) || norm.path;
      return {
        ok: false,
        fileMap: null,
        diagnostics: [{
          severity: "error",
          message: `Duplicate normalized file path "${norm.path}" (conflicts with "${existingName}").`,
          file: norm.path,
          line: null,
          column: null,
        }],
      };
    }

    seenLowerPaths.set(lower, norm.path);
    fileMap.set(norm.path, entry.content);
    orderedPaths.push(norm.path);
  }

  return {
    ok: true,
    fileMap,
    orderedPaths,
    diagnostics: [],
  };
};

const getParentDir = (filePath = "") => {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(0, idx) : "";
};

const resolveRelativeCandidate = (specifier, importerDir) => {
  const cleanSpec = String(specifier || "").split("?")[0].split("#")[0].replace(/\\/g, "/");
  if (cleanSpec.startsWith("/")) {
    // Allow POSIX virtual-root path inside VFS (e.g. "/src/components/Button") strictly within VFS bounds
    const parts = cleanSpec.split("/").filter((s) => s && s !== ".");
    if (parts.includes("..")) return { ok: false, error: `Relative import escapes workspace root: "${specifier}".` };
    return { ok: true, path: parts.join("/") };
  }

  const baseSegments = importerDir ? importerDir.split("/").filter(Boolean) : [];
  const specSegments = cleanSpec.split("/");

  for (const seg of specSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseSegments.length === 0) {
        return { ok: false, error: `Relative import escapes project root: "${specifier}".` };
      }
      baseSegments.pop();
      continue;
    }
    baseSegments.push(seg);
  }

  return { ok: true, path: baseSegments.join("/") };
};

/**
 * Resolves relative module imports deterministically across virtual project files,
 * including exact match, extension resolution (`.tsx`, `.ts`, `.jsx`, `.js`,
 * `.mjs`, `.css`, `.json`), and directory index files (`index.tsx`..`index.js`).
 */
export const resolveVirtualImport = (specifier, importerPath, fileMap) => {
  const importerDir = getParentDir(importerPath);
  const resolved = resolveRelativeCandidate(specifier, importerDir);
  if (!resolved.ok) return resolved;

  const base = resolved.path;
  if (!base) {
    return { ok: false, error: `Cannot resolve empty import "${specifier}" from "${importerPath}".` };
  }

  if (fileMap.has(base)) {
    return { ok: true, path: base };
  }

  for (const ext of EXTENSION_SEARCH_ORDER) {
    const candidate = `${base}${ext}`;
    if (fileMap.has(candidate)) {
      return { ok: true, path: candidate };
    }
  }

  for (const indexSuffix of INDEX_SEARCH_ORDER) {
    const candidate = `${base}${indexSuffix}`;
    if (fileMap.has(candidate)) {
      return { ok: true, path: candidate };
    }
  }

  return {
    ok: false,
    error: `Cannot find module "${specifier}" imported from "${importerPath || "project root"}".`,
  };
};

/**
 * Validates bare imports or rejects protocol/Node/server/unapproved specifiers.
 */
export const resolveBareDependency = (specifier = "") => {
  const clean = String(specifier || "").trim();
  if (!clean) {
    return { allowed: false, error: "Empty module specifier is not allowed." };
  }

  if (clean.startsWith("node:") || NODE_BUILTIN_MODULES.has(clean) || NODE_BUILTIN_MODULES.has(clean.split("/")[0])) {
    return {
      allowed: false,
      error: `Node.js built-in module "${clean}" is not supported in browser previews.`,
    };
  }

  if (URL_IMPORT_RE.test(clean)) {
    return {
      allowed: false,
      error: `Arbitrary external URL imports are not permitted in the sandbox: "${clean}".`,
    };
  }

  const pkgRoot = clean.startsWith("@")
    ? clean.split("/").slice(0, 2).join("/")
    : clean.split("/")[0];

  if (SERVER_ONLY_PACKAGES.has(pkgRoot) || clean.startsWith("next/") || clean.startsWith("@nestjs/")) {
    return {
      allowed: false,
      error: `Server-side package "${clean}" is not supported in browser previews.`,
    };
  }

  const allowed = ALLOWED_SANDBOX_PACKAGES[clean];
  if (!allowed) {
    return {
      allowed: false,
      error: `Package "${clean}" is not in the MindSkill sandbox dependency allowlist.`,
    };
  }

  return {
    allowed: true,
    entry: allowed,
  };
};

export const getEsbuildLoaderForPath = (filePath = "") => {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts")) return "ts";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".json")) return "json";
  return "js";
};

const isJsLikePath = (filePath = "") => /\.(?:tsx|ts|jsx|js|mjs)$/i.test(filePath);

const hasMountCall = (content = "") =>
  /\b(?:createRoot|hydrateRoot|ReactDOM\.render)\s*\(/.test(content);

export const selectReactEntryPoint = (fileMap, orderedPaths = []) => {
  const explicitPriority = [
    "src/main.tsx",
    "src/main.jsx",
    "src/main.ts",
    "src/main.js",
    "main.tsx",
    "main.jsx",
    "main.ts",
    "main.js",
    "src/index.tsx",
    "src/index.jsx",
    "src/index.ts",
    "src/index.js",
    "index.tsx",
    "index.jsx",
    "src/App.tsx",
    "src/App.jsx",
    "App.tsx",
    "App.jsx",
  ];

  for (const candidate of explicitPriority) {
    if (fileMap.has(candidate)) {
      return candidate;
    }
  }

  for (const path of orderedPaths) {
    if (isJsLikePath(path)) {
      return path;
    }
  }

  return null;
};

const normalizeDiagnosticPath = (rawFile = "") =>
  String(rawFile || "").replace(/^vfs:/, "");

export const formatEsbuildDiagnostics = (messages = [], severity = "error") => {
  if (!Array.isArray(messages)) return [];
  return messages.map((msg) => ({
    severity,
    message: msg?.text || "Unknown compilation failure",
    file: normalizeDiagnosticPath(msg?.location?.file || ""),
    line: typeof msg?.location?.line === "number" ? msg.location.line : null,
    column: typeof msg?.location?.column === "number" ? msg.location.column : null,
    ...(msg?.location?.lineText ? { sourceLine: msg.location.lineText } : {}),
  }));
};

/**
 * Compiles a React/JSX/TSX/ESM virtual project using an injected `esbuild`
 * instance (`esbuild-wasm` in Worker/browser or `esbuild-wasm` in Node tests).
 * Does NOT touch the DOM or manipulate any iframe.
 */
export const compileWithEsbuild = async (esbuildApi, artifactOrFiles, options = {}) => {
  const buildId = options.buildId != null ? String(options.buildId) : "build-0";
  const autoMount = options.autoMount !== false;

  if (!esbuildApi || typeof esbuildApi.build !== "function") {
    return {
      success: false,
      buildId,
      bundledJs: "",
      bundledCss: "",
      usedDependencies: [],
      importMap: buildPinnedImportMap([]),
      entryFile: "",
      diagnostics: [{
        severity: "error",
        message: "esbuild compiler instance is not initialized.",
        file: "",
        line: null,
        column: null,
      }],
    };
  }

  const vfs = buildVirtualFileMap(artifactOrFiles);
  if (!vfs.ok) {
    return {
      success: false,
      buildId,
      bundledJs: "",
      bundledCss: "",
      usedDependencies: [],
      importMap: buildPinnedImportMap([]),
      entryFile: "",
      diagnostics: vfs.diagnostics,
    };
  }

  const { fileMap, orderedPaths } = vfs;
  const targetEntry = selectReactEntryPoint(fileMap, orderedPaths);
  if (!targetEntry) {
    return {
      success: false,
      buildId,
      bundledJs: "",
      bundledCss: "",
      usedDependencies: [],
      importMap: buildPinnedImportMap([]),
      entryFile: "",
      diagnostics: [{
        severity: "error",
        message: "No JavaScript, TypeScript, JSX, or TSX entry file was found.",
        file: "",
        line: null,
        column: null,
      }],
    };
  }

  const targetContent = fileMap.get(targetEntry) || "";
  const shouldSynthesizeMount = autoMount && !hasMountCall(targetContent);
  const buildEntry = shouldSynthesizeMount ? SYNTHETIC_ENTRY_PATH : targetEntry;

  const usedDependencies = new Set();
  const loadedCssPaths = new Set();
  const warnings = [];

  const vfsPlugin = {
    name: "mindskill-virtual-fs",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path === SYNTHETIC_ENTRY_PATH) {
          return { path: SYNTHETIC_ENTRY_PATH, namespace: "vfs" };
        }

        if (args.kind === "entry-point") {
          return { path: args.path, namespace: "vfs" };
        }

        const isRelativeOrRoot =
          args.path.startsWith("./") ||
          args.path.startsWith("../") ||
          args.path.startsWith("/");

        if (isRelativeOrRoot) {
          const importer = normalizeDiagnosticPath(args.importer);
          const resolved = resolveVirtualImport(args.path, importer, fileMap);
          if (!resolved.ok) {
            return { errors: [{ text: resolved.error }] };
          }
          return { path: resolved.path, namespace: "vfs" };
        }

        const bareCheck = resolveBareDependency(args.path);
        if (!bareCheck.allowed) {
          return { errors: [{ text: bareCheck.error }] };
        }

        usedDependencies.add(bareCheck.entry.specifier);
        return { path: bareCheck.entry.specifier, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: "vfs" }, (args) => {
        if (args.path === SYNTHETIC_ENTRY_PATH) {
          const relativeTarget = targetEntry.startsWith("./") ? targetEntry : `./${targetEntry}`;
          const hasDefaultExport = /\bexport\s+default\b/.test(targetContent);
          const rootImportLine = hasDefaultExport
            ? `import ResolvedRoot from ${JSON.stringify(relativeTarget)};`
            : `import { App as ResolvedRoot } from ${JSON.stringify(relativeTarget)};`;

          return {
            loader: "jsx",
            contents: [
              'import * as ReactModule from "react";',
              'import { createRoot } from "react-dom/client";',
              rootImportLine,
              "",
              "class SandboxErrorBoundary extends ReactModule.Component {",
              "  constructor(props) {",
              "    super(props);",
              "    this.state = {",
              "      hasError: Boolean(props && props.initialError),",
              '      errorMessage: props && props.initialError ? String(props.initialError) : "",',
              "    };",
              "  }",
              "",
              "  static getDerivedStateFromError(error) {",
              "    const msg =",
              '      error && typeof error === "object" && error.message',
              "        ? String(error.message)",
              '        : String(error || "Unexpected React render error");',
              "    return { hasError: true, errorMessage: msg };",
              "  }",
              "",
              "  componentDidCatch(error, info) {",
              "    const msg =",
              '      error && typeof error === "object" && error.message',
              "        ? String(error.message)",
              '        : String(error || "React component threw during render");',
              "    const componentLine =",
              '      info && typeof info.componentStack === "string"',
              '        ? info.componentStack.trim().split("\\n")[0] || ""',
              '        : "";',
              '    if (typeof window !== "undefined" && typeof window.__mindskillReportError === "function") {',
              '      window.__mindskillReportError("runtime", msg, {',
              '        source: componentLine || "React ErrorBoundary",',
              "      });",
              '    } else if (typeof console !== "undefined" && typeof console.error === "function") {',
              '      console.error("React ErrorBoundary:", msg);',
              "    }",
              "  }",
              "",
              "  render() {",
              "    if (this.state.hasError) {",
              "      return ReactModule.createElement(",
              '        "div",',
              "        {",
              '          role: "alert",',
              '          "data-mindskill-error-boundary": "true",',
              "          style: {",
              '            fontFamily: "system-ui, -apple-system, sans-serif",',
              '            maxWidth: "560px",',
              '            margin: "32px auto",',
              '            padding: "20px",',
              '            borderRadius: "12px",',
              '            border: "1px solid #fecdd3",',
              '            backgroundColor: "#fff1f2",',
              '            color: "#881337",',
              "          },",
              "        },",
              "        ReactModule.createElement(",
              '          "div",',
              '          { style: { fontWeight: 700, fontSize: "14px", marginBottom: "6px" } },',
              '          "React Runtime Error"',
              "        ),",
              "        ReactModule.createElement(",
              '          "pre",',
              "          {",
              "            style: {",
              '              margin: "0 0 12px 0",',
              '              padding: "10px",',
              '              borderRadius: "8px",',
              '              backgroundColor: "#ffffff",',
              '              border: "1px solid #ffe4e6",',
              '              fontSize: "12px",',
              '              whiteSpace: "pre-wrap",',
              '              wordBreak: "break-word",',
              "            },",
              "          },",
              '          this.state.errorMessage || "A component failed to render."',
              "        ),",
              "        ReactModule.createElement(",
              '          "button",',
              "          {",
              '            type: "button",',
              '            onClick: () => this.setState({ hasError: false, errorMessage: "" }),',
              "            style: {",
              '              padding: "6px 12px",',
              '              borderRadius: "8px",',
              '              border: "1px solid #fda4af",',
              '              backgroundColor: "#ffffff",',
              '              color: "#9f1239",',
              '              fontSize: "12px",',
              '              fontWeight: 600,',
              '              cursor: "pointer",',
              "            },",
              "          },",
              '          "Try Again"',
              "        )",
              "      );",
              "    }",
              "    return this.props.children;",
              "  }",
              "}",
              "",
              'const mountNode = typeof document !== "undefined" ? document.getElementById("root") : null;',
              "if (mountNode) {",
              "  if (!ResolvedRoot) {",
              '    const missingMsg = "React entry module must export a default component or named `App` component.";',
              '    if (typeof window !== "undefined" && typeof window.__mindskillReportError === "function") {',
              `      window.__mindskillReportError("runtime", missingMsg, { source: ${JSON.stringify(targetEntry)} });`,
              "    }",
              "    createRoot(mountNode).render(",
              "      ReactModule.createElement(SandboxErrorBoundary, { initialError: missingMsg }, null)",
              "    );",
              "  } else {",
              "    createRoot(mountNode).render(",
              "      ReactModule.createElement(",
              "        SandboxErrorBoundary,",
              "        null,",
              "        ReactModule.createElement(ResolvedRoot)",
              "      )",
              "    );",
              "  }",
              "}",
            ].join("\n"),
          };
        }

        const contents = fileMap.get(args.path);
        if (typeof contents !== "string") {
          return {
            errors: [{ text: `Missing virtual file "${args.path}".` }],
          };
        }

        const loader = getEsbuildLoaderForPath(args.path);
        if (loader === "css") {
          loadedCssPaths.add(args.path);
        }

        return {
          contents,
          loader,
        };
      });
    },
  };

  try {
    const result = await esbuildApi.build({
      entryPoints: [buildEntry],
      bundle: true,
      write: false,
      outdir: "out",
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      jsxImportSource: "react",
      sourcemap: false,
      metafile: false,
      logLevel: "silent",
      plugins: [vfsPlugin],
    });

    if (Array.isArray(result?.warnings) && result.warnings.length > 0) {
      warnings.push(...formatEsbuildDiagnostics(result.warnings, "warning"));
    }

    let bundledJs = "";
    let esbuildCss = "";

    for (const out of result?.outputFiles || []) {
      const outPath = String(out?.path || "").toLowerCase();
      if (outPath.endsWith(".css")) {
        esbuildCss += `${esbuildCss ? "\n" : ""}${out.text}`;
      } else {
        bundledJs += `${bundledJs ? "\n" : ""}${out.text}`;
      }
    }

    // Also capture standalone `.css` files in the artifact that were not imported via JS
    const standaloneCssParts = [];
    for (const filePath of orderedPaths) {
      if (filePath.toLowerCase().endsWith(".css") && !loadedCssPaths.has(filePath)) {
        const cssText = fileMap.get(filePath) || "";
        if (cssText.trim()) {
          standaloneCssParts.push(`/* ${filePath} */\n${cssText}`);
        }
      }
    }

    const bundledCss = [esbuildCss, ...standaloneCssParts].filter(Boolean).join("\n\n");

    // Ensure React JSX runtime is always present in usedDependencies when JSX transforms ran
    if (/from\s+["']react\/jsx-runtime["']/.test(bundledJs)) {
      usedDependencies.add("react/jsx-runtime");
    }
    if (/from\s+["']react\/jsx-dev-runtime["']/.test(bundledJs)) {
      usedDependencies.add("react/jsx-dev-runtime");
    }
    if (/from\s+["']react["']/.test(bundledJs)) {
      usedDependencies.add("react");
    }
    if (/from\s+["']react-dom\/client["']/.test(bundledJs)) {
      usedDependencies.add("react-dom/client");
    }

    const depList = Array.from(usedDependencies).sort();

    return {
      success: true,
      buildId,
      bundledJs,
      bundledCss,
      usedDependencies: depList,
      importMap: buildPinnedImportMap(depList),
      entryFile: targetEntry,
      diagnostics: warnings,
    };
  } catch (err) {
    const errorDiagnostics = Array.isArray(err?.errors) && err.errors.length > 0
      ? formatEsbuildDiagnostics(err.errors, "error")
      : [{
          severity: "error",
          message: err?.message || "React compilation failed.",
          file: targetEntry,
          line: null,
          column: null,
        }];

    return {
      success: false,
      buildId,
      bundledJs: "",
      bundledCss: "",
      usedDependencies: [],
      importMap: buildPinnedImportMap([]),
      entryFile: targetEntry,
      diagnostics: [...errorDiagnostics, ...warnings],
    };
  }
};
