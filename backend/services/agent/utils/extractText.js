/**
 * Extracts plain text from an LLM `response.content` payload.
 * Handles plain strings, arrays of content blocks (excluding thinking/reasoning
 * metadata blocks), single block objects, and empty/null/malformed inputs safely.
 */
const extractBlockText = (block) => {
    if (block == null) return "";
    if (typeof block === "string") return block;
    if (typeof block !== "object") return "";

    const blockType = typeof block.type === "string" ? block.type.toLowerCase() : "";
    if (block.thought === true || blockType === "thinking" || blockType === "reasoning") {
        return "";
    }

    if (typeof block.text === "string") return block.text;
    if (block.text && typeof block.text === "object" && typeof block.text.value === "string") {
        return block.text.value;
    }
    if (typeof block.content === "string" && (blockType === "text" || blockType === "output_text" || !blockType)) {
        return block.content;
    }

    return "";
};

export const extractText = (content) => {
    if (content == null) return "";
    if (typeof content === "string") return content.trim();

    if (Array.isArray(content)) {
        return content
            .map((block) => extractBlockText(block))
            .filter(Boolean)
            .join("\n")
            .trim();
    }

    if (typeof content === "object") {
        return extractBlockText(content).trim();
    }

    return "";
};
