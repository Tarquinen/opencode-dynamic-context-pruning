import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createCompressRangeTool } from "../lib/compress/range"
import { createSessionState, loadSessionState, type WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const testDataHome = join(tmpdir(), `opencode-dcp-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-config-tests-${process.pid}`)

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
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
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
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
            summarizerTimeoutMs: 180000,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-subagent-prompt",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-subagent-prompt", sessionID, "part-1", "Investigate the issue")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "codebase-analyzer",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "part-2", "I found the relevant code path"),
            ],
        },
        {
            info: {
                id: "msg-user-2",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart("msg-user-2", sessionID, "part-3", "Please compress the initial findings"),
            ],
        },
    ]
}

test("compress range rebuilds subagent message refs after session state was reset", async () => {
    const sessionID = `ses_subagent_compress_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    state.sessionId = "ses_other"
    state.messageIds.byRawId.set("other-message", "m0001")
    state.messageIds.byRef.set("m0001", "other-message")
    state.messageIds.nextRef = 2

    const logger = new Logger(false)
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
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

    const result = await tool.execute(
        {
            topic: "Subagent race fix",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured the initial investigation and follow-up request.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress",
        },
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(state.sessionId, sessionID)
    assert.equal(state.isSubAgent, true)
    assert.equal(state.messageIds.byRef.get("m0001"), "msg-assistant-1")
    assert.equal(state.messageIds.byRef.get("m0002"), "msg-user-2")
    assert.equal(state.prune.messages.blocksById.size, 1)
})

test("compress range mode appends protected prompt info", async () => {
    const sessionID = `ses_range_protect_tag_${Date.now()}`
    const rawMessages: WithParts[] = [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-user-1",
                    sessionID,
                    "part-user-1",
                    "Investigate the release. <protect>Keep the npm publish token note.</protect>",
                ),
            ],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-assistant-1", "I checked it")],
        },
    ]

    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectTags = true
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Protected range",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured release investigation.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-range-protect-tag",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(
        block?.summary || "",
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.match(block?.summary || "", /Keep the npm publish token note\./)
})

test("compress range mode batches multiple ranges into one notification", async () => {
    const sessionID = `ses_range_compress_batch_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.pruneNotification = "detailed"
    config.pruneNotificationType = "toast"

    const toastCalls: string[] = []
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
            },
            tui: {
                showToast: async ({ body }: { body: { message: string } }) => {
                    toastCalls.push(body.message)
                },
            },
        },
        state,
        logger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Batch stale notes",
            content: [
                {
                    startId: "m0001",
                    endId: "m0001",
                    summary: "Captured the initial assistant investigation.",
                },
                {
                    startId: "m0002",
                    endId: "m0002",
                    summary: "Captured the follow-up user request.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-range-batch",
        },
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(state.prune.messages.blocksById.size, 2)
    assert.equal(toastCalls.length, 1)
    assert.match(toastCalls[0] || "", /▣ DCP \| -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Compression #1/)
    assert.match(toastCalls[0] || "", /▣ Compression #1 -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Topic: Batch stale notes/)
    assert.match(toastCalls[0] || "", /Items: 2 messages/)
})

test("compress range mode rejects overlapping batched ranges", async () => {
    const sessionID = `ses_range_compress_overlap_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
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

    await assert.rejects(
        tool.execute(
            {
                topic: "Overlapping ranges",
                content: [
                    {
                        startId: "m0001",
                        endId: "m0002",
                        summary: "Captured the initial investigation and follow-up request.",
                    },
                    {
                        startId: "m0002",
                        endId: "m0002",
                        summary: "Captured the follow-up request again.",
                    },
                ],
            },
            {
                ask: async () => {},
                metadata: () => {},
                sessionID,
                messageID: "msg-compress-range-overlap",
            },
        ),
        /Overlapping ranges cannot be compressed in the same batch/,
    )

    assert.equal(state.prune.messages.blocksById.size, 0)
})

type FakeSummarize = (input: {
    providerID: string
    modelID: string
    prompt: string
    timeoutMs: number
}) => Promise<string>

function externalRangeTool(
    state: ReturnType<typeof createSessionState>,
    rawMessages: WithParts[],
    summarize: FakeSummarize | undefined,
    mutate?: (config: PluginConfig) => void,
) {
    const config = buildConfig()
    config.compress.summarizerModel = "litellm/nemotron"
    mutate?.(config)
    return createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger: new Logger(false),
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
        summarize,
    } as any)
}

function rangeFixture(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-user-1", sessionID, "part-1", "Investigate the issue")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-2", "I mapped the code path")],
        },
        {
            info: {
                id: "msg-user-2",
                role: "user",
                sessionID,
                agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [textPart("msg-user-2", sessionID, "part-3", "Ship the fix")],
        },
    ]
}

const rangeToolCtx = (sessionID: string, messageID: string) => ({
    ask: async () => {},
    metadata: () => {},
    sessionID,
    messageID,
})

test("compress range tool advertises external summarizer mode only when enabled", () => {
    const enabled = externalRangeTool(createSessionState(), [], async () => "x")
    assert.match(enabled.description, /EXTERNAL SUMMARIZER ACTIVE/)
    const content = (enabled.args as any).content
    const summarySchema = content.element?.shape?.summary ?? content._def?.type?.shape?.summary
    assert.equal(
        typeof summarySchema?.isOptional === "function" ? summarySchema.isOptional() : true,
        true,
    )

    const disabled = externalRangeTool(createSessionState(), [], undefined)
    assert.doesNotMatch(disabled.description, /EXTERNAL SUMMARIZER ACTIVE/)
})

test("compress range with external summarizer stores the external summary", async () => {
    const sessionID = `ses_range_external_${Date.now()}`
    const rawMessages = rangeFixture(sessionID)
    const state = createSessionState()
    let seenPrompt = ""
    const tool = externalRangeTool(state, rawMessages, async ({ prompt }) => {
        seenPrompt = prompt
        return "EXTERNAL RANGE SUMMARY"
    })

    const result = await tool.execute(
        { topic: "External range", content: [{ startId: "m0001", endId: "m0002" }] },
        rangeToolCtx(sessionID, "msg-compress-external"),
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(block?.summary || "", /\[Compressed conversation section\]/)
    assert.match(block?.summary || "", /EXTERNAL RANGE SUMMARY/)
    assert.match(seenPrompt, /Investigate the issue/)
    assert.match(seenPrompt, /I mapped the code path/)
    assert.ok(!seenPrompt.includes("Ship the fix"))
})

test("compress range external result wins over a supplied summary", async () => {
    const sessionID = `ses_range_external_wins_${Date.now()}`
    const state = createSessionState()
    const tool = externalRangeTool(state, rangeFixture(sessionID), async () => "EXTERNAL WINS")

    await tool.execute(
        {
            topic: "External wins",
            content: [{ startId: "m0001", endId: "m0002", summary: "SESSION MODEL TEXT" }],
        },
        rangeToolCtx(sessionID, "msg-compress-external-wins"),
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(block?.summary || "", /EXTERNAL WINS/)
    assert.ok(!(block?.summary || "").includes("SESSION MODEL TEXT"))
})

test("compress range falls back to a supplied summary when the summarizer fails", async () => {
    const sessionID = `ses_range_external_fallback_${Date.now()}`
    const state = createSessionState()
    const tool = externalRangeTool(state, rangeFixture(sessionID), async () => {
        throw new Error("gateway down")
    })

    await tool.execute(
        {
            topic: "Fallback range",
            content: [{ startId: "m0001", endId: "m0002", summary: "SESSION FALLBACK TEXT" }],
        },
        rangeToolCtx(sessionID, "msg-compress-external-fallback"),
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(block?.summary || "", /SESSION FALLBACK TEXT/)
})

test("compress range fails atomically when the summarizer fails without a fallback", async () => {
    const sessionID = `ses_range_external_atomic_${Date.now()}`
    const state = createSessionState()
    // Simulate the already-initialized session of the real flow, where a
    // manual trigger set compress-pending during a message transform.
    state.sessionId = sessionID
    state.manualMode = "compress-pending"
    const tool = externalRangeTool(state, rangeFixture(sessionID), async () => {
        throw new Error("gateway down")
    })

    await assert.rejects(
        tool.execute(
            { topic: "Atomic range", content: [{ startId: "m0001", endId: "m0002" }] },
            rangeToolCtx(sessionID, "msg-compress-external-atomic"),
        ),
        /litellm\/nemotron.*gateway down/,
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
    assert.equal(state.manualMode, "compress-pending")
})

test("compress range external summaries still receive protected prompt info", async () => {
    const sessionID = `ses_range_external_protect_${Date.now()}`
    const rawMessages = rangeFixture(sessionID)
    ;(rawMessages[0]?.parts[0] as any).text =
        "Investigate. <protect>Keep this exact note.</protect>"
    const state = createSessionState()
    const tool = externalRangeTool(
        state,
        rawMessages,
        async () => "EXTERNAL PROTECTED",
        (config) => {
            config.compress.protectTags = true
        },
    )

    await tool.execute(
        { topic: "External protected", content: [{ startId: "m0001", endId: "m0002" }] },
        rangeToolCtx(sessionID, "msg-compress-external-protect"),
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(block?.summary || "", /EXTERNAL PROTECTED/)
    assert.match(block?.summary || "", /Keep this exact note\./)
})

test("compress range external nesting appends prior block summaries verbatim", async () => {
    const sessionID = `ses_range_external_nested_${Date.now()}`
    const rawMessages = rangeFixture(sessionID)
    const state = createSessionState()

    const innerTool = externalRangeTool(state, rawMessages, undefined, (config) => {
        config.compress.summarizerModel = undefined
    })
    await innerTool.execute(
        {
            topic: "Inner block",
            content: [{ startId: "m0001", endId: "m0002", summary: "INNER SUMMARY VERBATIM" }],
        },
        rangeToolCtx(sessionID, "msg-compress-inner"),
    )

    let seenPrompt = ""
    const outerTool = externalRangeTool(state, rawMessages, async ({ prompt }) => {
        seenPrompt = prompt
        return "OUTER EXTERNAL SUMMARY"
    })
    await outerTool.execute(
        { topic: "Outer range", content: [{ startId: "b1", endId: "m0003" }] },
        rangeToolCtx(sessionID, "msg-compress-outer"),
    )

    const blocks = Array.from(state.prune.messages.blocksById.values())
    const outer = blocks.find((block) => block.active)
    assert.match(outer?.summary || "", /OUTER EXTERNAL SUMMARY/)
    assert.match(outer?.summary || "", /INNER SUMMARY VERBATIM/)
    assert.ok(!seenPrompt.includes("INNER SUMMARY VERBATIM"))
    assert.ok(!seenPrompt.includes("Investigate the issue"))
    assert.match(seenPrompt, /previously compressed section omitted/)
    assert.match(seenPrompt, /Ship the fix/)
})

test("external range blocks record summarizer provenance through persistence", async () => {
    const sessionID = `ses_range_external_provenance_${Date.now()}`
    const state = createSessionState()
    const tool = externalRangeTool(state, rangeFixture(sessionID), async () => "PROVENANCE TEXT")

    await tool.execute(
        { topic: "Provenance", content: [{ startId: "m0001", endId: "m0002" }] },
        rangeToolCtx(sessionID, "msg-compress-provenance"),
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.equal(block?.summarizerModel, "litellm/nemotron")

    const persisted = await loadSessionState(sessionID, new Logger(false))
    const persistedBlocks = Object.values(persisted?.prune.messages.blocksById || {})
    assert.equal(persistedBlocks[0]?.summarizerModel, "litellm/nemotron")
})

test("in-band and fallback range blocks carry no summarizer provenance", async () => {
    const inBandSession = `ses_range_inband_provenance_${Date.now()}`
    const inBandState = createSessionState()
    const inBandTool = externalRangeTool(
        inBandState,
        rangeFixture(inBandSession),
        undefined,
        (config) => {
            config.compress.summarizerModel = undefined
        },
    )
    await inBandTool.execute(
        {
            topic: "In-band",
            content: [{ startId: "m0001", endId: "m0002", summary: "IN BAND TEXT" }],
        },
        rangeToolCtx(inBandSession, "msg-compress-inband-provenance"),
    )
    const inBandBlock = Array.from(inBandState.prune.messages.blocksById.values())[0]
    assert.equal(inBandBlock?.summarizerModel, undefined)
    assert.ok(inBandBlock && !("summarizerModel" in inBandBlock))

    const fallbackSession = `ses_range_fallback_provenance_${Date.now()}`
    const fallbackState = createSessionState()
    const fallbackTool = externalRangeTool(
        fallbackState,
        rangeFixture(fallbackSession),
        async () => {
            throw new Error("gateway down")
        },
    )
    await fallbackTool.execute(
        {
            topic: "Fallback",
            content: [{ startId: "m0001", endId: "m0002", summary: "FALLBACK TEXT" }],
        },
        rangeToolCtx(fallbackSession, "msg-compress-fallback-provenance"),
    )
    const fallbackBlock = Array.from(fallbackState.prune.messages.blocksById.values())[0]
    assert.equal(fallbackBlock?.summarizerModel, undefined)
})
