import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { PDFParse } from "pdf-parse";
import crypto from "crypto";
import { createTesseractOcrProvider } from "./tesseractOcr.js";

export const DEFAULT_MAX_PAGES = Number(process.env.PDFRAG_MAX_PAGES || 150);
export const DEFAULT_MAX_TEXT_CHARS = Number(process.env.PDFRAG_MAX_TEXT_CHARS || 400_000);
export const DEFAULT_CHUNK_SIZE = Number(process.env.PDFRAG_CHUNK_SIZE || 1200);
export const DEFAULT_CHUNK_OVERLAP = Number(process.env.PDFRAG_CHUNK_OVERLAP || 250);
export const MIN_PAGE_TEXT_CHARS = 20;

export const defaultOcrProvider = createTesseractOcrProvider();

function normalizeText(text = "") {
    return String(text)
        .replace(/\r\n/g, "\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export async function extractDocumentPages({
    buffer,
    filename = "document.pdf",
    mimeType = "application/pdf",
    documentId = crypto.randomUUID(),
    maxPages = DEFAULT_MAX_PAGES,
    ocrProvider = defaultOcrProvider,
    pdfParserFactory = (data) => new PDFParse({ data }),
} = {}) {
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
        return {
            status: "empty_file",
            documentId,
            filename,
            totalPages: 0,
            ocrStatus: "not_needed",
            pages: [],
            error: "Uploaded file buffer is empty.",
        };
    }

    const processingTimestamp = new Date().toISOString();
    let cachedOcrAvailable = null;
    const checkOcrAvailable = async () => {
        if (cachedOcrAvailable !== null) return cachedOcrAvailable;
        cachedOcrAvailable = Boolean(ocrProvider && (await ocrProvider.isAvailable()));
        return cachedOcrAvailable;
    };

    if (mimeType && mimeType.startsWith("image/")) {
        const ocrAvailable = await checkOcrAvailable();
        if (!ocrAvailable) {
            return {
                status: "ocr_unavailable",
                documentId,
                filename,
                totalPages: 1,
                ocrStatus: "unavailable",
                pages: [],
                error: "Image-based document requires OCR, which is currently unavailable.",
            };
        }

        try {
            const ocrResult = await ocrProvider.extractText({
                buffer,
                mimeType,
                pageNumber: 1,
                filename,
            });
            const text = normalizeText(ocrResult?.text || "");
            if (!text) {
                return {
                    status: "no_text",
                    documentId,
                    filename,
                    totalPages: 1,
                    ocrStatus: "failed",
                    pages: [],
                    error: "OCR did not extract any readable text from the image.",
                };
            }
            return {
                status: "ok",
                documentId,
                filename,
                totalPages: 1,
                ocrStatus: "applied",
                pages: [
                    {
                        pageNumber: 1,
                        text,
                        extractionMethod: "ocr",
                        ocrStatus: "applied",
                        documentId,
                        filename,
                        processingTimestamp,
                    },
                ],
            };
        } catch (err) {
            return {
                status: "ocr_failed",
                documentId,
                filename,
                totalPages: 1,
                ocrStatus: "failed",
                pages: [],
                error: err?.message || "OCR extraction failed.",
            };
        }
    }

    let parser;
    try {
        parser = pdfParserFactory(buffer);
        const parsed = await parser.getText();
        const rawPages = Array.isArray(parsed?.pages) && parsed.pages.length > 0
            ? parsed.pages
            : parsed?.text
                ? [{ num: 1, text: parsed.text }]
                : [];

        const totalPages = Number(parsed?.total || rawPages.length || 0);

        if (totalPages > maxPages) {
            return {
                status: "page_limit_exceeded",
                documentId,
                filename,
                totalPages,
                ocrStatus: "not_needed",
                pages: [],
                error: `PDF exceeds maximum allowed page limit (${totalPages} > ${maxPages}).`,
            };
        }

        if (rawPages.length === 0) {
            return {
                status: "no_text",
                documentId,
                filename,
                totalPages,
                ocrStatus: "not_needed",
                pages: [],
                error: "PDF contains no extractable pages.",
            };
        }

        const pages = [];
        let ocrNeededCount = 0;
        let ocrAppliedCount = 0;
        let ocrFailedCount = 0;

        for (let i = 0; i < rawPages.length; i += 1) {
            const rawPage = rawPages[i];
            const pageNumber = Number(rawPage?.num || i + 1);
            const nativeText = normalizeText(rawPage?.text || "");

            if (nativeText.length >= MIN_PAGE_TEXT_CHARS) {
                pages.push({
                    pageNumber,
                    text: nativeText,
                    extractionMethod: "pdf_text",
                    ocrStatus: "not_needed",
                    documentId,
                    filename,
                    processingTimestamp,
                });
                continue;
            }

            ocrNeededCount += 1;
            const ocrAvailable = await checkOcrAvailable();
            if (ocrAvailable) {
                try {
                    const ocrResult = await ocrProvider.extractText({
                        buffer,
                        mimeType: "application/pdf",
                        pageNumber,
                        filename,
                        parser,
                    });
                    const ocrText = normalizeText(ocrResult?.text || "");
                    if (ocrText.length > 0) {
                        ocrAppliedCount += 1;
                        pages.push({
                            pageNumber,
                            text: ocrText,
                            extractionMethod: "ocr",
                            ocrStatus: "applied",
                            documentId,
                            filename,
                            processingTimestamp,
                        });
                        continue;
                    }
                    ocrFailedCount += 1;
                } catch {
                    ocrFailedCount += 1;
                }
            }

            if (nativeText.length > 0) {
                pages.push({
                    pageNumber,
                    text: nativeText,
                    extractionMethod: "pdf_text",
                    ocrStatus: ocrAvailable ? "failed" : "unavailable",
                    documentId,
                    filename,
                    processingTimestamp,
                });
            }
        }

        let ocrStatus = "not_needed";
        const ocrAvailable = cachedOcrAvailable === true;
        if (ocrNeededCount > 0) {
            if (!ocrAvailable) {
                ocrStatus = "unavailable";
            } else if (ocrAppliedCount > 0 && ocrFailedCount === 0) {
                ocrStatus = "applied";
            } else if (ocrAppliedCount > 0) {
                ocrStatus = "partial";
            } else {
                ocrStatus = "failed";
            }
        }

        if (pages.length === 0) {
            return {
                status: ocrNeededCount > 0 && !ocrAvailable ? "ocr_unavailable" : "no_text",
                documentId,
                filename,
                totalPages,
                ocrStatus,
                pages: [],
                error:
                    ocrNeededCount > 0 && !ocrAvailable
                        ? "Scanned or textless PDF requires OCR, which is currently unavailable."
                        : "No readable text could be extracted from the PDF.",
            };
        }

        return {
            status: "ok",
            documentId,
            filename,
            totalPages,
            ocrStatus,
            pages,
        };
    } catch (err) {
        return {
            status: "parse_error",
            documentId,
            filename,
            totalPages: 0,
            ocrStatus: "not_needed",
            pages: [],
            error: err?.message || "Failed to parse PDF document.",
        };
    } finally {
        if (parser && typeof parser.destroy === "function") {
            try {
                await parser.destroy();
            } catch {
                // Ignore parser cleanup errors
            }
        }
    }
}

