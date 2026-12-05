/**
 * ============================================================================
 * PURE PREVIEW SANDBOX BUILDER (`previewBuilder.js`)
 * ============================================================================
 * Constructs an isolated HTML `srcDoc` document for classic HTML/CSS/JS
 * web project artifacts rendered inside `<iframe sandbox="allow-scripts ...">`.
 *
 * Security & Reliability Guarantees (Task 3.6D P0 Step 1):
 * - Avoids `String.prototype.replace` replacement-string `$` pattern corruption
 *   (`$1`, `$$`, `$&`, `$'`, `` $` ``) by using function replacers and explicit
 *   string slicing.
 * - Escapes `</style>` inside CSS and `</script>` inside JS so user code
 *   cannot prematurely close enclosing HTML tags.
 * - Bundles all artifact `.css` and classic `.js` files in deterministic order
 *   and rewrites matching local relative `<link>` / `<script src>` references so
 *   dead parent-origin requests do not fail inside `about:srcdoc`.
 * - Installs a temporary, per-render, non-persistent in-memory compatibility
 *   shim for `localStorage` and `sessionStorage` when sandbox restrictions
 *   block native storage access (without enabling `allow-same-origin`).
 * - Places the bootstrap script in its own `<script>` tag before user scripts
 *   and keeps user scripts at top-level classic scope (never block-scoping
 *   multi-file globals inside a single `try { ... }`).
 *
 * Explicit Scope Note:
 * Does NOT transpile or execute JSX/TSX, TypeScript, ES modules (`import`/
 * `export`), Python, Java, or server-side frameworks.
 * ============================================================================
 */

const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export const PREVIEW_ERROR_MESSAGE_TYPE = "MINDSKILL_PREVIEW_ERROR";
export const VALID_PREVIEW_ERROR_KINDS = Object.freeze([
  "compile",
  "runtime",
  "syntax",
  "promise",
  "console",
  "resource",
]);
export const MAX_PREVIEW_ERROR_COUNT = 25;
export const MAX_PREVIEW_ERROR_LENGTH = 300;
export const MAX_PREVIEW_SOURCE_LENGTH = 120;
export const MAX_PREVIEW_ERROR_PAYLOAD_CHARS = 16_384;

const CDN_HEAD_INJECTION = [
  '<script src="https://cdn.tailwindcss.com"></script>',
  '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">',
  '<link rel="preconnect" href="https://fonts.googleapis.com">',
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
  '<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">',
  "<style>body { font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif; }</style>",
].join("\n");

/**
 * Strips control characters, redacts sensitive tokens/credentials/URL secrets,
 * and bounds message length before storing or rendering diagnostics as plain text.
 */
export const sanitizePreviewErrorText = (value = "", maxLength = MAX_PREVIEW_ERROR_LENGTH) => {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  const cleaned = String(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/((?:https?|wss?|mongodb(?:\+srv)?|rediss?|postgres(?:ql)?):\/\/[^\s:@/]+:)[^\s@/]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|auth|password|sig|signature)=)[^&\s"')]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1[REDACTED]")
    .replace(/((?:authorization|x-api-key|x-goog-api-key|api[-_]?key|secret|password)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|hf_[A-Za-z0-9]{10,})\b/g, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 4) return cleaned.slice(0, maxLength);
  return `${cleaned.slice(0, maxLength - 3)}...`;
};

/**
 * Deterministic hash-backed session token tying each iframe render to its parent
 * error listener so asynchronous messages from older iframes are rejected.
 */
export const computePreviewSessionId = (artifact = null, files = [], refreshKey = 0) => {
  let hash = 2166136261;
  const list = Array.isArray(files) ? files : [];
  for (let i = 0; i < list.length; i += 1) {
    const f = list[i];
    const sig = `${f?.name || ""}:${typeof f?.content === "string" ? f.content : ""}\u0000`;
    for (let j = 0; j < sig.length; j += 1) {
      hash ^= sig.charCodeAt(j);
      hash = Math.imul(hash, 16777619);
    }
  }
  const artifactPart = artifact?.id != null ? String(artifact.id) : "none";
  return `${artifactPart}:${Number(refreshKey) || 0}:${(hash >>> 0).toString(36)}`;
};

/**
 * Validates and normalizes `window.message` events sent from a sandboxed preview iframe.
 * Intentionally verifies `event.source === expectedWindow` + `sessionId` rather
 * than `event.origin` because `srcDoc` without `allow-same-origin` has an opaque `"null"` origin.
 */
