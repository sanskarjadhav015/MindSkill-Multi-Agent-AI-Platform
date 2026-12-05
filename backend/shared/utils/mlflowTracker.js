/**
 * ============================================================================
 * STANDALONE MLFLOW REST 2.0 TRACKING CLIENT (`mlflowTracker.js`)
 * ============================================================================
 * Lightweight, zero-Python MLflow Tracking REST API client for Node.js ESM
 * targeting DagsHub-hosted (or standard) MLflow servers:
 * - Disabled by default unless `MLFLOW_TRACKING_ENABLED === "true"`.
 * - Safe to import with missing credentials or disabled state (no side effects).
 * - Uses native `fetch` with HTTP Basic Auth and bounded request timeouts.
 * - Fails open on every network, HTTP, timeout, or serialization error.
 * - Uses a bounded asynchronous queue so MLflow I/O never blocks user requests.
 * - Strictly strips/redacts prompts, responses, documents, base64, PII, and
 *   credentials; never invents unknown token counts or cost metrics.
 * ============================================================================
 */

export const DEFAULT_MLFLOW_EXPERIMENT_NAME = "MindSkill AI";
export const DEFAULT_MLFLOW_HTTP_TIMEOUT_MS = 5000;
export const DEFAULT_MLFLOW_FLUSH_INTERVAL_MS = 2000;
export const DEFAULT_MLFLOW_MAX_QUEUE_SIZE = 500;
export const DEFAULT_MLFLOW_SHUTDOWN_TIMEOUT_MS = 3000;

const MLFLOW_MAX_KEY_CHARS = 250;
const MLFLOW_MAX_PARAM_VALUE_CHARS = 500;
const MLFLOW_MAX_TAG_VALUE_CHARS = 1000;
const MLFLOW_MAX_BATCH_PARAMS = 100;
const MLFLOW_MAX_BATCH_TAGS = 100;
const MLFLOW_MAX_BATCH_METRICS = 1000;
const MLFLOW_MAX_BATCH_TOTAL = 1000;
const LOG_THROTTLE_MS = 10_000;

const VALID_RUN_STATUSES = new Set([
    "RUNNING",
    "SCHEDULED",
    "FINISHED",
    "FAILED",
    "KILLED"
]);

// Keys that must NEVER be transmitted to MLflow (matched after camelCase -> snake_case normalization)
const BLOCKED_KEY_RE =
    /(?:^|[._])(?:prompt|prompts|ai_response|response_text|completion|completions|content|message|messages|history|conversation_summary|pdf|document|doc_text|image|images|base64|email|user_id|raw_user|username|password|passwd|secret|api_key|authorization|cookie|presigned|signature|credential|dagshub_token)(?:$|[._])|(?:^|[._])(?:access|refresh|id|auth|bearer|session)_token$/i;

const parsePositiveInt = (raw, fallback) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
};

const normalizeTrackingUri = (rawUri) => {
    if (typeof rawUri !== "string" || !rawUri.trim()) return "";
    try {
        const parsed = new URL(rawUri.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return "";
        }
        // Reject embedded user:pass in URI; auth must use Basic header credentials
        if (parsed.username || parsed.password) {
            parsed.username = "";
            parsed.password = "";
        }
        return parsed.toString().replace(/\/+$/, "");
    } catch {
        return "";
    }
};

/**
 * Redacts credentials, tokens, URL query secrets, emails, and base64 payloads
 * from strings before logging or storing MLflow metadata.
 */
