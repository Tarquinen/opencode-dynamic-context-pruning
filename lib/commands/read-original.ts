// ============================================
// Hermes
// powered me
// ============================================
/**
 * DCP Read command handler.
 * Peeks at a compressed block's original messages without decompressing:
 * the raw originals (which the host log always retains) are rendered within
 * a token budget (newest messages that fit) and reported to the user.
 * The block stays active and compressed — this is a pure read with zero
 * state changes.
 *
 * Usage:
 *   /dcp read <n> [maxTokens]
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { parseBlockRef } from "../message-ids"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import { getCurrentParams, countAllMessageTokens } from "../token-utils"
import { syncCompressionBlocks } from "../messages"
import {
    getActiveCompressionTargets,
    resolveCompressionTarget,
    type CompressionTarget,
} from "./compression-targets"

export interface ReadCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
}

const DEFAULT_PEEK_TOKENS = 4000
const MAX_PEEK_TOKENS = 20000
const TOOL_INPUT_SNIPPET = 200
const TOOL_OUTPUT_SNIPPET = 400

function parseMaxTokensArg(arg?: string): number | null {
    if (arg === undefined) {
        return DEFAULT_PEEK_TOKENS
    }
    if (!/^[1-9]\d*$/.test(arg.trim())) {
        return null
    }
    return Math.min(MAX_PEEK_TOKENS, Number.parseInt(arg.trim(), 10))
}

function snippet(value: unknown, limit: number): string {
    const text = typeof value === "string" ? value : JSON.stringify(value)
    if (text === undefined) {
        return ""
    }
    return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function renderPart(part: WithParts["parts"][number]): string | null {
    if (part.type === "text") {
        if (part.ignored || part.synthetic) {
            return null
        }
        const text = part.text
        return typeof text === "string" && text.trim().length > 0 ? text : null
    }

    if (part.type === "tool") {
        const input = snippet(part.state?.input, TOOL_INPUT_SNIPPET)
        const base = `↳ ${part.tool}(${input})`
        if (part.state?.status === "completed") {
            return `${base} → ${snippet(part.state.output, TOOL_OUTPUT_SNIPPET)}`
        }
        if (part.state?.status === "error") {
            return `${base} ✗ ${snippet(part.state.error, TOOL_OUTPUT_SNIPPET)}`
        }
        return `${base} [${part.state?.status ?? "pending"}]`
    }

    // reasoning/file/other parts carry provider metadata, not peek value.
    return null
}

function renderMessage(msg: WithParts): string {
    const lines: string[] = []
    for (const part of msg.parts) {
        const rendered = renderPart(part)
        if (rendered !== null) {
            lines.push(rendered)
        }
    }
    if (lines.length === 0) {
        return "(empty message)"
    }
    return lines.join("\n")
}

export interface PeekResult {
    text: string
    included: number
    total: number
    tokens: number
}

/**
 * Render the originals behind a block within a token budget.
 * Walks newest-first, keeping the most recent messages that fit
 * `maxTokens` (estimated via the shared tokenizer). Always includes at
 * least one message — if even the newest one exceeds the budget, its
 * rendering is truncated to fit.
 *
 * Returns null when none of the requested message ids are present in
 * `messages` (e.g. removed by a host compaction).
 */