export const parsePreviewErrorEvent = (event, { expectedWindow = null, expectedSessionId = "" } = {}) => {
  if (!event || !expectedWindow || event.source !== expectedWindow) {
    return null;
  }

  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  if (data.type !== PREVIEW_ERROR_MESSAGE_TYPE) {
    return null;
  }
  if (typeof data.sessionId !== "string" || !data.sessionId) {
    return null;
  }
  if (expectedSessionId && data.sessionId !== expectedSessionId) {
    return null;
  }
  if (typeof data.message !== "string") {
    return null;
  }

  // Guard against abusively large untrusted payloads while truncating moderate error messages
  if (data.message.length > MAX_PREVIEW_ERROR_PAYLOAD_CHARS) {
    return null;
  }
  if (typeof data.source === "string" && data.source.length > MAX_PREVIEW_ERROR_PAYLOAD_CHARS) {
    return null;
  }

  const kind = VALID_PREVIEW_ERROR_KINDS.includes(data.kind) ? data.kind : null;
  if (!kind) {
    return null;
  }

  const safeMessage = sanitizePreviewErrorText(data.message, MAX_PREVIEW_ERROR_LENGTH);
  if (!safeMessage) {
    return null;
  }

  const safeSource = typeof data.source === "string"
    ? sanitizePreviewErrorText(data.source, MAX_PREVIEW_SOURCE_LENGTH)
    : "";

  const line = typeof data.line === "number" && Number.isInteger(data.line) && data.line > 0 && data.line <= 1_000_000
    ? data.line
    : null;
  const column = typeof data.column === "number" && Number.isInteger(data.column) && data.column > 0 && data.column <= 1_000_000
    ? data.column
    : null;

  return {
    id: `${kind}:${safeMessage}:${safeSource}:${line ?? ""}:${column ?? ""}`,
    kind,
    message: safeMessage,
    source: safeSource,
    line,
    column,
    count: 1,
    timestamp: Date.now(),
  };
};

/**
 * Appends a validated preview error into a bounded list, incrementing repeat count
 * on duplicate messages from loops or re-renders instead of flooding the UI.
 */
export const appendPreviewError = (existingErrors = [], incomingError, maxErrors = MAX_PREVIEW_ERROR_COUNT) => {
  if (!incomingError || typeof incomingError !== "object") {
    return Array.isArray(existingErrors) ? existingErrors : [];
  }
  const current = Array.isArray(existingErrors) ? [...existingErrors] : [];
  const dupIdx = current.findIndex((item) => item?.id === incomingError.id);
  if (dupIdx !== -1) {
    const existing = current[dupIdx];
    current[dupIdx] = {
      ...existing,
      count: (existing.count || 1) + 1,
      timestamp: incomingError.timestamp || Date.now(),
    };
    return current;
  }

  current.push(incomingError);
  if (current.length > maxErrors) {
    return current.slice(current.length - maxErrors);
  }
  return current;
};

/**
 * Builds the sandbox bootstrap script scoped to `sessionId` injected before user scripts:
 * - Captures `window.onerror`, capture-phase runtime/syntax `error` events, resource-load
 *   failures (`script`, `link`, `img`, `video`, `audio`), `unhandledrejection`, and `console.error`.
 * - Forwards redacted plain-text payloads one-way to `window.parent` with circuit breakers.
 * - Installs a temporary, non-persistent in-memory `localStorage` / `sessionStorage` shim
 *   when opaque sandbox restrictions block Web Storage access.
 */
