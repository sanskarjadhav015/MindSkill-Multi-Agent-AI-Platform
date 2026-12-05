import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { parseEnv } from "util";

/**
 * ============================================================================
 * SHARED ENVIRONMENT LOADER (`loadEnv.js`)
 * ============================================================================
 * Loads service-specific `.env` first and falls back to `backend/.env` so
 * host-based `npm run dev` processes running inside `gateway/` or `services/<name>/`
 * inherit shared root secrets (`GATEWAY_SERVICE_SECRET`, `INTERNAL_SERVICE_SECRET`)
 * without duplicating secrets across per-service `.env` files.
 *
 * Precedence (highest to lowest, via `override: false`):
 *   1. Existing `process.env` variables (Docker Compose `environment:`, CI, tests)
 *   2. Service-local `<serviceDir>/.env`
 *   3. Shared root `backend/.env`
 * ============================================================================
 */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_ROOT_ENV_PATH = path.join(BACKEND_ROOT, ".env");

const KNOWN_SERVICE_DIRS = [
    path.join(BACKEND_ROOT, "gateway"),
    path.join(BACKEND_ROOT, "services/auth"),
    path.join(BACKEND_ROOT, "services/chat"),
    path.join(BACKEND_ROOT, "services/agent"),
    path.join(BACKEND_ROOT, "services/billing")
];

const resolveDotenv = (serviceDir) => {
    const candidates = [
        serviceDir ? path.join(serviceDir, "package.json") : null,
        path.join(process.cwd(), "package.json"),
        ...KNOWN_SERVICE_DIRS.map((dir) => path.join(dir, "package.json"))
    ].filter(Boolean);

    for (const pkgPath of candidates) {
        try {
            if (fs.existsSync(pkgPath)) {
                const req = createRequire(pkgPath);
                const mod = req("dotenv");
                if (mod && typeof mod.config === "function") {
                    return mod;
                }
            }
        } catch {
            // Try next candidate package root
        }
    }
    return null;
};

const inferServiceDir = () => {
    const cwd = path.resolve(process.cwd());
    if (cwd !== BACKEND_ROOT && fs.existsSync(path.join(cwd, ".env"))) {
        return cwd;
    }

    const entryScript = process.argv?.[1];
    if (entryScript) {
        const entryDir = path.dirname(path.resolve(entryScript));
        const normalizedBackend = `${BACKEND_ROOT}${path.sep}`;
        if (entryDir.startsWith(normalizedBackend) && entryDir !== BACKEND_ROOT) {
            return entryDir;
        }
    }

    return cwd;
};

const applyParsedNonOverwriting = (parsed, targetEnv) => {
    for (const [key, value] of Object.entries(parsed)) {
        if (!Object.prototype.hasOwnProperty.call(targetEnv, key)) {
            targetEnv[key] = value;
        }
    }
};

export const loadServiceEnv = ({
    serviceDir = inferServiceDir(),
    rootEnvPath = DEFAULT_ROOT_ENV_PATH,
    targetEnv = process.env
} = {}) => {
    const candidatePaths = [];
    if (serviceDir) {
        candidatePaths.push(path.resolve(serviceDir, ".env"));
    }
    if (rootEnvPath) {
        const resolvedRoot = path.resolve(rootEnvPath);
        if (!candidatePaths.includes(resolvedRoot)) {
            candidatePaths.push(resolvedRoot);
        }
    }

    const existingPaths = candidatePaths.filter((p) => {
        try {
            return fs.existsSync(p);
        } catch {
            return false;
        }
    });

    if (existingPaths.length === 0) {
        return { loadedPaths: [], populatedKeys: [] };
    }

    const keysBefore = new Set(Object.keys(targetEnv));
    const dotenvMod = resolveDotenv(serviceDir);

    if (dotenvMod) {
        dotenvMod.config({
            path: existingPaths,
            override: false,
            quiet: true,
            processEnv: targetEnv
        });
    } else {
        for (const envPath of existingPaths) {
            const raw = fs.readFileSync(envPath, "utf8");
            const parsed = parseEnv(raw);
            applyParsedNonOverwriting(parsed, targetEnv);
        }
    }

    const populatedKeys = Object.keys(targetEnv).filter((k) => !keysBefore.has(k));
    return { loadedPaths: existingPaths, populatedKeys };
};

if (process.env.MINDSKILL_SKIP_AUTO_ENV !== "true") {
    loadServiceEnv();
}
