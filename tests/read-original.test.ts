// ============================================
// Hermes
// powered me
// ============================================
import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { createSessionState, type WithParts, type CompressionBlock } from "../lib/state"
import { handleReadCommand, peekBlockOriginals } from "../lib/commands/read-original"

const logger = new Logger(false)

function userMessage(id: string, text: string): WithParts {
    return {
        info: {
            id,
            role: "user",
            sessionID: "ses_read",
            time: { created: 1 },
            agent: "test-agent",
            model: { providerID: "test-provider", modelID: "test-model" },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID: "ses_read",
                type: "text" as const,
                text,
            },
        ],
    }
}

function assistantWithTool(id: string, text: string): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID: "ses_read",
            time: { created: 2 },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-text`,
                messageID: id,
                sessionID: "ses_read",
                type: "text" as const,
                text,
            },
            {
                id: `${id}-tool`,
                messageID: id,
                sessionID: "ses_read",
                type: "tool" as const,
                tool: "grep",
                callID: `${id}-call`,
                state: {
                    status: "completed" as const,
                    input: { pattern: "foo" },
                    output: "42 matches in 7 files",
                },
            },
        ],
    }
}

function compressMessage(id: string): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID: "ses_read",
            time: { created: 3 },
        } as WithParts["info"],
        parts: [
            {
                id: `${id}-tool`,
                messageID: id,
                sessionID: "ses_read",
                type: "tool" as const,
                tool: "compress",
                callID: `${id}-call`,
                state: { status: "completed" as const, input: {}, output: "compressed" },
            },
        ],
    }
}

function createRangeBlock(blockId: number, messageIds: string[]): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: "test range",
        startId: "m1",
        endId: "m2",
        anchorMessageId: messageIds[messageIds.length - 1] ?? "anchor",
        compressMessageId: "msg-compress-1",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: messageIds,
        directToolIds: [],
        effectiveMessageIds: messageIds,
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
    }
}

test("peekBlockOriginals returns null for empty or missing ids", () => {
    assert.equal(peekBlockOriginals([], ["m1"], 1000), null)
    assert.equal(peekBlockOriginals([userMessage("m1", "hi")], [], 1000), null)
    assert.equal(peekBlockOriginals([userMessage("m1", "hi")], ["m2"], 1000), null)
})

test("peekBlockOriginals includes newest-first within budget and renders chronologically", () => {
    const messages = [
        userMessage("m1", "first question about the database schema"),
        assistantWithTool("m2", "let me check the migrations for the schema tables"),
        userMessage("m3", "now fix the auth middleware"),
    ]

    const generous = peekBlockOriginals(messages, ["m1", "m2", "m3"], 4000)
    assert.ok(generous)
    assert.equal(generous.included, 3)
    assert.equal(generous.total, 3)
    // chronological rendering
    assert.ok(generous.text.indexOf("first question") < generous.text.indexOf("now fix the auth"))

    const tight = peekBlockOriginals(messages, ["m1", "m2", "m3"], 5)
    assert.ok(tight)
    assert.equal(tight.included, 1)
    assert.equal(tight.total, 3)
    // only the newest message survives the tiny budget
    assert.ok(tight.text.includes("now fix the auth middleware"))
    assert.ok(!tight.text.includes("first question"))
})

test("peekBlockOriginals renders tool calls and skips ignored text", () => {
    const messages = [assistantWithTool("m1", "explaining the result")]
    // add an ignored part that must not render
    ;(messages[0].parts[0] as any).ignored = true

    const peek = peekBlockOriginals(messages, ["m1"], 4000)
    assert.ok(peek)
    assert.ok(!peek.text.includes("explaining the result"))
    assert.ok(peek.text.includes("↳ grep"))
    assert.ok(peek.text.includes("42 matches in 7 files"))
})

function makeClient() {
    const calls: any[] = []
    const client = {
        session: {
            prompt: async (request: any) => {
                calls.push(request)
                return {}
            },
        },
    }
    return { client, calls }
}

function readContext(client: any, args: string[], withCompressMessage: boolean) {
    const state = createSessionState()
    state.sessionId = "ses_read"
    const messages: WithParts[] = [
        userMessage("m1", "first question about the database schema"),
        assistantWithTool("m2", "let me check the migrations"),
        userMessage("m3", "now fix the auth middleware"),
    ]
    if (withCompressMessage) {
        messages.push(compressMessage("msg-compress-1"))
    }
    const block = createRangeBlock(1, ["m1", "m2", "m3"])
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    return {
        state,
        block,
        ctx: {
            client,
            state,
            logger,
            sessionId: "ses_read",
            messages,
            args,
        },
    }
}

test("handleReadCommand peeks without changing block state", async () => {
    const { client, calls } = makeClient()
    const { block, ctx } = readContext(client, ["1"], true)

    await handleReadCommand(ctx)

    assert.equal(calls.length, 1)
    const text = calls[0].body.parts[0].text
    assert.ok(text.includes("Peeked Compression #1"))
    assert.ok(text.includes("first question"))
    // zero state changes: block still active, no re-query bookkeeping, no decompress
    assert.equal(block.active, true)
    assert.equal(block.deactivatedByUser, false)
    assert.equal(block.reQueryToolIds, undefined)
    assert.equal(calls[0].body.noReply, true)
})

test("handleReadCommand reports non-active blocks instead of peeking", async () => {
    const { client, calls } = makeClient()
    // compress message absent from the host log -> sync deactivates the block
    await handleReadCommand(readContext(client, ["1"], false).ctx)

    assert.equal(calls.length, 1)
    const text = calls[0].body.parts[0].text
    assert.ok(text.includes("is not active"))
})

test("handleReadCommand lists available blocks when no ref is given", async () => {
    const { client, calls } = makeClient()
    await handleReadCommand(readContext(client, [], true).ctx)

    assert.equal(calls.length, 1)
    const text = calls[0].body.parts[0].text
    assert.ok(text.includes("Usage: /dcp read"))
    assert.ok(text.includes("1 - test range"))
})

test("handleReadCommand rejects unknown blocks and bad arguments", async () => {
    const { client, calls } = makeClient()
    await handleReadCommand(readContext(client, ["99"], true).ctx)
    assert.ok(calls[0].body.parts[0].text.includes("Compression 99 does not exist"))

    await handleReadCommand(readContext(client, ["1", "abc"], true).ctx)
    assert.ok(calls[1].body.parts[0].text.includes("Invalid maxTokens"))

    await handleReadCommand(readContext(client, ["1", "100", "extra"], true).ctx)
    assert.ok(calls[2].body.parts[0].text.includes("Invalid arguments"))
})
