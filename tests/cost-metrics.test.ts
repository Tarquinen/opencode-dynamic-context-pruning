// ============================================
// Hermes
// powered me
// ============================================
import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { createSessionState, type WithParts } from "../lib/state"
import type { CompressionBlock } from "../lib/state"
import { loadPruneMessagesState } from "../lib/state/utils"
import { mergePersistedStats } from "../lib/state/persistence"
import {
    applySessionUsage,
    computeSessionUsage,
    countActiveReQueries,
    detectReQueries,
} from "../lib/cost-metrics"
import { formatCost } from "../lib/commands/stats"

const logger = new Logger(false)

function assistantMessage(
    id: string,
    tokens: {
        input: number
        output: number
        reasoning?: number
        cache?: { read: number; write: number }
    },
    cost?: number,
): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID: "ses_cost",
            time: { created: 1 },
            tokens,
            ...(cost !== undefined ? { cost } : {}),
        } as WithParts["info"],
        parts: [],
    }
}

function userMessage(id: string): WithParts {
    return {
        info: {
            id,
            role: "user",
            sessionID: "ses_cost",
            time: { created: 0 },
        } as WithParts["info"],
        parts: [],
    }
}

function createBlock(blockId: number, effectiveToolIds: string[]): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: "test",
        startId: "m1",
        endId: "m2",
        anchorMessageId: `anchor-${blockId}`,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: effectiveToolIds,
        effectiveMessageIds: [],
        effectiveToolIds,
        createdAt: 1,
        summary: "summary",
    }
}

test("computeSessionUsage sums tokens and provider cost over assistant messages", () => {
    const messages = [
        userMessage("u1"),
        assistantMessage(
            "a1",
            { input: 100, output: 10, reasoning: 5, cache: { read: 50, write: 5 } },
            0.001,
        ),
        userMessage("u2"),
        assistantMessage("a2", { input: 200, output: 20, cache: { read: 200, write: 10 } }, 0.002),
    ]

    const totals = computeSessionUsage(messages)

    assert.equal(totals.inputTokens, 300)
    assert.equal(totals.outputTokens, 30)
    assert.equal(totals.reasoningTokens, 5)
    assert.equal(totals.cacheReadTokens, 250)
    assert.equal(totals.cacheWriteTokens, 15)
    assert.equal(totals.requestCount, 2)
    assert.ok(Math.abs(totals.costUsd - 0.003) < 1e-9)
})

test("computeSessionUsage tolerates missing cost and tokens", () => {
    const totals = computeSessionUsage([assistantMessage("a1", { input: 1, output: 1 })])

    assert.equal(totals.inputTokens, 1)
    assert.equal(totals.outputTokens, 1)
    assert.equal(totals.costUsd, 0)
    assert.equal(totals.requestCount, 1)
})

test("applySessionUsage is idempotent across repeated transforms", () => {
    const state = createSessionState()
    const messages = [
        assistantMessage("a1", { input: 10, output: 1, cache: { read: 0, write: 0 } }, 0.1),
    ]

    applySessionUsage(state, messages)
    const first = { ...state.stats }
    applySessionUsage(state, messages)

    assert.deepEqual(
        {
            costUsd: state.stats.costUsd,
            inputTokens: state.stats.inputTokens,
            outputTokens: state.stats.outputTokens,
            requestCount: state.stats.requestCount,
        },
        {
            costUsd: first.costUsd,
            inputTokens: first.inputTokens,
            outputTokens: first.outputTokens,
            requestCount: first.requestCount,
        },
    )
})

test("detectReQueries records identical tool calls made after an active block", () => {
    const state = createSessionState()
    const block = createBlock(1, ["t1", "t2"])
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    state.toolIdList = ["t1", "t2", "t3", "t4"]
    state.toolParameters.set("t1", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 1,
    })
    state.toolParameters.set("t2", {
        tool: "grep",
        parameters: { pattern: "foo" },
        turn: 1,
    })
    state.toolParameters.set("t3", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 2,
    })
    state.toolParameters.set("t4", {
        tool: "read",
        parameters: { filePath: "src/b.ts" },
        turn: 2,
    })

    assert.equal(detectReQueries(state, logger), 1)
    assert.deepEqual(block.reQueryToolIds, ["t3"])
    // Second pass records nothing new (no duplicates).
    assert.equal(detectReQueries(state, logger), 0)
    assert.deepEqual(block.reQueryToolIds, ["t3"])
})