export const buildSandboxBootstrapScript = (sessionId = "default") => `
(function () {
  var SESSION_ID = ${JSON.stringify(String(sessionId || "default"))};
  var ERROR_TYPE = ${JSON.stringify(PREVIEW_ERROR_MESSAGE_TYPE)};
  var MAX_SENT = 50;
  var MAX_MSG_LEN = ${MAX_PREVIEW_ERROR_LENGTH};
  var MAX_SRC_LEN = ${MAX_PREVIEW_SOURCE_LENGTH};
  var sentCount = 0;
  var isEmitting = false;
  var lastRuntimeTickSig = "";
  var runtimeDedupTimer = null;
  var origConsoleError = typeof console !== "undefined" && typeof console.error === "function"
    ? console.error.bind(console)
    : null;

  function redactText(val, limit) {
    var str = String(val == null ? "" : val)
      .replace(/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]/g, " ")
      .replace(/((?:https?|wss?|mongodb(?:\\+srv)?|rediss?|postgres(?:ql)?):\\/\\/[^\\s:@/]+:)[^\\s@/]+@/gi, "$1[REDACTED]@")
      .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|auth|password|sig|signature)=)[^&\\s"')]+/gi, "$1[REDACTED]")
      .replace(/(Bearer\\s+)[A-Za-z0-9._\\-~+/]+=*/gi, "$1[REDACTED]")
      .replace(/((?:authorization|x-api-key|x-goog-api-key|api[-_]?key|secret|password)\\s*[:=]\\s*["']?)[^\\s"',}]+/gi, "$1[REDACTED]")
      .replace(/\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g, "[REDACTED_JWT]")
      .replace(/\\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|hf_[A-Za-z0-9]{10,})\\b/g, "[REDACTED]")
      .replace(/\\s+/g, " ")
      .trim();
    var cap = limit || MAX_MSG_LEN;
    if (str.length > cap) {
      str = str.slice(0, cap - 3) + "...";
    }
    return str;
  }

  function postError(kind, message, meta) {
    if (isEmitting || sentCount >= MAX_SENT) return;
    var text = redactText(message, MAX_MSG_LEN);
    if (!text) return;
    isEmitting = true;
    sentCount += 1;
    try {
      if (
        typeof window !== "undefined" &&
        window.parent &&
        window.parent !== window &&
        typeof window.parent.postMessage === "function"
      ) {
        window.parent.postMessage({
          type: ERROR_TYPE,
          sessionId: SESSION_ID,
          kind: kind,
          message: text,
          source: meta && meta.source ? redactText(meta.source, MAX_SRC_LEN) : "",
          line: meta && typeof meta.line === "number" && isFinite(meta.line) ? meta.line : null,
          column: meta && typeof meta.column === "number" && isFinite(meta.column) ? meta.column : null
        }, "*");
      }
    } catch {
      // Ignore postMessage delivery failures cleanly
    } finally {
      isEmitting = false;
    }
  }

  function classifyScriptKind(msg, errObj) {
    var name = errObj && errObj.name ? String(errObj.name) : "";
    if (/syntaxerror/i.test(name) || /\\bsyntaxerror\\b/i.test(String(msg || ""))) {
      return "syntax";
    }
    return "runtime";
  }

  function emitScriptErrorOnce(msg, src, line, col, errObj) {
    var safeLine = typeof line === "number" && isFinite(line) ? line : "";
    var sig = String(msg || "") + "|" + safeLine + "|" + String(col || "");
    if (sig && sig === lastRuntimeTickSig) return;
    lastRuntimeTickSig = sig;
    if (!runtimeDedupTimer && typeof setTimeout === "function") {
      runtimeDedupTimer = setTimeout(function () {
        lastRuntimeTickSig = "";
        runtimeDedupTimer = null;
      }, 0);
    }
    var finalMsg = msg || (errObj && errObj.message) || "Uncaught script error";
    postError(classifyScriptKind(finalMsg, errObj), finalMsg, {
      source: src,
      line: typeof line === "number" ? line : null,
      column: typeof col === "number" ? col : null
    });
  }

  if (typeof window !== "undefined") {
    window.__mindskillReportError = function (kind, message, meta) {
      var safeKind =
        kind === "runtime" ||
        kind === "syntax" ||
        kind === "promise" ||
        kind === "console" ||
        kind === "resource"
          ? kind
          : "runtime";
      postError(safeKind, message, meta);
    };

    var prevOnError = typeof window.onerror === "function" ? window.onerror : null;
    window.onerror = function (msg, url, line, col, err) {
      emitScriptErrorOnce(msg, url, line, col, err);
      if (prevOnError) {
        try { return prevOnError.apply(this, arguments); } catch { return false; }
      }
      return false;
    };

    if (typeof window.addEventListener === "function") {
      window.addEventListener("error", function (event) {
        if (event && event.target && event.target !== window) {
          var tag = event.target.tagName ? String(event.target.tagName).toLowerCase() : "resource";
          var url = event.target.currentSrc || event.target.src || event.target.href || "";
          postError("resource", "Failed to load <" + tag + ">" + (url ? ": " + url : ""), {
            source: url
          });
          return;
        }
        var msg = event && (event.message || (event.error && event.error.message));
        emitScriptErrorOnce(msg, event && event.filename, event && event.lineno, event && event.colno, event && event.error);
      }, true);

      window.addEventListener("unhandledrejection", function (event) {
        var reason = event ? event.reason : null;
        var msg = reason && typeof reason === "object" && typeof reason.message === "string"
          ? reason.message
          : String(reason == null ? "Unhandled Promise Rejection" : reason);
        postError("promise", msg, {});
      });
    }
  }

  function formatConsoleArg(arg) {
    if (arg instanceof Error) return (arg.name || "Error") + ": " + arg.message;
    if (typeof arg === "object" && arg !== null) {
      try { return JSON.stringify(arg); } catch { return "[Object]"; }
    }
    return String(arg);
  }

  if (typeof console !== "undefined") {
    console.error = function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i += 1) {
        parts.push(formatConsoleArg(arguments[i]));
      }
      postError("console", parts.join(" "), {});
      if (origConsoleError) {
        origConsoleError.apply(console, arguments);
      }
    };
  }

  function createMemoryStorage() {
    var store = new Map();
    return {
      getItem: function (key) {
        var k = String(key);
        return store.has(k) ? store.get(k) : null;
      },
      setItem: function (key, value) {
        store.set(String(key), String(value));
      },
      removeItem: function (key) {
        store.delete(String(key));
      },
      clear: function () {
        store.clear();
      },
      key: function (index) {
        var keys = Array.from(store.keys());
        var i = Number(index);
        return i >= 0 && i < keys.length ? keys[i] : null;
      },
      get length() {
        return store.size;
      }
    };
  }

  function ensureStorageShim(name) {
    try {
      var existing = window[name];
      if (existing) {
        var probe = "__mindskill_storage_probe__";
        existing.setItem(probe, "1");
        existing.removeItem(probe);
        return;
      }
    } catch {
      // Blocked by opaque sandbox origin; install temporary non-persistent memory shim
    }

    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: createMemoryStorage()
      });
    } catch {
      // Ignore if host environment forbids overriding window storage descriptors
    }
  }

  ensureStorageShim("localStorage");
  ensureStorageShim("sessionStorage");
})();
`.trim();

