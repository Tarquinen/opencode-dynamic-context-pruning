import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createCompressRangeTool } from "../lib/compress/range"
import { createSessionState, type WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const testDataHome = join(tmpdir(), `opencode-dcp-prot-dedupe-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-prot-dedupe-cfg-${process.pid}`)
process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome
mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: false, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return { id, messageID, sessionID, type: "text" as const, text }
}
function taskPart(messageID: string, sessionID: string, callID: string, output: string) {
    return {
        id: `${callID}-part`,
        messageID,
        sessionID,
        type: "tool" as const,
        tool: "task",
        callID,
        state: { status: "completed" as const, input: { description: "d" }, output },
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "u1",
                role: "user",
                sessionID,
                agent: "a",
                model: { providerID: "p", modelID: "m" },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("u1", sessionID, "u1t", "start")],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                sessionID,
                agent: "a",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [taskPart("a1", sessionID, "task-1", "SAME_OUTPUT")],
        },
        {
            info: {
                id: "a2",
                role: "assistant",
                sessionID,
                agent: "a",
                time: { created: 3 },
            } as WithParts["info"],
            parts: [taskPart("a2", sessionID, "task-2", "SAME_OUTPUT")],
        },
        {
            info: {
                id: "u2",
                role: "user",
                sessionID,
                agent: "a",
                model: { providerID: "p", modelID: "m" },
                time: { created: 4 },
            } as WithParts["info"],
            parts: [textPart("u2", sessionID, "u2t", "continue")],
        },
        {
            info: {
                id: "a3",
                role: "assistant",
                sessionID,
                agent: "a",
                time: { created: 5 },
            } as WithParts["info"],
            parts: [textPart("a3", sessionID, "a3t", "done")],
        },
    ]
}

test("protected task outputs dedupe across 3+ overlapping recompressions by lineage", async () => {
    const sessionID = `ses_dedupe_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    state.sessionId = sessionID
    const logger = new Logger(false)
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: {} }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)
    const ctx = { ask: async () => {}, metadata: () => {}, sessionID, messageID: "cmp" }

    await tool.execute(
        { topic: "c1", content: [{ startId: "m0001", endId: "m0003", summary: "s1" }] },
        ctx,
    )
    await tool.execute(
        { topic: "c2", content: [{ startId: "b1", endId: "m0004", summary: "s2" }] },
        ctx,
    )
    await tool.execute(
        { topic: "c3", content: [{ startId: "b2", endId: "m0005", summary: "s3" }] },
        ctx,
    )

    const active = [...state.prune.messages.blocksById.values()].filter((b) => b.active)
    assert.equal(active.length, 1)
    const summary = active[0].summary
    const heading = "The following protected tools were used in this conversation as well:"
    const headingCount = summary.split(heading).length - 1
    assert.ok(headingCount <= 1, "no repeated headings")
    // distinct equal-text outputs (different callIDs) must both be preserved once
    const matches = summary.match(/SAME_OUTPUT/g) ?? []
    assert.equal(matches.length, 2, "each distinct protected output preserved once")
    assert.ok(active[0].protectedToolCallIds?.includes("task-1"))
    assert.ok(active[0].protectedToolCallIds?.includes("task-2"))
})
