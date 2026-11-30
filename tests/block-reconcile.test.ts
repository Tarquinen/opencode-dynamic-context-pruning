import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { createSessionState, type CompressionBlock } from "../lib/state"
import { reconcileCompressionBlocks } from "../lib/messages"

function block(id: number, overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: id,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1000,
        summaryTokens: 50,
        durationMs: 0,
        topic: `topic-${id}`,
        startId: `msg-${id}-start`,
        endId: `msg-${id}-end`,
        anchorMessageId: `msg-${id}-anchor`,
        compressMessageId: `msg-${id}-compress`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [`msg-${id}-target`],
        effectiveToolIds: [],
        createdAt: id,
        summary: `summary-${id}`,
        ...overrides,
    }
}

function stateWithBlocks(blocks: CompressionBlock[]) {
    const state = createSessionState()
    for (const item of blocks) {
        state.prune.messages.blocksById.set(item.blockId, item)
    }
    return state
}

const logger = new Logger(false)

test("reconciliation keeps blocks whose target messages are all present", () => {
    const state = stateWithBlocks([block(1), block(2)])
    const present = new Set(["msg-1-target", "msg-2-target"])

    const dropped = reconcileCompressionBlocks(state, logger, present)

    assert.equal(dropped, 0)
    assert.equal(state.prune.messages.blocksById.size, 2)
})

test("reconciliation drops a block whose targets are all missing", () => {
    const state = stateWithBlocks([block(1)])

    const dropped = reconcileCompressionBlocks(state, logger, new Set())

    assert.equal(dropped, 1)
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("reconciliation drops a block with any missing target", () => {
    const state = stateWithBlocks([
        block(1, { effectiveMessageIds: ["msg-present", "msg-gone"] }),
    ])

    const dropped = reconcileCompressionBlocks(state, logger, new Set(["msg-present"]))

    assert.equal(dropped, 1)
    assert.equal(state.prune.messages.blocksById.has(1), false)
})

test("reconciliation cleans active and per-message block indexes", () => {
    const state = stateWithBlocks([
        block(1, { anchorMessageId: "anchor-shared" }),
        block(2, { anchorMessageId: "anchor-2" }),
    ])
    const messages = state.prune.messages
    messages.activeBlockIds.add(1)
    messages.activeBlockIds.add(2)
    messages.activeByAnchorMessageId.set("anchor-shared", 2)
    messages.activeByAnchorMessageId.set("anchor-2", 2)
    messages.byMessageId.set("msg-1-target", {
        tokenCount: 10,
        allBlockIds: [1, 2],
        activeBlockIds: [1],
    })
    messages.byMessageId.set("msg-2-target", {
        tokenCount: 20,
        allBlockIds: [2, 1],
        activeBlockIds: [2, 1],
    })

    const dropped = reconcileCompressionBlocks(state, logger, new Set(["msg-2-target"]))

    assert.equal(dropped, 1)
    assert.equal(messages.blocksById.has(1), false)
    assert.equal(messages.blocksById.has(2), true)
    assert.equal(messages.activeBlockIds.has(1), false)
    assert.equal(messages.activeBlockIds.has(2), true)
    assert.equal(messages.activeByAnchorMessageId.get("anchor-shared"), 2)
    assert.equal(messages.activeByAnchorMessageId.get("anchor-2"), 2)
    assert.deepEqual(messages.byMessageId.get("msg-1-target"), {
        tokenCount: 10,
        allBlockIds: [2],
        activeBlockIds: [],
    })
    assert.deepEqual(messages.byMessageId.get("msg-2-target"), {
        tokenCount: 20,
        allBlockIds: [2],
        activeBlockIds: [2],
    })
})

test("reconciliation is idempotent", () => {
    const state = stateWithBlocks([block(1), block(2)])
    const present = new Set(["msg-1-target"])

    assert.equal(reconcileCompressionBlocks(state, logger, present), 1)
    assert.equal(reconcileCompressionBlocks(state, logger, present), 0)
    assert.equal(state.prune.messages.blocksById.size, 1)
})

test("reconciliation keeps blocks with empty or missing effective targets", () => {
    const state = stateWithBlocks([
        block(1, { effectiveMessageIds: [] }),
        block(2, { effectiveMessageIds: undefined as unknown as string[] }),
    ])

    const dropped = reconcileCompressionBlocks(state, logger, new Set())

    assert.equal(dropped, 0)
    assert.equal(state.prune.messages.blocksById.size, 2)
})

test("reconciliation keeps a newly added fold whose targets are present", () => {
    const state = stateWithBlocks([block(1)])
    state.prune.messages.blocksById.set(
        2,
        block(2, { effectiveMessageIds: ["msg-fold-source"] }),
    )

    const dropped = reconcileCompressionBlocks(
        state,
        logger,
        new Set(["msg-1-target", "msg-fold-source"]),
    )

    assert.equal(dropped, 0)
    assert.equal(state.prune.messages.blocksById.size, 2)
})

test("reconciliation no-ops on empty block state", () => {
    const state = createSessionState()

    const dropped = reconcileCompressionBlocks(state, logger, new Set(["msg-1-target"]))

    assert.equal(dropped, 0)
    assert.equal(state.prune.messages.blocksById.size, 0)
})