export const SANDBOX_BOOTSTRAP_SCRIPT = buildSandboxBootstrapScript("default");

export const normalizeArtifactPath = (rawPath = "") => {
  if (typeof rawPath !== "string") return "";
  return rawPath
    .split("#")[0]
    .split("?")[0]
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
};

const getBaseName = (path = "") => {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
};

const sanitizeArtifactFiles = (files = []) => {
  if (!Array.isArray(files)) return [];
  const valid = [];
  for (const file of files) {
    if (!file || typeof file.name !== "string" || typeof file.content !== "string") {
      continue;
    }
    const normalized = normalizeArtifactPath(file.name);
    if (!normalized) continue;
    valid.push({
      name: file.name.trim(),
      normalizedPath: normalized,
      lowerPath: normalized.toLowerCase(),
      content: file.content,
    });
  }
  return valid;
};

export const isHtmlFileName = (name = "") => {
  const lower = normalizeArtifactPath(name).toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
};

export const isCssFileName = (name = "") => {
  const lower = normalizeArtifactPath(name).toLowerCase();
  return lower.endsWith(".css");
};

export const isClassicJsFileName = (name = "") => {
  const lower = normalizeArtifactPath(name).toLowerCase();
  return lower.endsWith(".js") || lower.endsWith(".cjs");
};

export const hasPreviewableHtml = (files = []) =>
  sanitizeArtifactFiles(files).some((file) => isHtmlFileName(file.name));

/**
 * Resolves the primary HTML entry plus ordered CSS and classic JS files.
 */
export const resolvePreviewFiles = (files = []) => {
  const sanitized = sanitizeArtifactFiles(files);
  const htmlFiles = sanitized.filter((f) => isHtmlFileName(f.name));
  const cssFiles = sanitized.filter((f) => isCssFileName(f.name));
  const jsFiles = sanitized.filter((f) => isClassicJsFileName(f.name));

  const htmlFile =
    htmlFiles.find((f) => f.lowerPath === "index.html" || f.lowerPath.endsWith("/index.html")) ||
    htmlFiles[0] ||
    null;

  return {
    htmlFile,
    cssFiles,
    jsFiles,
  };
};

/**
 * Escapes closing `</style>` sequences inside generated CSS without mutating
 * valid selectors, rules, comments, or `$` sequences.
 */
export const escapeClosingStyleTag = (css = "") => {
  if (typeof css !== "string" || !css) return "";
  return css.replace(/<(\/style)/gi, (_, closing) => `<\\${closing}`);
};

/**
 * Escapes closing `</script>` sequences inside generated JavaScript without
 * corrupting `$` sequences or already-escaped `<\/script>` literals.
 */
export const escapeClosingScriptTag = (js = "") => {
  if (typeof js !== "string" || !js) return "";
  return js.replace(/<(\/script)/gi, (_, closing) => `<\\${closing}`);
};

const buildFileLookup = (typedFiles) => {
  const byLowerPath = new Map();
  const byLowerBase = new Map();

  for (const file of typedFiles) {
    if (!byLowerPath.has(file.lowerPath)) {
      byLowerPath.set(file.lowerPath, file);
    }
    const base = getBaseName(file.lowerPath);
    if (!byLowerBase.has(base)) {
      byLowerBase.set(base, file);
    } else {
      // Mark basename ambiguous so wrong folders do not cross-match
      byLowerBase.set(base, null);
    }
  }

  return (rawRef = "") => {
    const trimmed = String(rawRef).trim();
    if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) return null;
    const normalized = normalizeArtifactPath(trimmed).toLowerCase();
    if (!normalized) return null;
    if (byLowerPath.has(normalized)) return byLowerPath.get(normalized);
    const candidate = byLowerBase.get(getBaseName(normalized));
    return candidate || null;
  };
};

const parseTagAttributes = (attrText = "") => {
  const attrs = Object.create(null);
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(attrText)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = { present: true, value: val };
  }
  return attrs;
};

const renderStyleTag = (file) =>
  `<style data-artifact-file="${file.name.replace(/"/g, "&quot;")}">\n${escapeClosingStyleTag(file.content)}\n</style>`;

