import type { SummarizerFn, ToolContext, SearchContext, SelectionResolution } from "./types"
import type { SessionState, WithParts } from "../state"
import { countTokens, extractToolContent } from "../token-utils"
import { isIgnoredUserMessage } from "../messages/query"
import { stripHallucinationsFromString } from "../messages/utils"
import { buildSummarizerPrompt } from "../prompts/summarizer"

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

// Mirrors PRUNED_TOOL_OUTPUT_REPLACEMENT in lib/messages/prune.ts (not
// exported there): pruned tool outputs shrink to the same placeholder the
// session model would have seen.
const PRUNED_TOOL_OUTPUT_PLACEHOLDER =
    "[Output removed to save context - information superseded or no longer needed]"

export const COMPRESSED_SPAN_MARKER =
    "[previously compressed section omitted - preserved separately]"

function isActivelyCompressed(state: SessionState, message: WithParts): boolean {
    const entry = state.prune.messages.byMessageId.get(message.info.id)
    return !!entry && entry.activeBlockIds.length > 0
}

function serializeToolPart(state: SessionState, part: any): string[] {
    const lines = [`Tool: ${part.tool ?? "unknown"}`]
    if (part.callID && state.prune.tools.has(part.callID)) {
        lines.push(PRUNED_TOOL_OUTPUT_PLACEHOLDER)
        return lines
    }
    const contents = extractToolContent(part)
    if (part.state?.input !== undefined && contents.length > 0) {
        lines.push(`Input: ${contents[0]}`)
        for (const content of contents.slice(1)) {
            lines.push(`${part.state?.status === "error" ? "Error" : "Output"}: ${content}`)
        }
    } else {
        for (const content of contents) {
            lines.push(content)
        }
    }
    return lines
}

function serializeMessage(state: SessionState, message: WithParts): string | undefined {
    const lines: string[] = []
    const parts = Array.isArray(message.parts) ? message.parts : []
    for (const part of parts as any[]) {
        if (part?.type === "text") {
            if (part.ignored || typeof part.text !== "string" || !part.text.trim()) {
                continue
            }
            lines.push(stripHallucinationsFromString(part.text, state.idFormat))
        } else if (part?.type === "tool") {
            lines.push(...serializeToolPart(state, part))
        }
        // Reasoning, step-start/finish, and every other part kind are skipped:
        // large or pure bookkeeping, with no summary value.
    }
    if (lines.length === 0) {
        return undefined
    }
    const role = message.info.role === "user" ? "User" : "Assistant"
    return `${role}:\n${lines.join("\n")}`
}

// Renders the not-yet-compressed messages of a selection as a plain
// transcript for the external model. Previously compressed spans become a
// single marker line per contiguous span (their stored summaries are
// appended verbatim later by deterministic code, never re-summarized).
// Returns "" when the selection contains no summarizable content.
export function serializeSelection(
    searchContext: SearchContext,
    selection: SelectionResolution,
    state: SessionState,
): string {
    const sections: string[] = []
    let hasContent = false
    let inCompressedSpan = false
    for (const messageId of selection.messageIds) {
        const message = searchContext.rawMessagesById.get(messageId)
        if (!message || isIgnoredUserMessage(message)) {
            continue
        }
        if (isActivelyCompressed(state, message)) {
            if (!inCompressedSpan) {
                sections.push(COMPRESSED_SPAN_MARKER)
            }
            inCompressedSpan = true
            continue
        }
        inCompressedSpan = false
        const rendered = serializeMessage(state, message)
        if (rendered) {
            hasContent = true
            sections.push(rendered)
        }
    }
    if (!hasContent) {
        return ""
    }
    return sections.join("\n\n")
}

export class SummarizerTooLargeError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "SummarizerTooLargeError"
    }
}

// Output headroom reserved when checking a prompt against the summarizer
// model's context limit.
const SUMMARIZER_OUTPUT_RESERVE_TOKENS = 8192

// Placeholder-shaped tokens an external model must never smuggle back into
// the deterministic placeholder machinery (mirrors the forms parsed by
// parseBlockPlaceholders in range-utils).
const PLACEHOLDER_TOKEN_REGEX = /\(b\d+\)|\{block_\d+\}|@b[1-9]\d*@/gi