export const sanitizeTrackingText = (value, { maxChars = 500, secrets = [] } = {}) => {
    if (value === null || value === undefined) return "";
    let text = typeof value === "string" ? value : String(value);
    if (!text) return "";

    text = text
        .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[image data omitted]")
        .replace(/data:application\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[binary data omitted]")
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9+/]{128,}={0,2}(?![A-Za-z0-9_-])/g, "[base64 payload omitted]")
        .replace(/((?:https?|mongodb(?:\+srv)?|rediss?|postgres(?:ql)?|mysql):\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)[^&\s"')]+/gi, "$1[REDACTED]")
        .replace(/((?:Basic|Bearer)\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1[REDACTED]")
        .replace(/((?:authorization|x-api-key|x-goog-api-key|x-gateway-secret|x-internal-secret|cookie|password|token|secret)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
        .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,})\b/g, "[REDACTED]")
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");

    for (const secret of secrets) {
        if (typeof secret === "string" && secret.length >= 4) {
            text = text.split(secret).join("[REDACTED]");
        }
    }

    text = text.replace(/\s+/g, " ").trim();
    if (maxChars && text.length > maxChars) {
        text = `${text.slice(0, Math.max(4, maxChars - 3)).trimEnd()}...`;
    }
    return text;
};

const sanitizeKey = (key) => {
    if (typeof key !== "string") return "";
    const trimmed = key.trim();
    if (!trimmed) return "";
    const normalizedForCheck = trimmed
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[-\s]+/g, "_")
        .toLowerCase();
    if (BLOCKED_KEY_RE.test(normalizedForCheck)) return "";
    const cleaned = trimmed.replace(/[^A-Za-z0-9_.\-/ ]/g, "_");
    return cleaned.slice(0, MLFLOW_MAX_KEY_CHARS);
};

export const normalizeRunStatus = (status) => {
    if (typeof status !== "string" || !status.trim()) return "FINISHED";
    const upper = status.trim().toUpperCase();
    if (VALID_RUN_STATUSES.has(upper)) return upper;
    if (upper === "SUCCESS" || upper === "OK" || upper === "COMPLETED") return "FINISHED";
    if (upper === "FAILURE" || upper === "FAIL" || upper === "ERROR" || upper === "TIMEOUT") return "FAILED";
    return "FINISHED";
};

export const sanitizeParams = (paramsInput, secrets = []) => {
    const entries = Array.isArray(paramsInput)
        ? paramsInput.map((p) => [p?.key, p?.value])
        : (paramsInput && typeof paramsInput === "object" ? Object.entries(paramsInput) : []);

    const out = [];
    const seen = new Set();
    for (const [rawKey, rawVal] of entries) {
        if (rawVal === undefined || rawVal === null) continue;
        const key = sanitizeKey(rawKey);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const valStr = sanitizeTrackingText(rawVal, { maxChars: MLFLOW_MAX_PARAM_VALUE_CHARS, secrets });
        if (!valStr) continue;
        out.push({ key, value: valStr });
    }
    return out;
};

export const sanitizeTags = (tagsInput, secrets = []) => {
    const entries = Array.isArray(tagsInput)
        ? tagsInput.map((t) => [t?.key, t?.value])
        : (tagsInput && typeof tagsInput === "object" ? Object.entries(tagsInput) : []);

    const out = [];
    const seen = new Set();
    for (const [rawKey, rawVal] of entries) {
        if (rawVal === undefined || rawVal === null) continue;
        const key = sanitizeKey(rawKey);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const valStr = sanitizeTrackingText(rawVal, { maxChars: MLFLOW_MAX_TAG_VALUE_CHARS, secrets });
        if (!valStr) continue;
        out.push({ key, value: valStr });
    }
    return out;
};

/**
 * Normalizes numeric metrics strictly: drops null, undefined, NaN, Infinity,
 * and non-numeric values so unknown token usage or cost is never fabricated.
 */
export const sanitizeMetrics = (metricsInput, defaultTimestamp = Date.now()) => {
    const items = Array.isArray(metricsInput)
        ? metricsInput
        : (metricsInput && typeof metricsInput === "object"
            ? Object.entries(metricsInput).map(([key, value]) => ({ key, value }))
            : []);

    const out = [];
    for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const key = sanitizeKey(item.key);
        if (!key) continue;
        if (typeof item.value !== "number" || !Number.isFinite(item.value)) {
            continue;
        }
        const timestamp = Number.isInteger(item.timestamp) && item.timestamp > 0
            ? item.timestamp
            : defaultTimestamp;
        const metric = { key, value: item.value, timestamp };
        if (Number.isInteger(item.step)) {
            metric.step = item.step;
        }
        out.push(metric);
    }
    return out;
};

/**
 * Resolves MLflow tracking settings from explicit overrides and environment variables.
 */
export const resolveMlflowConfig = (overrides = {}, env = process.env) => {
    const enabledRaw = overrides.enabled !== undefined
        ? overrides.enabled
        : env?.MLFLOW_TRACKING_ENABLED;
    const enabled = typeof enabledRaw === "boolean"
        ? enabledRaw
        : String(enabledRaw || "").trim().toLowerCase() === "true";

    const rawUri = overrides.trackingUri ?? env?.MLFLOW_TRACKING_URI ?? "";
    const trackingUri = normalizeTrackingUri(rawUri);
    const username = String(overrides.username ?? env?.MLFLOW_TRACKING_USERNAME ?? "").trim();
    const password = String(overrides.password ?? env?.MLFLOW_TRACKING_PASSWORD ?? "").trim();

    const experimentName = String(
        overrides.experimentName ?? (env?.MLFLOW_EXPERIMENT_NAME || DEFAULT_MLFLOW_EXPERIMENT_NAME)
    ).trim() || DEFAULT_MLFLOW_EXPERIMENT_NAME;

    const httpTimeoutMs = parsePositiveInt(
        overrides.httpTimeoutMs ?? env?.MLFLOW_HTTP_TIMEOUT_MS,
        DEFAULT_MLFLOW_HTTP_TIMEOUT_MS
    );
    const flushIntervalMs = parsePositiveInt(
        overrides.flushIntervalMs ?? env?.MLFLOW_FLUSH_INTERVAL_MS,
        DEFAULT_MLFLOW_FLUSH_INTERVAL_MS
    );
    const maxQueueSize = parsePositiveInt(
        overrides.maxQueueSize ?? env?.MLFLOW_MAX_QUEUE_SIZE,
        DEFAULT_MLFLOW_MAX_QUEUE_SIZE
    );
    const shutdownTimeoutMs = parsePositiveInt(
        overrides.shutdownTimeoutMs ?? env?.MLFLOW_SHUTDOWN_TIMEOUT_MS,
        DEFAULT_MLFLOW_SHUTDOWN_TIMEOUT_MS
    );

    const hasValidCredentials = Boolean(trackingUri && username && password);
    const isActive = Boolean(enabled && hasValidCredentials);

    return {
        enabled,
        isActive,
        hasValidCredentials,
        trackingUri,
        username,
        password,
        experimentName,
        httpTimeoutMs,
        flushIntervalMs,
        maxQueueSize,
        shutdownTimeoutMs
    };
};