const renderScriptTag = (file) =>
  `<script data-artifact-file="${file.name.replace(/"/g, "&quot;")}">\n${escapeClosingScriptTag(file.content)}\n</script>`;

/**
 * Replaces matched local `<link rel="stylesheet" href="...">` tags in-place
 * with safe `<style>` blocks, and rewrites matched classic local
 * `<script src="...">` tags (inlining inside `<body>` or deferring `<head>` /
 * `defer` scripts to execute after body DOM parses).
 */
const resolveLocalHtmlReferences = (rawHtml, cssFiles, jsFiles) => {
  const findCssFile = buildFileLookup(cssFiles);
  const findJsFile = buildFileLookup(jsFiles);

  const consumedCssPaths = new Set();
  const consumedJsPaths = new Set();
  const deferredJsFiles = [];

  // 1. Replace matching local stylesheet `<link>` tags in-place
  let processedHtml = rawHtml.replace(/<link\b([^>]*?)\/?>/gi, (fullTag, attrText) => {
    const attrs = parseTagAttributes(attrText);
    const href = attrs.href?.value || "";
    const rel = (attrs.rel?.value || "").toLowerCase();
    const isStylesheet = rel.split(/\s+/).includes("stylesheet") || (!rel && isCssFileName(href));
    if (!isStylesheet || !href) return fullTag;

    const matched = findCssFile(href);
    if (!matched) return fullTag;

    if (consumedCssPaths.has(matched.lowerPath)) {
      return "";
    }
    consumedCssPaths.add(matched.lowerPath);
    return renderStyleTag(matched);
  });

  // 2. Determine where `</head>` / `<body>` fall so `<head>` scripts do not run before DOM exists
  const bodyMatch = /<body\b[^>]*>/i.exec(processedHtml);
  const bodyStartIndex = bodyMatch ? bodyMatch.index : -1;

  processedHtml = processedHtml.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
    (fullTag, attrText, _inner, offset) => {
      const attrs = parseTagAttributes(attrText);
      const src = attrs.src?.value || "";
      if (!src) return fullTag;

      const scriptType = (attrs.type?.value || "").trim().toLowerCase();
      if (scriptType === "module") return fullTag;

      const matched = findJsFile(src);
      if (!matched) return fullTag;

      const isInHead = bodyStartIndex !== -1 && offset < bodyStartIndex;
      const isDeferred = Boolean(attrs.defer?.present) || isInHead;

      if (consumedJsPaths.has(matched.lowerPath)) {
        return "";
      }
      consumedJsPaths.add(matched.lowerPath);

      if (isDeferred) {
        deferredJsFiles.push(matched);
        return "";
      }

      return renderScriptTag(matched);
    }
  );

  const unconsumedCssFiles = cssFiles.filter((f) => !consumedCssPaths.has(f.lowerPath));
  const trailingJsFiles = [
    ...deferredJsFiles,
    ...jsFiles.filter((f) => !consumedJsPaths.has(f.lowerPath)),
  ];

  return {
    html: processedHtml,
    unconsumedCssFiles,
    trailingJsFiles,
  };
};

const spliceBeforeClosingTag = (html, tagName, insertion, { beforeIndex = html.length } = {}) => {
  if (!insertion) return { html, inserted: true };
  const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");
  let lastMatch = null;
  let match;
  while ((match = closeRe.exec(html)) !== null) {
    if (match.index < beforeIndex) {
      lastMatch = match;
    }
  }
  if (!lastMatch) return { html, inserted: false };
  return {
    html: `${html.slice(0, lastMatch.index)}${insertion}${html.slice(lastMatch.index)}`,
    inserted: true,
  };
};

const spliceAfterOpeningTag = (html, tagName, insertion) => {
  if (!insertion) return { html, inserted: true };
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "i");
  const match = openRe.exec(html);
  if (!match) return { html, inserted: false };
  const insertAt = match.index + match[0].length;
  return {
    html: `${html.slice(0, insertAt)}${insertion}${html.slice(insertAt)}`,
    inserted: true,
  };
};

/**
 * Constructs a complete, safe HTML `srcDoc` document combining HTML, multiple
 * CSS files, multiple classic JS files, CDN helpers, and a temporary in-memory
 * `localStorage` / `sessionStorage` shim.
 *
 * @param {Array<{ name: string, content: string }>} files
 * @returns {string} Complete HTML document string for `<iframe srcDoc={...} />`
 */
