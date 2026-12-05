import fs from "fs";
import path from "path";
import multer from "multer";

const uploadDir = path.resolve("./temp");

/**
 * ============================================================================
 * MULTER MULTIPART FILE UPLOAD CONFIGURATION
 * ============================================================================
 * Purpose:
 * - Handles PDF and Image attachments for PDF RAG and Image Analyzer agents.
 * - Stores files temporarily in the `./temp` directory with a unique timestamp prefix.
 * - Enforces a 20MB file size limit and strict PDF/image MIME type filtering.
 * ============================================================================
 */

// Ensure temp directory exists
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_PDF_EXTENSIONS = new Set([".pdf"]);
const ALLOWED_IMAGE_EXTENSIONS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".bmp",
    ".tiff",
    ".tif",
]);

export function sanitizeUploadFilename(originalname = "") {
    const base = path.basename(String(originalname || "upload"));
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
    return cleaned || "upload";
}

export function isAllowedUploadFile(file) {
    if (!file || typeof file.mimetype !== "string") return false;
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    if (file.mimetype === "application/pdf") {
        return ALLOWED_PDF_EXTENSIONS.has(ext);
    }
    if (file.mimetype.startsWith("image/")) {
        return ALLOWED_IMAGE_EXTENSIONS.has(ext);
    }
    return false;
}

const storage = multer.diskStorage({
    destination(req, file, cb) {
        cb(null, uploadDir);
    },
    filename(req, file, cb) {
        const safeName = sanitizeUploadFilename(file.originalname);
        cb(null, `${Date.now()}-${safeName}`);
    }
});

const fileFilter = (req, file, cb) => {
    if (isAllowedUploadFile(file)) {
        cb(null, true);
    } else {
        cb(new Error("only pdf and supported images are allowed."));
    }
};

export default multer({
    storage,
    fileFilter,
    limits: {
        fileSize: 20 * 1024 * 1024 // 20 MB limit
    }
});