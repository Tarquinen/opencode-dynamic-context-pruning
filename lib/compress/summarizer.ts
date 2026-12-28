import type { SummarizerFn, ToolContext } from "./types"

export const DEFAULT_SUMMARIZER_TIMEOUT_MS = 180000
export const MIN_SUMMARIZER_TIMEOUT_MS = 1000

// Splits a "providerID/modelID" summarizer model string on the first slash.
// Returns undefined for anything malformed (treated as "feature off").
// Lives here (re-exported from lib/config) so shared compress code can use
// it without a runtime import of the config module.
export function parseSummarizerModel(
    value: unknown,
): { providerID: string; modelID: string } | undefined {
    if (typeof value !== "string") {
        return undefined
    }
    const slash = value.indexOf("/")
    if (slash === -1) {
        return undefined
    }
    const providerID = value.slice(0, slash).trim()
    const modelID = value.slice(slash + 1).trim()
    if (!providerID || !modelID) {
        return undefined
    }
    return { providerID, modelID }
}

// Resolves the effective per-call timeout, tolerating configs built by hand
// (tests, older literals) that may leave summarizerTimeoutMs undefined.
export function summarizerTimeout(config: ToolContext["config"]): number {
    const configured = config.compress.summarizerTimeoutMs
    return Math.max(
        MIN_SUMMARIZER_TIMEOUT_MS,
        typeof configured === "number" && configured > 0
            ? configured
            : DEFAULT_SUMMARIZER_TIMEOUT_MS,
    )
}

// Single predicate consulted by both tool construction and execution so the
// schema and the behavior can never disagree.
export function externalSummariesEnabled(ctx: ToolContext): boolean {
    return !!ctx.summarize && !!parseSummarizerModel(ctx.config.compress.summarizerModel)
}

type GenerateTextFn = (
    input: { model: { providerID: string; id: string }; prompt: string },
    options?: { signal?: AbortSignal },
) => Promise<unknown>

// The pinned @opencode/plugin types predate ctx.experimental.generate, so
// the host context is probed structurally (same style as permission.assert).
interface GenerateHost {
    experimental?: { generate?: { text?: unknown } }
    generate?: { text?: unknown }
}

function probeGenerateText(host: GenerateHost | undefined): GenerateTextFn | undefined {
    const experimental = host?.experimental?.generate?.text
    if (typeof experimental === "function") {
        return experimental.bind(host?.experimental?.generate) as GenerateTextFn
    }
    const deprecated = host?.generate?.text
    if (typeof deprecated === "function") {
        return deprecated.bind(host?.generate) as GenerateTextFn
    }
    return undefined
}

// Observed on OpenCode 2.6.7 the result is exactly { text: string }; the
// string and { data } shapes are accepted defensively for other versions.
function normalizeGenerateResult(result: unknown, model: string): string {
    let text: unknown = result
    if (text && typeof text === "object" && "data" in text) {
        text = (text as { data: unknown }).data
    }
    if (text && typeof text === "object" && "text" in text) {
        text = (text as { text: unknown }).text
    }
    if (typeof text !== "string") {
        throw new Error(`Summarizer model ${model} returned an unusable result (no text)`)
    }
    const trimmed = text.trim()
    if (!trimmed) {
        throw new Error(`Summarizer model ${model} returned empty text`)
    }
    return trimmed
}

// Builds the SummarizerFn host capability from a V2 plugin context, or
// undefined when the host has no stateless generate API. The deprecated
// ctx.generate.text is the probed fallback; no other call path exists.
export function createSummarizerFn(host: unknown): SummarizerFn | undefined {
    const generateText = probeGenerateText(host as GenerateHost | undefined)
    if (!generateText) {
        return undefined
    }
    return async ({ providerID, modelID, prompt, timeoutMs }) => {
        const model = `${providerID}/${modelID}`
        const timeout = Math.max(
            MIN_SUMMARIZER_TIMEOUT_MS,
            timeoutMs > 0 ? timeoutMs : DEFAULT_SUMMARIZER_TIMEOUT_MS,
        )
        const signal = AbortSignal.timeout(timeout)
        let result: unknown
        try {
            result = await generateText({ model: { providerID, id: modelID }, prompt }, { signal })
        } catch (error) {
            if (signal.aborted) {
                throw new Error(`Summarizer model ${model} timed out after ${timeout}ms`)
            }
            throw error
        }
        return normalizeGenerateResult(result, model)
    }
}