export const buildPreviewDoc = (files = [], options = {}) => {
  const { htmlFile, cssFiles, jsFiles } = resolvePreviewFiles(files);
  const rawHtml =
    htmlFile?.content ??
    "<div style='padding:20px; font-family:sans-serif;'>No HTML file found.</div>";

  const {
    html: resolvedHtml,
    unconsumedCssFiles,
    trailingJsFiles,
  } = resolveLocalHtmlReferences(rawHtml, cssFiles, jsFiles);

  const sessionId = typeof options?.sessionId === "string" && options.sessionId
    ? options.sessionId
    : "default";
  const bootstrapScript = escapeClosingScriptTag(buildSandboxBootstrapScript(sessionId));
  const bootstrapScriptTag = `<script data-mindskill-sandbox="bootstrap">\n${bootstrapScript}\n</script>`;
  const extraCssBlock = unconsumedCssFiles.map(renderStyleTag).join("\n");
  const trailingJsBlock = trailingJsFiles.map(renderScriptTag).join("\n");

  const headInjections = [bootstrapScriptTag, CDN_HEAD_INJECTION]
    .filter(Boolean)
    .join("\n");

  let outputHtml = resolvedHtml;

  // Put CDN dependencies + sandbox bootstrap cleanly inside `<head>` so user CSS can override CDN defaults
  const openHead = spliceAfterOpeningTag(outputHtml, "head", `\n${headInjections}\n`);
  if (openHead.inserted) {
    outputHtml = openHead.html;
  } else {
    const bodyMatch = /<body\b[^>]*>/i.exec(outputHtml);
    const closeHead = spliceBeforeClosingTag(outputHtml, "head", `\n${headInjections}\n`, {
      beforeIndex: bodyMatch ? bodyMatch.index : outputHtml.length,
    });
    if (closeHead.inserted) {
      outputHtml = closeHead.html;
    } else {
      const openHtml = spliceAfterOpeningTag(outputHtml, "html", `\n<head>\n${headInjections}\n</head>`);
      if (openHtml.inserted) {
        outputHtml = openHtml.html;
      } else {
        outputHtml = `<head>\n${headInjections}\n</head>\n${outputHtml}`;
      }
    }
  }

  // Append any CSS files not already linked inside `<head>` before `</head>`
  if (extraCssBlock) {
    const bodyMatch = /<body\b[^>]*>/i.exec(outputHtml);
    const closeHeadForCss = spliceBeforeClosingTag(outputHtml, "head", `\n${extraCssBlock}\n`, {
      beforeIndex: bodyMatch ? bodyMatch.index : outputHtml.length,
    });
    if (closeHeadForCss.inserted) {
      outputHtml = closeHeadForCss.html;
    } else {
      outputHtml = `${outputHtml}\n${extraCssBlock}`;
    }
  }

  // Append remaining/deferred JS files before `</body>` (or `</html>`) so body DOM elements are ready
  if (trailingJsBlock) {
    const closeBody = spliceBeforeClosingTag(outputHtml, "body", `\n${trailingJsBlock}\n`);
    if (closeBody.inserted) {
      outputHtml = closeBody.html;
    } else {
      const closeHtml = spliceBeforeClosingTag(outputHtml, "html", `\n${trailingJsBlock}\n`);
      if (closeHtml.inserted) {
        outputHtml = closeHtml.html;
      } else {
        outputHtml = `${outputHtml}\n${trailingJsBlock}`;
      }
    }
  }

  if (!/<html\b/i.test(outputHtml)) {
    outputHtml = `<html lang="en">\n${outputHtml}\n</html>`;
  }
  if (!/<!doctype/i.test(outputHtml)) {
    outputHtml = `<!DOCTYPE html>\n${outputHtml}`;
  }

  return outputHtml;
};

export const ARTIFACT_PREVIEW_MODES = Object.freeze({
  CLASSIC_WEB: "classic",
  CLIENT_REACT: "react",
  UNSUPPORTED: "unsupported",
  CODE_ONLY: "code_only",
});

const UNSUPPORTED_RUNTIME_EXTENSIONS = new Set([
  ".py",
  ".java",
  ".go",
  ".rs",
  ".rb",
  ".php",
  ".cs",
  ".cpp",
  ".c",
  ".h",
  ".hpp",
  ".sql",
  ".sh",
  ".bat",
  ".ps1",
  ".kt",
  ".swift",
  ".dart",
]);

const UNSUPPORTED_SERVER_PACKAGES = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "@nestjs/core",
  "@nestjs/common",
  "mongoose",
  "pg",
  "mysql2",
  "@prisma/client",
  "sqlite3",
  "better-sqlite3",
  "next",
  "nuxt",
  "@sveltejs/kit",
  "astro",
]);