test("detectReQueries ignores tools that are inside the block and calls made before it", () => {
    const state = createSessionState()
    const block = createBlock(1, ["t1"])
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    state.toolIdList = ["t0", "t1"]
    state.toolParameters.set("t0", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 0,
    })
    state.toolParameters.set("t1", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 1,
    })

    // t0 predates the block; t1 is inside it. No calls after the block.
    assert.equal(detectReQueries(state, logger), 0)
    assert.equal(block.reQueryToolIds, undefined)
})

test("detectReQueries skips inactive blocks", () => {
    const state = createSessionState()
    const block = createBlock(1, ["t1"])
    block.active = false
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    state.toolIdList = ["t1", "t2"]
    state.toolParameters.set("t1", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 1,
    })
    state.toolParameters.set("t2", {
        tool: "read",
        parameters: { filePath: "src/a.ts" },
        turn: 2,
    })

    assert.equal(detectReQueries(state, logger), 0)
    assert.equal(block.reQueryToolIds, undefined)
})

test("countActiveReQueries totals re-queries across active blocks", () => {
    const state = createSessionState()
    const blockA = createBlock(1, ["t1"])
    const blockB = createBlock(2, ["t3"])
    const blockC = createBlock(3, ["t5"])
    blockC.active = false
    blockA.reQueryToolIds = ["t9", "t10"]
    blockB.reQueryToolIds = ["t11"]
    state.prune.messages.blocksById.set(1, blockA)
    state.prune.messages.blocksById.set(2, blockB)
    state.prune.messages.blocksById.set(3, blockC)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(2)
    state.prune.messages.activeBlockIds.add(3)

    assert.equal(countActiveReQueries(state), 3)
})

test("mergePersistedStats defaults missing and malformed fields to 0", () => {
    // Old-format file: only the two original counters.
    const merged = mergePersistedStats({
        pruneTokenCounter: 5,
        totalPruneTokens: 10,
    } as never)
    assert.equal(merged.pruneTokenCounter, 5)
    assert.equal(merged.totalPruneTokens, 10)
    assert.equal(merged.costUsd, 0)
    assert.equal(merged.cacheReadTokens, 0)
    assert.equal(merged.requestCount, 0)

    // Malformed values fall back to 0, valid ones pass through.
    const merged2 = mergePersistedStats({
        pruneTokenCounter: 1,
        totalPruneTokens: 1,
        costUsd: "not-a-number" as never,
        cacheReadTokens: 42,
    } as never)
    assert.equal(merged2.costUsd, 0)
    assert.equal(merged2.cacheReadTokens, 42)
})

test("loadPruneMessagesState backfills reQueryToolIds for older persisted blocks", () => {
    const persisted = loadPruneMessagesState({
        byMessageId: {},
        blocksById: {
            "1": {
                blockId: 1,
                runId: 1,
                active: true,
                deactivatedByUser: false,
                compressedTokens: 0,
                summaryTokens: 0,
                durationMs: 0,
                topic: "t",
                startId: "m1",
                endId: "m2",
                anchorMessageId: "a",
                compressMessageId: "c",
                includedBlockIds: [],
                consumedBlockIds: [],
                parentBlockIds: [],
                directMessageIds: [],
                directToolIds: ["t1"],
                effectiveMessageIds: [],
                effectiveToolIds: ["t1"],
                createdAt: 1,
                summary: "s",
            },
        },
        activeBlockIds: [1],
        activeByAnchorMessageId: {},
        nextBlockId: 2,
        nextRunId: 2,
    })

    const block = persisted.blocksById.get(1)
    assert.ok(block)
    assert.deepEqual(block?.reQueryToolIds, [])
})

test("formatCost renders n/a, sub-cent, and dollar values", () => {
    assert.equal(formatCost(0), "n/a (not reported by provider)")
    assert.equal(formatCost(NaN), "n/a (not reported by provider)")
    assert.equal(formatCost(0.0004), "<$0.01 (0.0004)")
    assert.equal(formatCost(0.5), "$0.50")
    assert.equal(formatCost(12.3456), "$12.35")
})