const chunkBatchPayload = ({ runId, metrics = [], params = [], tags = [] }) => {
    const chunks = [];
    let mIdx = 0;
    let pIdx = 0;
    let tIdx = 0;

    while (mIdx < metrics.length || pIdx < params.length || tIdx < tags.length) {
        let budget = MLFLOW_MAX_BATCH_TOTAL;

        const mTake = Math.min(metrics.length - mIdx, MLFLOW_MAX_BATCH_METRICS, budget);
        const batchMetrics = metrics.slice(mIdx, mIdx + mTake);
        mIdx += mTake;
        budget -= mTake;

        const pTake = Math.min(params.length - pIdx, MLFLOW_MAX_BATCH_PARAMS, budget);
        const batchParams = params.slice(pIdx, pIdx + pTake);
        pIdx += pTake;
        budget -= pTake;

        const tTake = Math.min(tags.length - tIdx, MLFLOW_MAX_BATCH_TAGS, budget);
        const batchTags = tags.slice(tIdx, tIdx + tTake);
        tIdx += tTake;

        const payload = { run_id: runId };
        if (batchMetrics.length > 0) payload.metrics = batchMetrics;
        if (batchParams.length > 0) payload.params = batchParams;
        if (batchTags.length > 0) payload.tags = batchTags;
        chunks.push(payload);
    }

    return chunks;
};

/**
 * Creates a standalone MLflow REST 2.0 tracking client with bounded async queueing,
 * credential redaction, request timeouts, and fail-open execution.
 */