export function peekBlockOriginals(
    messages: WithParts[],
    messageIds: string[],
    maxTokens: number,
): PeekResult | null {
    const ids = new Set(messageIds.filter((id) => typeof id === "string" && id.length > 0))
    if (ids.size === 0) {
        return null
    }

    const ordered = messages.filter((msg) => ids.has(msg.info.id))
    if (ordered.length === 0) {
        return null
    }

    const costs = ordered.map((msg) => countAllMessageTokens(msg))
    let budget = maxTokens
    let start = ordered.length // exclusive lower bound of the included window
    for (let i = ordered.length - 1; i >= 0; i--) {
        const cost = costs[i]
        // The newest message is always included, even if it alone exceeds
        // the budget (it is the only choice). Older messages join while they fit.
        if (i === ordered.length - 1 || budget - cost >= 0) {
            start = i
            budget -= cost
            continue
        }
        break
    }

    const included = ordered.slice(start)
    const tokens = costs.slice(start).reduce((total, cost) => total + cost, 0)

    const lines: string[] = []
    for (const msg of included) {
        lines.push(`── ${msg.info.role} ──`)
        lines.push(renderMessage(msg))
        lines.push("")
    }

    return {
        text: lines.join("\n").trimEnd(),
        included: included.length,
        total: ordered.length,
        tokens,
    }
}

export function parseBlockRefLoose(ref: string): number | null {
    const normalized = ref.trim().toLowerCase()
    let blockRef: number | null = parseBlockRef(normalized) ?? parseBlockRef(normalized, "compact")
    if (blockRef === null && /^[1-9]\d*$/.test(normalized)) {
        const parsed = Number.parseInt(normalized, 10)
        blockRef = Number.isInteger(parsed) && parsed > 0 ? parsed : null
    }
    return blockRef
}

export async function handleReadCommand(ctx: ReadCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages, args } = ctx

    const params = getCurrentParams(state, messages, logger)

    if (args.length > 2) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Invalid arguments. Usage: /dcp read <n> [maxTokens]",
            params,
            logger,
        )
        return
    }

    const ref = args[0]
    const blockRef = ref !== undefined ? parseBlockRefLoose(ref) : null

    syncCompressionBlocks(state, logger, messages)

    if (ref === undefined || blockRef === null) {
        await sendIgnoredMessage(
            client,
            sessionId,
            formatAvailableBlocksMessage(getActiveCompressionTargets(state.prune.messages)),
            params,
            logger,
        )
        return
    }

    const maxTokens = parseMaxTokensArg(args[1])
    if (maxTokens === null) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `Invalid maxTokens: "${args[1]}". Usage: /dcp read <n> [maxTokens]`,
            params,
            logger,
        )
        return
    }

    const target = resolveCompressionTarget(state.prune.messages, blockRef)
    if (!target) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `Compression ${blockRef} does not exist.`,
            params,
            logger,
        )
        return
    }

    const activeBlocks = target.blocks.filter((block) => block.active)
    if (activeBlocks.length === 0) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `Compression ${target.displayId} is not active — its originals are back in context.`,
            params,
            logger,
        )
        return
    }

    const messageIds = activeBlocks.flatMap((block) => block.effectiveMessageIds)
    const peek = peekBlockOriginals(messages, messageIds, maxTokens)
    if (!peek) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `No original messages for Compression ${target.displayId} remain in this session (removed by host compaction?).`,
            params,
            logger,
        )
        return
    }

    const header = [
        `[DCP] Peeked Compression #${target.displayId} ("${target.topic || "untitled"}")`,
        `${peek.included} of ${peek.total} original messages (~${formatTokenCount(peek.tokens)} tokens, budget ${formatTokenCount(maxTokens)}).`,
        "The block remains compressed.",
        "",
    ]

    await sendIgnoredMessage(client, sessionId, header.join("\n") + peek.text, params, logger)

    logger.info("Read command executed", {
        targetBlockId: target.displayId,
        included: peek.included,
        total: peek.total,
        peekTokens: peek.tokens,
        maxTokens,
    })
}

function formatAvailableBlocksMessage(targets: CompressionTarget[]): string {
    const lines: string[] = []
    lines.push("Usage: /dcp read <n> [maxTokens]")
    lines.push("")
    if (targets.length === 0) {
        lines.push("No active compressions to peek at.")
        return lines.join("\n")
    }
    lines.push("Active compressions:")
    for (const target of targets) {
        lines.push(`  ${target.displayId} - ${target.topic || "(no topic)"}`)
    }
    return lines.join("\n")
}
