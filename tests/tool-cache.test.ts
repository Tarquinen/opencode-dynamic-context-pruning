import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { createSessionState, syncToolCache, type WithParts } from "../lib/state"
import { deduplicate } from "../lib/strategies"

const config = {
    turnProtection: { enabled: false, turns: 4 },
    manualMode: { enabled: false, automaticStrategies: true },
    protectedFilePatterns: [],
    strategies: { deduplication: { enabled: true, protectedTools: [] } },
} as unknown as PluginConfig
const logger = new Logger(false)

// Reading a tool's output is what counting its tokens costs, so count the reads.
function buildSession(callCount: number, prefix = "call") {
    const reads = { count: 0 }
    const messages = Array.from({ length: callCount }, (_, index) => ({
        info: { id: `msg-${prefix}-${index}`, role: "assistant", time: { created: index + 1 } },
        parts: [
            {
                type: "tool",
                tool: "read",
                callID: `${prefix}-${index}`,
                state: {
                    status: "completed",
                    input: { filePath: `/${prefix}/${index}` },
                    get output() {
                        reads.count++
                        return "output"
                    },
                },
            },
        ],
    })) as unknown as WithParts[]
    return { messages, reads }
}

test("a sync counts no tool call twice, however many the session has", () => {
    const state = createSessionState()
    const { messages, reads } = buildSession(1200)

    syncToolCache(state, config, logger, messages)
    assert.ok(reads.count > 0)
    assert.equal(state.toolParameters.size, 1200)

    reads.count = 0
    syncToolCache(state, config, logger, messages)
    assert.equal(reads.count, 0)
})

test("calls that left the messages are still trimmed, oldest first", () => {
    const state = createSessionState()
    syncToolCache(state, config, logger, buildSession(900, "old").messages)
    syncToolCache(state, config, logger, buildSession(300, "new").messages)

    assert.equal(state.toolParameters.size, 1000)
    assert.equal(state.toolParameters.has("old-199"), false)
    assert.equal(state.toolParameters.has("old-200"), true)
    assert.equal(state.toolParameters.has("new-0"), true)
    assert.equal(state.toolParameters.has("new-299"), true)
})

test("deduplication sees a duplicate more than 1,000 calls back", () => {
    const state = createSessionState()
    const { messages } = buildSession(1200)
    const first = messages[0].parts[0] as any
    const last = messages[1199].parts[0] as any
    last.state.input = first.state.input

    syncToolCache(state, config, logger, messages)
    state.toolIdList = messages.map((message) => (message.parts[0] as any).callID)
    deduplicate(state, logger, config, messages)

    assert.deepEqual([...state.prune.tools.keys()], ["call-0"])
})