export const createMlflowTracker = (options = {}) => {
    const env = options.env || process.env;
    const fetchFn = options.fetchFn || globalThis.fetch;
    const logger = options.logger || console;

    const getConfig = () => resolveMlflowConfig(options, env);
    const initialConfig = getConfig();

    const queue = [];
    const experimentCache = new Map();
    const experimentInflight = new Map();

    let flushTimer = null;
    let activeFlushPromise = null;
    let activeFlushController = null;
    let activeShutdownPromise = null;
    let shutdownCompletedResult = null;
    let isShuttingDown = false;
    let warnedMisconfigured = false;
    let lastErrorLogAt = 0;

    const stats = {
        enqueued: 0,
        flushed: 0,
        failed: 0,
        dropped: 0
    };

    const getSecretsList = (cfg) => {
        const list = [];
        if (cfg.password) list.push(cfg.password);
        if (cfg.username && cfg.password) {
            list.push(Buffer.from(`${cfg.username}:${cfg.password}`).toString("base64"));
        }
        return list;
    };

    const warnThrottled = (prefix, message, secrets = []) => {
        const now = Date.now();
        if (now - lastErrorLogAt < LOG_THROTTLE_MS) return;
        lastErrorLogAt = now;
        try {
            const safeMsg = sanitizeTrackingText(message, { maxChars: 240, secrets });
            logger?.warn?.(`[MLflow] ${prefix}: ${safeMsg}`);
        } catch {
            // Never allow logging failures to surface
        }
    };

    const ensureReadyConfig = () => {
        const cfg = getConfig();
        if (!cfg.enabled) {
            return { ready: false, reason: "disabled", cfg };
        }
        if (!cfg.hasValidCredentials) {
            if (!warnedMisconfigured) {
                warnedMisconfigured = true;
                warnThrottled(
                    "Tracking disabled",
                    "Missing or invalid MLFLOW_TRACKING_URI, MLFLOW_TRACKING_USERNAME, or MLFLOW_TRACKING_PASSWORD",
                    getSecretsList(cfg)
                );
            }
            return { ready: false, reason: "missing_credentials", cfg };
        }
        if (typeof fetchFn !== "function") {
            return { ready: false, reason: "fetch_unavailable", cfg };
        }
        return { ready: true, reason: null, cfg };
    };

    const request = async (method, endpoint, { body, query, cfg: explicitCfg, signal } = {}) => {
        const check = explicitCfg
            ? { ready: Boolean(explicitCfg.isActive && typeof fetchFn === "function"), cfg: explicitCfg, reason: explicitCfg.isActive ? null : "disabled" }
            : ensureReadyConfig();

        if (!check.ready) {
            return { ok: false, skipped: true, reason: check.reason, status: null, data: null };
        }

        if (signal?.aborted) {
            return {
                ok: false,
                skipped: false,
                status: null,
                errorCode: "ABORTED",
                error: "MLflow request aborted",
                data: null
            };
        }

        const cfg = check.cfg;
        const secrets = getSecretsList(cfg);
        const authHeader = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString("base64")}`;
        secrets.push(authHeader);

        let url = `${cfg.trackingUri}/api/2.0/mlflow/${endpoint.replace(/^\/+/, "")}`;
        if (query && typeof query === "object") {
            const params = new URLSearchParams();
            for (const [k, v] of Object.entries(query)) {
                if (v !== undefined && v !== null) params.set(k, String(v));
            }
            const qs = params.toString();
            if (qs) url = `${url}?${qs}`;
        }

        const controller = new AbortController();
        const onExternalAbort = () => {
            controller.abort(signal?.reason || new Error("MLflow request aborted"));
        };
        if (signal) {
            signal.addEventListener("abort", onExternalAbort, { once: true });
        }

        const timer = setTimeout(() => {
            controller.abort(new Error(`MLflow request timed out after ${cfg.httpTimeoutMs}ms`));
        }, cfg.httpTimeoutMs);

        let onControllerAbort = null;
        try {
            const fetchOpts = {
                method,
                headers: {
                    Authorization: authHeader,
                    Accept: "application/json",
                    ...(body !== undefined ? { "Content-Type": "application/json" } : {})
                },
                signal: controller.signal,
                ...(body !== undefined ? { body: JSON.stringify(body) } : {})
            };

            const fetchPromise = Promise.resolve().then(() => fetchFn(url, fetchOpts));
            fetchPromise.catch(() => {});

            const abortPromise = new Promise((_resolve, reject) => {
                onControllerAbort = () => {
                    reject(controller.signal.reason || new Error("MLflow request aborted"));
                };
                if (controller.signal.aborted) {
                    onControllerAbort();
                } else {
                    controller.signal.addEventListener("abort", onControllerAbort, { once: true });
                }
            });

            const res = await Promise.race([fetchPromise, abortPromise]);
            let rawText = "";
            let data = null;
            if (typeof res?.text === "function") {
                rawText = await res.text();
                if (rawText) {
                    try {
                        data = JSON.parse(rawText);
                    } catch {
                        data = null;
                    }
                }
            } else if (typeof res?.json === "function") {
                try {
                    data = await res.json();
                } catch {
                    data = null;
                }
            }

            if (!res?.ok) {
                const errorCode = data?.error_code || null;
                const safeDetail = sanitizeTrackingText(data?.message || rawText || res?.statusText || `HTTP ${res?.status}`, {
                    maxChars: 200,
                    secrets
                });
                return {
                    ok: false,
                    skipped: false,
                    status: res?.status ?? null,
                    errorCode,
                    error: safeDetail,
                    data
                };
            }

            return {
                ok: true,
                skipped: false,
                status: res.status,
                errorCode: null,
                error: null,
                data: data ?? {}
            };
        } catch (err) {
            const isTimeout = controller.signal.aborted || err?.name === "AbortError" || err?.name === "TimeoutError";
            const safeErr = sanitizeTrackingText(err?.message || err?.name || "Network error", {
                maxChars: 200,
                secrets
            });
            return {
                ok: false,
                skipped: false,
                status: null,
                errorCode: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
                error: safeErr,
                data: null
            };
        } finally {
            clearTimeout(timer);
            if (onControllerAbort) {
                controller.signal.removeEventListener("abort", onControllerAbort);
            }
            if (signal) {
                signal.removeEventListener("abort", onExternalAbort);
            }
        }
    };

    const findExperimentByName = async (experimentName, { signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready) return null;

        const targetName = String(experimentName || check.cfg.experimentName).trim() || DEFAULT_MLFLOW_EXPERIMENT_NAME;
        const res = await request("GET", "experiments/get-by-name", {
            query: { experiment_name: targetName },
            cfg: check.cfg,
            signal
        });

        if (!res.ok) {
            if (res.status !== 404 && res.errorCode !== "RESOURCE_DOES_NOT_EXIST") {
                warnThrottled("Experiment lookup failed", res.error || `HTTP ${res.status}`, getSecretsList(check.cfg));
            }
            return null;
        }

        const exp = res.data?.experiment || null;
        if (!exp || exp.lifecycle_stage === "deleted") {
            return null;
        }
        return exp;
    };

    const createExperiment = async (experimentName, tags = [], { signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || signal?.aborted) return null;

        const secrets = getSecretsList(check.cfg);
        const targetName = String(experimentName || check.cfg.experimentName).trim() || DEFAULT_MLFLOW_EXPERIMENT_NAME;
        const cleanTags = sanitizeTags(tags, secrets);
        const body = {
            name: targetName,
            ...(cleanTags.length > 0 ? { tags: cleanTags } : {})
        };

        const res = await request("POST", "experiments/create", { body, cfg: check.cfg, signal });
        if (!res.ok) {
            if (res.errorCode === "RESOURCE_ALREADY_EXISTS" && !signal?.aborted) {
                const existing = await findExperimentByName(targetName, { signal });
                return existing?.experiment_id || null;
            }
            warnThrottled("Experiment creation failed", res.error || `HTTP ${res.status}`, secrets);
            return null;
        }

        return res.data?.experiment_id || null;
    };

    const ensureExperiment = async (experimentName, { signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || signal?.aborted) return null;

        const targetName = String(experimentName || check.cfg.experimentName).trim() || DEFAULT_MLFLOW_EXPERIMENT_NAME;
        if (experimentCache.has(targetName)) {
            return experimentCache.get(targetName);
        }
        if (experimentInflight.has(targetName)) {
            return experimentInflight.get(targetName);
        }

        const pending = (async () => {
            try {
                const existing = await findExperimentByName(targetName, { signal });
                if (existing?.experiment_id) {
                    experimentCache.set(targetName, existing.experiment_id);
                    return existing.experiment_id;
                }
                if (signal?.aborted) return null;
                const createdId = await createExperiment(targetName, [], { signal });
                if (createdId) {
                    experimentCache.set(targetName, createdId);
                    return createdId;
                }
                return null;
            } catch (err) {
                warnThrottled("ensureExperiment error", err?.message || err, getSecretsList(check.cfg));
                return null;
            } finally {
                experimentInflight.delete(targetName);
            }
        })();

        experimentInflight.set(targetName, pending);
        return pending;
    };

    const createRun = async ({ experimentId, runName, startTime = Date.now(), tags = [], signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || signal?.aborted) return null;

        const secrets = getSecretsList(check.cfg);
        const resolvedExpId = experimentId || (await ensureExperiment(check.cfg.experimentName, { signal }));
        if (!resolvedExpId || signal?.aborted) return null;

        const cleanName = runName ? sanitizeTrackingText(runName, { maxChars: 250, secrets }) : "";
        const cleanTags = sanitizeTags(tags, secrets);
        const body = {
            experiment_id: String(resolvedExpId),
            start_time: Number.isInteger(startTime) && startTime > 0 ? startTime : Date.now(),
            ...(cleanName ? { run_name: cleanName } : {}),
            ...(cleanTags.length > 0 ? { tags: cleanTags } : {})
        };

        const res = await request("POST", "runs/create", { body, cfg: check.cfg, signal });
        if (!res.ok) {
            warnThrottled("Run creation failed", res.error || `HTTP ${res.status}`, secrets);
            return null;
        }

        const run = res.data?.run || null;
        const runId = run?.info?.run_id || null;
        if (!runId) return null;
        return { runId, experimentId: String(resolvedExpId), run };
    };

    const logParameter = async (runId, key, value) => {
        const check = ensureReadyConfig();
        if (!check.ready || !runId) return false;

        const secrets = getSecretsList(check.cfg);
        const cleanKey = sanitizeKey(key);
        const cleanVal = sanitizeTrackingText(value, { maxChars: MLFLOW_MAX_PARAM_VALUE_CHARS, secrets });
        if (!cleanKey || !cleanVal) return false;

        const res = await request("POST", "runs/log-parameter", {
            body: { run_id: String(runId), key: cleanKey, value: cleanVal },
            cfg: check.cfg
        });
        if (!res.ok) {
            warnThrottled("logParameter failed", res.error || `HTTP ${res.status}`, secrets);
            return false;
        }
        return true;
    };

    const logMetric = async (runId, key, value, { timestamp = Date.now(), step } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || !runId) return false;

        const cleanMetrics = sanitizeMetrics([{ key, value, timestamp, step }], timestamp);
        if (cleanMetrics.length === 0) return false;

        const res = await request("POST", "runs/log-metric", {
            body: { run_id: String(runId), ...cleanMetrics[0] },
            cfg: check.cfg
        });
        if (!res.ok) {
            warnThrottled("logMetric failed", res.error || `HTTP ${res.status}`, getSecretsList(check.cfg));
            return false;
        }
        return true;
    };

    const setTag = async (runId, key, value) => {
        const check = ensureReadyConfig();
        if (!check.ready || !runId) return false;

        const secrets = getSecretsList(check.cfg);
        const cleanKey = sanitizeKey(key);
        const cleanVal = sanitizeTrackingText(value, { maxChars: MLFLOW_MAX_TAG_VALUE_CHARS, secrets });
        if (!cleanKey || !cleanVal) return false;

        const res = await request("POST", "runs/set-tag", {
            body: { run_id: String(runId), key: cleanKey, value: cleanVal },
            cfg: check.cfg
        });
        if (!res.ok) {
            warnThrottled("setTag failed", res.error || `HTTP ${res.status}`, secrets);
            return false;
        }
        return true;
    };

    const logBatch = async (runId, { metrics = [], params = [], tags = [], signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || !runId || signal?.aborted) return false;

        const secrets = getSecretsList(check.cfg);
        const cleanMetrics = sanitizeMetrics(metrics);
        const cleanParams = sanitizeParams(params, secrets);
        const cleanTags = sanitizeTags(tags, secrets);

        if (cleanMetrics.length === 0 && cleanParams.length === 0 && cleanTags.length === 0) {
            return true;
        }

        const batches = chunkBatchPayload({
            runId: String(runId),
            metrics: cleanMetrics,
            params: cleanParams,
            tags: cleanTags
        });

        for (const batchBody of batches) {
            if (signal?.aborted) return false;
            const res = await request("POST", "runs/log-batch", { body: batchBody, cfg: check.cfg, signal });
            if (!res.ok) {
                warnThrottled("logBatch failed", res.error || `HTTP ${res.status}`, secrets);
                return false;
            }
        }
        return true;
    };

    const finishRun = async (runId, { status = "FINISHED", endTime = Date.now(), runName, signal } = {}) => {
        const check = ensureReadyConfig();
        if (!check.ready || !runId || signal?.aborted) return false;

        const secrets = getSecretsList(check.cfg);
        const cleanStatus = normalizeRunStatus(status);
        const cleanName = runName ? sanitizeTrackingText(runName, { maxChars: 250, secrets }) : "";
        const body = {
            run_id: String(runId),
            status: cleanStatus,
            end_time: Number.isInteger(endTime) && endTime > 0 ? endTime : Date.now(),
            ...(cleanName ? { run_name: cleanName } : {})
        };

        const res = await request("POST", "runs/update", { body, cfg: check.cfg, signal });
        if (!res.ok) {
            warnThrottled("finishRun failed", res.error || `HTTP ${res.status}`, secrets);
            return false;
        }
        return true;
    };

    const sanitizeRunItem = (runSpec = {}, cfg) => {
        const secrets = getSecretsList(cfg);
        const now = Date.now();
        const startTime = Number.isInteger(runSpec.startTime) && runSpec.startTime > 0 ? runSpec.startTime : now;
        const endTime = Number.isInteger(runSpec.endTime) && runSpec.endTime >= startTime ? runSpec.endTime : now;

        const sanitizedChildren = Array.isArray(runSpec.children)
            ? runSpec.children
                .filter((c) => c && typeof c === "object")
                .map((child) => sanitizeRunItem(child, cfg))
            : [];

        return {
            experimentName: String(runSpec.experimentName || cfg.experimentName).trim() || DEFAULT_MLFLOW_EXPERIMENT_NAME,
            runName: runSpec.runName ? sanitizeTrackingText(runSpec.runName, { maxChars: 250, secrets }) : "",
            startTime,
            endTime,
            status: normalizeRunStatus(runSpec.status),
            params: sanitizeParams(runSpec.params, secrets),
            metrics: sanitizeMetrics(runSpec.metrics, endTime),
            tags: sanitizeTags(runSpec.tags, secrets),
            children: sanitizedChildren
        };
    };

    const persistSingleRun = async (item, experimentId, parentRunId = null, { signal } = {}) => {
        if (signal?.aborted) {
            return { ok: false, runId: null };
        }

        const createTags = parentRunId
            ? [...item.tags, { key: "mlflow.parentRunId", value: String(parentRunId) }]
            : item.tags;

        const created = await createRun({
            experimentId,
            runName: item.runName,
            startTime: item.startTime,
            tags: createTags,
            signal
        });
        if (!created?.runId || signal?.aborted) {
            return { ok: false, runId: created?.runId || null };
        }

        const batchOk = await logBatch(created.runId, {
            params: item.params,
            metrics: item.metrics,
            signal
        });
        if (signal?.aborted) {
            return { ok: false, runId: created.runId };
        }

        const finishOk = await finishRun(created.runId, {
            status: item.status,
            endTime: item.endTime,
            signal
        });

        return { ok: batchOk && finishOk, runId: created.runId };
    };

    const persistQueuedRun = async (item, { signal } = {}) => {
        if (signal?.aborted) return false;
        const experimentId = await ensureExperiment(item.experimentName, { signal });
        if (!experimentId || signal?.aborted) return false;

        const parentResult = await persistSingleRun(item, experimentId, null, { signal });
        if (!parentResult.ok || !parentResult.runId || signal?.aborted) {
            return false;
        }

        let allChildrenOk = true;
        for (const child of item.children || []) {
            if (signal?.aborted) return false;
            const childRes = await persistSingleRun(child, experimentId, parentResult.runId, { signal });
            if (!childRes.ok) {
                allChildrenOk = false;
            }
        }
        return allChildrenOk;
    };

    const clearFlushTimer = () => {
        if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
    };

    const scheduleFlush = (cfg) => {
        if (isShuttingDown || flushTimer !== null || queue.length === 0) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            void flush();
        }, cfg.flushIntervalMs);
        flushTimer.unref?.();
    };

    /**
     * Enqueues a run payload asynchronously without blocking or making inline network calls.
     * Drops oldest entries if the bounded queue reaches `MLFLOW_MAX_QUEUE_SIZE`.
     */
    const enqueueRun = (runSpec = {}) => {
        if (isShuttingDown) {
            return { queued: false, reason: "shutting_down", queueSize: queue.length };
        }

        const check = ensureReadyConfig();
        if (!check.ready) {
            return { queued: false, reason: check.reason, queueSize: queue.length };
        }

        try {
            const sanitized = sanitizeRunItem(runSpec, check.cfg);
            if (queue.length >= check.cfg.maxQueueSize) {
                queue.shift();
                stats.dropped += 1;
                warnThrottled(
                    "Queue capacity reached",
                    `Dropped oldest queued run (maxQueueSize=${check.cfg.maxQueueSize})`,
                    getSecretsList(check.cfg)
                );
            }
            queue.push(sanitized);
            stats.enqueued += 1;
            scheduleFlush(check.cfg);
            return { queued: true, reason: null, queueSize: queue.length };
        } catch (err) {
            stats.failed += 1;
            warnThrottled("enqueueRun failed", err?.message || err, getSecretsList(check.cfg));
            return { queued: false, reason: "sanitize_error", queueSize: queue.length };
        }
    };

    let activeFlushProgress = { flushed: 0, failed: 0 };

    const flush = async ({ signal = null } = {}) => {
        if (activeFlushPromise) {
            if (signal) {
                if (signal.aborted) {
                    activeFlushController?.abort(signal.reason || new Error("MLflow flush aborted"));
                } else {
                    signal.addEventListener(
                        "abort",
                        () => activeFlushController?.abort(signal.reason || new Error("MLflow flush aborted")),
                        { once: true }
                    );
                }
            }
            return activeFlushPromise;
        }

        const flushController = new AbortController();
        activeFlushController = flushController;
        const progress = { flushed: 0, failed: 0 };
        activeFlushProgress = progress;

        const onSignalAbort = () => {
            flushController.abort(signal?.reason || new Error("MLflow flush aborted"));
        };
        if (signal) {
            if (signal.aborted) {
                onSignalAbort();
            } else {
                signal.addEventListener("abort", onSignalAbort, { once: true });
            }
        }

        activeFlushPromise = (async () => {
            clearFlushTimer();
            const check = ensureReadyConfig();
            if (!check.ready) {
                const discarded = queue.length;
                queue.length = 0;
                return { flushed: 0, failed: 0, remaining: 0, skipped: true, timedOut: false, discarded };
            }

            while (queue.length > 0 && !flushController.signal.aborted) {
                const item = queue.shift();
                try {
                    const ok = await persistQueuedRun(item, { signal: flushController.signal });
                    if (ok) {
                        stats.flushed += 1;
                        progress.flushed += 1;
                    } else {
                        stats.failed += 1;
                        progress.failed += 1;
                    }
                } catch (err) {
                    stats.failed += 1;
                    progress.failed += 1;
                    warnThrottled("Flush run failed", err?.message || err, getSecretsList(check.cfg));
                }
            }

            return {
                flushed: progress.flushed,
                failed: progress.failed,
                remaining: queue.length,
                skipped: false,
                timedOut: flushController.signal.aborted
            };
        })();

        try {
            return await activeFlushPromise;
        } finally {
            if (signal) {
                signal.removeEventListener("abort", onSignalAbort);
            }
            activeFlushController = null;
            activeFlushPromise = null;
        }
    };

    const shutdown = async (shutdownOptions = {}) => {
        if (shutdownCompletedResult) {
            clearFlushTimer();
            return {
                flushed: 0,
                failed: 0,
                remaining: queue.length,
                skipped: shutdownCompletedResult.skipped,
                timedOut: false,
                alreadyShutdown: true
            };
        }

        if (activeShutdownPromise) {
            return activeShutdownPromise;
        }

        isShuttingDown = true;
        clearFlushTimer();

        const cfg = getConfig();
        const effectiveTimeoutMs = parsePositiveInt(
            shutdownOptions?.timeoutMs,
            cfg.shutdownTimeoutMs
        );

        activeShutdownPromise = (async () => {
            const check = ensureReadyConfig();
            if (!check.ready) {
                const discarded = queue.length;
                queue.length = 0;
                const disabledResult = {
                    flushed: 0,
                    failed: 0,
                    remaining: 0,
                    skipped: true,
                    timedOut: false,
                    alreadyShutdown: false,
                    discarded
                };
                shutdownCompletedResult = disabledResult;
                return disabledResult;
            }

            const shutdownController = new AbortController();
            let shutdownTimer = null;
            let resolveRaceTimer = null;

            try {
                const drainPromise = flush({ signal: shutdownController.signal });
                drainPromise.catch(() => {});

                const timeoutPromise = new Promise((resolve) => {
                    shutdownTimer = setTimeout(() => {
                        const timeoutErr = new Error(`MLflow shutdown timed out after ${effectiveTimeoutMs}ms`);
                        shutdownController.abort(timeoutErr);
                        activeFlushController?.abort(timeoutErr);
                        warnThrottled("Shutdown timed out", timeoutErr.message, getSecretsList(check.cfg));

                        // Brief tick lets cooperative fetch/AbortSignal rejection settle accurately;
                        // if fetch ignores AbortSignal, bounded timer guarantees shutdown still exits.
                        resolveRaceTimer = setTimeout(() => {
                            resolve({
                                flushed: activeFlushProgress.flushed,
                                failed: activeFlushProgress.failed,
                                remaining: queue.length,
                                skipped: false,
                                timedOut: true
                            });
                        }, 10);
                    }, effectiveTimeoutMs);
                });

                const result = await Promise.race([drainPromise, timeoutPromise]);
                const finalResult = {
                    flushed: result?.flushed ?? 0,
                    failed: result?.failed ?? 0,
                    remaining: result?.remaining ?? queue.length,
                    skipped: Boolean(result?.skipped),
                    timedOut: Boolean(result?.timedOut),
                    alreadyShutdown: false
                };
                shutdownCompletedResult = finalResult;
                return finalResult;
            } catch (err) {
                warnThrottled("Shutdown error", err?.message || err, getSecretsList(check.cfg));
                const errorResult = {
                    flushed: activeFlushProgress.flushed,
                    failed: activeFlushProgress.failed,
                    remaining: queue.length,
                    skipped: false,
                    timedOut: false,
                    alreadyShutdown: false
                };
                shutdownCompletedResult = errorResult;
                return errorResult;
            } finally {
                clearTimeout(shutdownTimer);
                clearTimeout(resolveRaceTimer);
            }
        })();

        try {
            return await activeShutdownPromise;
        } finally {
            activeShutdownPromise = null;
        }
    };

    const getStatus = () => {
        const cfg = getConfig();
        return {
            enabled: cfg.enabled,
            configured: cfg.hasValidCredentials,
            active: cfg.isActive,
            experimentName: cfg.experimentName,
            httpTimeoutMs: cfg.httpTimeoutMs,
            flushIntervalMs: cfg.flushIntervalMs,
            maxQueueSize: cfg.maxQueueSize,
            shutdownTimeoutMs: cfg.shutdownTimeoutMs,
            shuttingDown: isShuttingDown,
            queueSize: queue.length,
            cachedExperiments: experimentCache.size,
            stats: { ...stats }
        };
    };

    return {
        isEnabled: () => ensureReadyConfig().ready,
        getStatus,
        ensureExperiment,
        findExperimentByName,
        createExperiment,
        createRun,
        logParameter,
        logMetric,
        setTag,
        logBatch,
        finishRun,
        enqueueRun,
        flush,
        shutdown,
        // Expose initial snapshot metadata (never secrets) for diagnostics
        initialConfigSummary: {
            enabled: initialConfig.enabled,
            configured: initialConfig.hasValidCredentials,
            experimentName: initialConfig.experimentName
        }
    };
};

export const mlflowTracker = createMlflowTracker();

export default mlflowTracker;
