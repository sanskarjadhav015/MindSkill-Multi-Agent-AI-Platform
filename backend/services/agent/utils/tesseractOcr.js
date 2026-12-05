import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);

export const DEFAULT_OCR_TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS || 20_000);
export const DEFAULT_OCR_LANG = process.env.OCR_LANG || "eng";

function mimeToExt(mimeType = "") {
    const lower = String(mimeType).toLowerCase();
    if (lower.includes("png")) return "png";
    if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
    if (lower.includes("webp")) return "webp";
    if (lower.includes("tiff") || lower.includes("tif")) return "tiff";
    if (lower.includes("bmp")) return "bmp";
    if (lower.includes("gif")) return "gif";
    return "png";
}

export function createTesseractOcrProvider({
    binary = process.env.TESSERACT_BIN || "tesseract",
    lang = DEFAULT_OCR_LANG,
    timeoutMs = DEFAULT_OCR_TIMEOUT_MS,
} = {}) {
    return {
        name: "tesseract",

        async isAvailable() {
            try {
                const { stdout, stderr } = await execFileAsync(binary, ["--list-langs"], {
                    timeout: 5000,
                    killSignal: "SIGKILL",
                });
                const combined = `${stdout || ""}\n${stderr || ""}`;
                const langs = combined
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean);
                return langs.includes(lang);
            } catch {
                return false;
            }
        },

        async extractText({ buffer, mimeType = "image/png", pageNumber = 1, parser = null } = {}) {
            if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
                return { text: "" };
            }

            let imageBuffer = buffer;
            let ext = mimeToExt(mimeType);

            if (mimeType === "application/pdf") {
                if (!parser || typeof parser.getScreenshot !== "function") {
                    throw new Error("PDF page rendering requires a PDFParse instance with getScreenshot().");
                }
                const shot = await parser.getScreenshot({ partial: [pageNumber], scale: 2 });
                const pageShot = shot?.pages?.[0];
                if (!pageShot?.data || pageShot.data.length === 0) {
                    throw new Error(`Failed to render PDF page ${pageNumber} to image for OCR.`);
                }
                imageBuffer = Buffer.from(pageShot.data);
                ext = "png";
            }

            const tempFile = path.join(os.tmpdir(), `mindskill-ocr-${randomUUID()}.${ext}`);
            try {
                await fs.writeFile(tempFile, imageBuffer);
                const { stdout } = await execFileAsync(
                    binary,
                    [tempFile, "stdout", "-l", lang, "--psm", "3"],
                    {
                        timeout: timeoutMs,
                        killSignal: "SIGKILL",
                        maxBuffer: 10 * 1024 * 1024,
                    }
                );
                return { text: String(stdout || "").trim() };
            } finally {
                await fs.unlink(tempFile).catch(() => {});
            }
        },
    };
}