export async function buildRagDocuments({
    pages = [],
    chunkSize = DEFAULT_CHUNK_SIZE,
    chunkOverlap = DEFAULT_CHUNK_OVERLAP,
    maxTextChars = DEFAULT_MAX_TEXT_CHARS,
} = {}) {
    if (!Array.isArray(pages) || pages.length === 0) {
        return { documents: [], totalChars: 0, chunkCount: 0, dedupedCount: 0 };
    }

    const splitter = new RecursiveCharacterTextSplitter({
        chunkSize,
        chunkOverlap,
        separators: ["\n\n", "\n", ". ", " ", ""],
    });

    const seenChunks = new Set();
    const documents = [];
    let totalChars = 0;
    let dedupedCount = 0;

    for (const page of pages) {
        const text = normalizeText(page?.text || "");
        if (!text) continue;

        const remaining = maxTextChars - totalChars;
        if (remaining <= 0) break;

        const boundedText = text.length > remaining ? text.slice(0, remaining) : text;
        totalChars += boundedText.length;

        const pageDocs = await splitter.createDocuments(
            [boundedText],
            [
                {
                    filename: page.filename,
                    pageNumber: page.pageNumber,
                    documentId: page.documentId,
                    extractionMethod: page.extractionMethod,
                    ocrStatus: page.ocrStatus,
                    processingTimestamp: page.processingTimestamp,
                },
            ]
        );

        for (const doc of pageDocs) {
            const key = normalizeText(doc.pageContent);
            if (!key) continue;
            if (seenChunks.has(key)) {
                dedupedCount += 1;
                continue;
            }
            seenChunks.add(key);
            documents.push(doc);
        }
    }

    return {
        documents,
        totalChars,
        chunkCount: documents.length,
        dedupedCount,
    };
}