const REACT_OR_MODULE_EXTENSIONS = /\.(?:jsx|tsx|ts|mts|cts|mjs)$/i;
const SCRIPT_SOURCE_EXTENSIONS = /\.(?:js|jsx|ts|tsx|mjs|mts|cts|cjs)$/i;
const ESM_SYNTAX_RE =
  /^\s*(?:import\s+(?:[\w*{}\s,$]+\s+from\s+)?["'][^"']+["']|export\s+(?:default|const|let|var|function|class|\{|\*))/m;
const NEXTJS_PATH_RE =
  /(?:^|\/)(?:next\.config\.(?:js|mjs|ts)|middleware\.(?:js|ts)|pages\/api\/|app\/api\/|src\/app\/api\/|(?:src\/)?app\/(?:.+\/)?route\.(?:js|jsx|ts|tsx))$/i;
const NEXTJS_IMPORT_RE =
  /(?:import\s+[\s\S]*?\s+from|require\s*\()\s*["']next\/(?:server|headers|navigation|router|image|link|font(?:\/[^"']+)?)["']|export\s+(?:async\s+)?function\s+(?:getServerSideProps|getStaticProps)\b|^["']use server["']\s*;?/m;
const NODE_SERVER_IMPORT_RE =
  /(?:import\s+(?:[\w*{}\s,$]+\s+from\s+)?|require\s*\()\s*["'](?:node:[a-z0-9_/-]+|express|fastify|koa|hono|http|https|fs|fs\/promises|path|child_process|net|dgram|tls|cluster|worker_threads|sqlite3|better-sqlite3|pg|mysql2|mongoose|@prisma\/client)["']/;

const getFileExtension = (lowerPath = "") => {
  const base = getBaseName(lowerPath);
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
};

const detectUnsupportedRuntime = (sanitizedFiles) => {
  for (const file of sanitizedFiles) {
    const ext = getFileExtension(file.lowerPath);
    if (UNSUPPORTED_RUNTIME_EXTENSIONS.has(ext)) {
      return `Contains non-browser runtime file (${file.name}).`;
    }
    if (NEXTJS_PATH_RE.test(file.lowerPath)) {
      return `Contains Next.js server/routing file (${file.name}) that requires a Node/Next runtime.`;
    }
    if (file.lowerPath === "package.json" || file.lowerPath.endsWith("/package.json")) {
      try {
        const parsed = JSON.parse(file.content);
        const deps = {
          ...(parsed?.dependencies || {}),
          ...(parsed?.devDependencies || {}),
        };
        for (const pkgName of Object.keys(deps)) {
          const normalizedPkg = String(pkgName).trim().toLowerCase();
          if (UNSUPPORTED_SERVER_PACKAGES.has(normalizedPkg)) {
            return `Depends on server/framework package "${pkgName}" outside browser sandbox support.`;
          }
        }
      } catch {
        // Ignore malformed package.json during classification
      }
    }
    if (SCRIPT_SOURCE_EXTENSIONS.test(file.lowerPath)) {
      if (NEXTJS_IMPORT_RE.test(file.content)) {
        return `Uses Next.js server-side features in ${file.name} that cannot execute in a browser sandbox.`;
      }
      if (NODE_SERVER_IMPORT_RE.test(file.content)) {
        return `Uses Node.js/backend server APIs in ${file.name} that cannot execute in a browser sandbox.`;
      }
    }
  }
  return null;
};

/**
 * Classifies an artifact's file set into a preview execution mode without
 * initializing any compiler or Web Worker.
 *
 * @param {Array<{ name: string, content: string }>} files
 * @returns {{ mode: string, canPreview: boolean, reason: string }}
 */
export const classifyPreviewArtifact = (files = []) => {
  const sanitized = sanitizeArtifactFiles(files);
  if (sanitized.length === 0) {
    return {
      mode: ARTIFACT_PREVIEW_MODES.CODE_ONLY,
      canPreview: false,
      reason: "No files available to preview.",
    };
  }

  const unsupportedReason = detectUnsupportedRuntime(sanitized);
  if (unsupportedReason) {
    return {
      mode: ARTIFACT_PREVIEW_MODES.UNSUPPORTED,
      canPreview: false,
      reason: unsupportedReason,
    };
  }

  const hasReactOrModuleFile = sanitized.some((file) => {
    if (REACT_OR_MODULE_EXTENSIONS.test(file.lowerPath)) return true;
    if (
      (file.lowerPath.endsWith(".js") || file.lowerPath.endsWith(".cjs")) &&
      ESM_SYNTAX_RE.test(file.content)
    ) {
      return true;
    }
    return false;
  });

  if (hasReactOrModuleFile) {
    return {
      mode: ARTIFACT_PREVIEW_MODES.CLIENT_REACT,
      canPreview: true,
      reason: "Client-side React / ESM project compiled off-main-thread.",
    };
  }

  if (sanitized.some((file) => isHtmlFileName(file.name))) {
    return {
      mode: ARTIFACT_PREVIEW_MODES.CLASSIC_WEB,
      canPreview: true,
      reason: "Classic HTML/CSS/JavaScript web preview.",
    };
  }

  return {
    mode: ARTIFACT_PREVIEW_MODES.CODE_ONLY,
    canPreview: false,
    reason: "No HTML or React entry file detected.",
  };
};

/**
 * Converts esbuild/bundler failure diagnostics into bounded, redacted preview
 * error objects for unified display in the Preview Console.
 */
export const formatCompileDiagnosticsAsErrors = (diagnostics = []) => {
  if (!Array.isArray(diagnostics)) return [];
  const items = [];
  for (const diag of diagnostics) {
    if (!diag || typeof diag !== "object") continue;
    if (diag.severity === "warning") continue;

    const message = sanitizePreviewErrorText(
      diag.message || "Compilation error.",
      MAX_PREVIEW_ERROR_LENGTH
    );
    if (!message) continue;

    const source = typeof diag.file === "string"
      ? sanitizePreviewErrorText(diag.file, MAX_PREVIEW_SOURCE_LENGTH)
      : "";
    const line = typeof diag.line === "number" && Number.isInteger(diag.line) && diag.line > 0
      ? diag.line
      : null;
    const column = typeof diag.column === "number" && Number.isInteger(diag.column) && diag.column >= 0
      ? diag.column
      : null;

    items.push({
      id: `compile:${message}:${source}:${line ?? ""}:${column ?? ""}`,
      kind: "compile",
      message,
      source,
      line,
      column,
      count: 1,
      timestamp: 0,
    });
  }
  return items;
};

const extractSafeReactBodyContent = (files = []) => {
  const { htmlFile } = resolvePreviewFiles(files);
  if (!htmlFile || typeof htmlFile.content !== "string") {
    return { title: "MindSkill React App", bodyInnerHtml: '<div id="root"></div>' };
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(htmlFile.content);
  const rawTitle = titleMatch ? sanitizePreviewErrorText(titleMatch[1], 120) : "";
  const title = rawTitle || "MindSkill React App";

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(htmlFile.content);
  let bodyContent = bodyMatch
    ? bodyMatch[1]
    : htmlFile.content.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

  // Strip HTML shell tags and unbundled script/stylesheet references so Vite index.html
  // templates (e.g., `<script type="module" src="/src/main.jsx">`) never trigger broken loads
  bodyContent = bodyContent
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "")
    .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<link\b[^>]*\/?>/gi, "")
    .trim();

  if (!/\bid\s*=\s*(?:"root"|'root'|root\b)/i.test(bodyContent)) {
    bodyContent = bodyContent
      ? `${bodyContent}\n<div id="root"></div>`
      : '<div id="root"></div>';
  }

  return { title, bodyInnerHtml: bodyContent };
};

/**
 * Builds an isolated HTML `srcDoc` document for a compiled client-side React/JSX/TSX
 * bundle using a pinned `<script type="importmap">`, inline compiled CSS/ESM JS,
 * and the standard preview sandbox bootstrap script.
 *
 * @param {object} params
 * @param {object} params.compiled - Successful result object from `bundleReactArtifact` / `compileWithEsbuild`
 * @param {Array<{ name: string, content: string }>} [params.files]
 * @param {string} [params.sessionId]
 * @returns {string}
 */
export const buildReactPreviewDoc = ({ compiled, files = [], sessionId = "default" } = {}) => {
  if (!compiled || compiled.success !== true || typeof compiled.bundledJs !== "string") {
    return "";
  }

  const safeSessionId = typeof sessionId === "string" && sessionId ? sessionId : "default";
  const bootstrapScript = escapeClosingScriptTag(buildSandboxBootstrapScript(safeSessionId));
  const bootstrapTag = `<script data-mindskill-sandbox="bootstrap">\n${bootstrapScript}\n</script>`;

  const safeImports = {};
  const rawImports = compiled.importMap?.imports;
  if (rawImports && typeof rawImports === "object" && !Array.isArray(rawImports)) {
    for (const [spec, url] of Object.entries(rawImports)) {
      if (typeof spec === "string" && typeof url === "string" && /^https:\/\//i.test(url)) {
        safeImports[spec] = url;
      }
    }
  }
  const importMapJson = escapeClosingScriptTag(JSON.stringify({ imports: safeImports }, null, 2));
  const importMapTag = `<script type="importmap" data-mindskill-importmap="true">\n${importMapJson}\n</script>`;

  const rawCss = typeof compiled.bundledCss === "string" ? compiled.bundledCss.trim() : "";
  const styleTag = rawCss
    ? `<style data-mindskill-react-css="true">\n${escapeClosingStyleTag(rawCss)}\n</style>`
    : "";

  const safeBundledJs = escapeClosingScriptTag(compiled.bundledJs);
  const moduleScriptTag = `<script type="module" data-mindskill-react-bundle="true">\n${safeBundledJs}\n</script>`;

  const { title, bodyInnerHtml } = extractSafeReactBodyContent(files);
  const escapedTitle = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `  <title>${escapedTitle}</title>`,
    bootstrapTag,
    importMapTag,
    CDN_HEAD_INJECTION,
    styleTag,
    "</head>",
    "<body>",
    bodyInnerHtml,
    moduleScriptTag,
    "</body>",
    "</html>",
  ]
    .filter(Boolean)
    .join("\n");
};
