// ============================================
// Hermes
// powered me
// ============================================
/**
 * Cost & efficiency metrics for DCP.
 *
 * - `computeSessionUsage` / `applySessionUsage`: accumulate provider-reported
 *   cost and token-category totals across the session's assistant messages.
 *   Recomputation is idempotent (the message list is the source of truth),
 *   so there is no double-counting on re-transforms or after restarts.
 *
 * - `detectReQueries`: finds tool calls made AFTER an active compression
 *   block that re-run an identical tool call behind that block. This is the
 *   "did compression actually help" signal: a high re-query count means the
 *   model re-read content the summary dropped.
 */

import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import type { Logger } from "./logger"
import type { SessionState, WithParts } from "./state"
import { createToolSignature } from "./strategies/deduplication"
import { isMessageWithInfo } from "./messages/shape"

export interface SessionUsageTotals {
    costUsd: number
    inputTokens: number
    outputTokens: number
    reasoningTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    requestCount: number
}

const USAGE_DEFAULTS: SessionUsageTotals = {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requestCount: 0,
}

export function emptySessionUsage(): SessionUsageTotals {
    return { ...USAGE_DEFAULTS }
}

/**
 * Sum provider-reported cost and token categories over every assistant
 * message (including compaction-summary messages, whose cost is real too).
 * User messages carry no usage data and are skipped.
 */
export function computeSessionUsage(messages: WithParts[]): SessionUsageTotals {
    const totals = emptySessionUsage()

    for (const msg of messages) {
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (msg.info.role !== "assistant") {
            continue
        }

        const info = msg.info as AssistantMessage
        const tokens = info.tokens
        if (tokens && typeof tokens === "object") {
            totals.inputTokens += tokens.input || 0
            totals.outputTokens += tokens.output || 0
            totals.reasoningTokens += tokens.reasoning || 0
            totals.cacheReadTokens += tokens.cache?.read || 0
            totals.cacheWriteTokens += tokens.cache?.write || 0
        }
        if (typeof info.cost === "number" && Number.isFinite(info.cost)) {
            totals.costUsd += info.cost
        }
        totals.requestCount++
    }

    return totals
}

/**
 * Replace the usage fields on `state.stats` with freshly computed totals.
 * Safe to call on every transform: recomputation is idempotent.
 */
export function applySessionUsage(state: SessionState, messages: WithParts[]): void {
    const totals = computeSessionUsage(messages)
    state.stats.costUsd = totals.costUsd
    state.stats.inputTokens = totals.inputTokens
    state.stats.outputTokens = totals.outputTokens
    state.stats.reasoningTokens = totals.reasoningTokens
    state.stats.cacheReadTokens = totals.cacheReadTokens
    state.stats.cacheWriteTokens = totals.cacheWriteTokens
    state.stats.requestCount = totals.requestCount
}

/**
 * Detect tool calls that re-ran an identical call behind an active block.
 *
 * For each active block, build the signature set of its tools (via the same
 * tool+parameters signature the deduplication strategy uses), then scan the
 * chronologically ordered tool list after the block's last tool for matching
 * signatures. Matches are recorded on `block.reQueryToolIds` (persisted,
 * additive).
 *
 * Returns the number of NEW re-queries recorded this pass, so callers can
 * log and persist only when something changed.
 */
export function detectReQueries(state: SessionState, logger: Logger): number {
    const activeBlocks = Array.from(state.prune.messages.activeBlockIds)
        .map((blockId) => state.prune.messages.blocksById.get(blockId))
        .filter((block): block is NonNullable<typeof block> => !!block && block.active)

    if (activeBlocks.length === 0 || state.toolIdList.length === 0) {
        return 0
    }

    const toolIdIndex = new Map<string, number>()
    state.toolIdList.forEach((id, index) => {
        if (!toolIdIndex.has(id)) {
            toolIdIndex.set(id, index)
        }
    })

    let newReQueries = 0

    for (const block of activeBlocks) {
        const blockToolIds =
            block.effectiveToolIds.length > 0 ? block.effectiveToolIds : block.directToolIds
        if (blockToolIds.length === 0) {
            continue
        }

        // Scan only tool calls made AFTER the block's own tools.
        let lastBlockToolIndex = -1
        for (const id of blockToolIds) {
            const index = toolIdIndex.get(id)
            if (index !== undefined && index > lastBlockToolIndex) {
                lastBlockToolIndex = index
            }
        }
        if (lastBlockToolIndex < 0) {
            continue
        }

        // Signatures of the tools this block covers.
        const coveredSignatures = new Map<string, string>()
        for (const id of blockToolIds) {
            const entry = state.toolParameters.get(id)
            if (!entry) {
                continue
            }
            const signature = createToolSignature(entry.tool, entry.parameters)
            if (!coveredSignatures.has(signature)) {
                coveredSignatures.set(signature, id)
            }
        }
        if (coveredSignatures.size === 0) {
            continue
        }

        const blockToolIdSet = new Set(blockToolIds)
        const recorded = block.reQueryToolIds

        for (let i = lastBlockToolIndex + 1; i < state.toolIdList.length; i++) {
            const id = state.toolIdList[i]
            if (blockToolIdSet.has(id) || (recorded?.includes(id) ?? false)) {
                continue
            }
            const entry = state.toolParameters.get(id)
            if (!entry) {
                continue
            }
            const signature = createToolSignature(entry.tool, entry.parameters)
            if (coveredSignatures.has(signature)) {
                const list = block.reQueryToolIds ?? (block.reQueryToolIds = [])
                list.push(id)
                newReQueries++
            }
        }
    }

    if (newReQueries > 0) {
        logger.debug("Detected re-queries behind active compression blocks", { newReQueries })
    }

    return newReQueries
}

/** Total recorded re-queries across all active blocks (for reporting). */
export function countActiveReQueries(state: SessionState): number {
    let total = 0
    for (const blockId of state.prune.messages.activeBlockIds) {
        const block = state.prune.messages.blocksById.get(blockId)
        if (block && block.active && block.reQueryToolIds) {
            total += block.reQueryToolIds.length
        }
    }
    return total
}
