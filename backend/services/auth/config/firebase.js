import { cert, initializeApp, getApps } from "firebase-admin/app";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * ============================================================================
 * FIREBASE ADMIN SDK INITIALIZATION
 * ============================================================================
 * Target Project: mindskill-ai-platform-0455
 * Purpose:
 * - Verifies Google OAuth ID tokens on the server for mindskill-ai-platform-0455.
 * - Supports service account credentials when present for the target project.
 * - Gracefully falls back to public certificate verification for the target project
 *   so ID tokens can be verified securely without crashing on audience mismatch.
 * ============================================================================
 */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TARGET_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "mindskill-ai-platform-0455";

function initFirebaseAdmin() {
    if (getApps().length > 0) {
        return getApps()[0];
    }

    let serviceAccount = null;

    // 1. Check if service account provided via environment variable (JSON string or file path)
    if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
        try {
            const rawEnv = process.env.FIREBASE_SERVICE_ACCOUNT_KEY.trim();
            if (rawEnv.startsWith("{")) {
                serviceAccount = JSON.parse(rawEnv);
            } else if (fs.existsSync(rawEnv)) {
                serviceAccount = JSON.parse(fs.readFileSync(rawEnv, "utf8"));
            }
        } catch (err) {
            console.warn("[Firebase Admin] Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY from env:", err.message);
        }
    }

    // 2. Check local serviceAccountKey.json
    if (!serviceAccount) {
        const localKeyPath = path.resolve(__dirname, "../serviceAccountKey.json");
        if (fs.existsSync(localKeyPath)) {
            try {
                serviceAccount = JSON.parse(fs.readFileSync(localKeyPath, "utf8"));
            } catch (err) {
                console.warn("[Firebase Admin] Failed to read local serviceAccountKey.json:", err.message);
            }
        }
    }

    // 3. Initialize with service account credentials if it matches TARGET_PROJECT_ID
    if (serviceAccount && serviceAccount.project_id === TARGET_PROJECT_ID) {
        console.log(`[Firebase Admin] Initialized with service account for: ${TARGET_PROJECT_ID}`);
        return initializeApp({
            credential: cert(serviceAccount),
            projectId: TARGET_PROJECT_ID
        });
    }

    if (serviceAccount && serviceAccount.project_id && serviceAccount.project_id !== TARGET_PROJECT_ID) {
        console.warn(
            `[Firebase Admin Warning] serviceAccountKey.json project_id (${serviceAccount.project_id}) does not match target (${TARGET_PROJECT_ID}). Initializing with target projectId (${TARGET_PROJECT_ID}) for ID token verification.`
        );
    } else {
        console.log(`[Firebase Admin] Initializing with project ID: ${TARGET_PROJECT_ID}`);
    }

    // 4. Initialize with projectId for public key token verification
    return initializeApp({
        projectId: TARGET_PROJECT_ID
    });
}

export const app = initFirebaseAdmin();