// Produces the base summary text for one selected entry with the configured
// external model. Range mode returns "" when the selection holds no new
// content (nested blocks are then assembled deterministically); every other
// failure rejects so callers can apply the atomic fallback rules.
export async function generateExternalSummary(
    ctx: ToolContext,
    selection: SelectionResolution,
    searchContext: SearchContext,
    options: { topic: string; mode: "range" | "message" },
): Promise<string> {
    const parsed = parseSummarizerModel(ctx.config.compress.summarizerModel)
    if (!parsed || !ctx.summarize) {
        throw new Error(
            "External summarization is not available (no summarizer model or host capability)",
        )
    }
    const model = `${parsed.providerID}/${parsed.modelID}`
    const transcript = serializeSelection(searchContext, selection, ctx.state)
    if (!transcript) {
        if (options.mode === "range") {
            return ""
        }
        throw new Error(`Summarizer model ${model}: no summarizable content in selected message`)
    }

    const prompt = buildSummarizerPrompt({ mode: options.mode, topic: options.topic, transcript })
    const logFields = {
        summarizerModel: model,
        mode: options.mode,
        messages: selection.messageIds.length,
        inputTokens: countTokens(prompt),
    }
    const limit = ctx.summarizerContextLimit
    if (typeof limit === "number" && limit > 0) {
        const budget = limit - SUMMARIZER_OUTPUT_RESERVE_TOKENS
        if (logFields.inputTokens > budget) {
            ctx.logger.warn("External summarizer selection exceeds the input budget", {
                ...logFields,
                budget,
            })
            throw new SummarizerTooLargeError(
                `Selection too large for summarizer model ${model} (~${logFields.inputTokens} prompt tokens, budget ${budget}). Split it into smaller ${options.mode === "range" ? "ranges" : "messages"} and try again.`,
            )
        }
    }

    let generated: string
    const started = Date.now()
    try {
        generated = await ctx.summarize({
            providerID: parsed.providerID,
            modelID: parsed.modelID,
            prompt,
            timeoutMs: summarizerTimeout(ctx.config),
        })
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        ctx.logger.error("External summarizer generation failed", {
            ...logFields,
            durationMs: Date.now() - started,
            error: detail,
        })
        throw new Error(
            `External summarizer ${model} failed: ${detail}. Compression was not applied. Do not retry compress until the user has had a chance to act, unless you can provide the summary yourself.`,
        )
    }

    const cleaned = stripHallucinationsFromString(generated, ctx.state.idFormat)
        .replace(PLACEHOLDER_TOKEN_REGEX, "")
        .trim()
    if (!cleaned) {
        ctx.logger.warn("External summarizer returned empty text", {
            ...logFields,
            durationMs: Date.now() - started,
        })
        throw new Error(
            `External summarizer ${model} failed: returned empty text. Compression was not applied. Do not retry compress until the user has had a chance to act, unless you can provide the summary yourself.`,
        )
    }
    ctx.logger.info("External summarizer generated a summary", {
        ...logFields,
        outputTokens: countTokens(cleaned),
        durationMs: Date.now() - started,
    })
    return cleaned
}

// The single substitution point used by both tool prepare loops. When
// external summaries are enabled the external text wins; a summary the
// session model supplied anyway is only the failure fallback. When disabled
// this returns the supplied summary untouched. `external` records whether
// the returned text was authored by the external model.
export async function resolveBaseSummary(
    ctx: ToolContext,
    selection: SelectionResolution,
    searchContext: SearchContext,
    options: { topic: string; mode: "range" | "message"; suppliedSummary?: string },
): Promise<{ summary: string; external: boolean }> {
    if (!externalSummariesEnabled(ctx)) {
        return { summary: options.suppliedSummary ?? "", external: false }
    }
    try {
        const summary = await generateExternalSummary(ctx, selection, searchContext, options)
        return { summary, external: summary.length > 0 }
    } catch (error) {
        const fallback = options.suppliedSummary?.trim() ? options.suppliedSummary : undefined
        if (!fallback) {
            throw error
        }
        ctx.logger.warn(
            "External summarizer failed; falling back to the session-model summary for one entry",
            {
                summarizerModel: ctx.config.compress.summarizerModel,
                mode: options.mode,
                error: error instanceof Error ? error.message : String(error),
            },
        )
        return { summary: fallback, external: false }
    }
}
