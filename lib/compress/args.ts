export const CONTENT_SHAPE_ERROR =
    "content must be a non-empty array. Expected shape: content: [{ ... }]. Use injected message/block IDs visible in context (e.g. m0001/b1 or @1@/@b1@)."

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function coerceContentArg(content: unknown, entryKeys: string[]): unknown {
    if (Array.isArray(content)) return content

    if (isObject(content)) {
        // single entry object
        if (entryKeys.some((k) => k in content)) return [content]
        return content
    }

    if (typeof content === "string") {
        const trimmed = content.trim()
        if (trimmed.length === 0) {
            throw new Error(CONTENT_SHAPE_ERROR)
        }
        try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) return parsed
            if (isObject(parsed) && entryKeys.some((k) => k in parsed)) return [parsed]
            // parsed to something else (number, string, etc) - treat as plain string guidance
        } catch {
            // not JSON - plain string
        }
        // plain string or JSON that doesn't look like entry/array
        // but "[]" parsed as array is handled above; parsed empty array returns [] and caller will give non-empty error
        if (trimmed === "[]") return []
        throw new Error(CONTENT_SHAPE_ERROR)
    }

    return content
}
