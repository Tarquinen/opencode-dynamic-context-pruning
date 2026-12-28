import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createCompressMessageTool } from "../lib/compress/message"
import { createSessionState, type WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"

const testDataHome = join(tmpdir(), `opencode-dcp-message-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-message-config-tests-${process.pid}`)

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
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "message",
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

function toolPart(
    messageID: string,
    sessionID: string,
    callID: string,
    toolName: string,
    output: string,
) {
    return {
        id: `${callID}-part`,
        messageID,
        sessionID,
        type: "tool" as const,
        tool: toolName,
        callID,
        state: {
            status: "completed" as const,
            input: { description: "demo" },
            output,
        },
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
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
                id: "msg-assistant-2",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-2", sessionID, "part-3", "I also ran a task tool"),
                toolPart("msg-assistant-2", sessionID, "call-task-1", "task", "task output body"),
            ],
        },
    ]
}

test("compress message tool appends non-editable format extension", () => {
    const tool = createCompressMessageTool({
        client: {},
        state: createSessionState(),
        logger: new Logger(false),
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    assert.match(tool.description, /THE FORMAT OF COMPRESS/)
    assert.match(tool.description, /messageId: string/)
    assert.match(tool.description, /Raw message ID only: mNNNN/)
})

test("compress message mode batches individual message summaries", async () => {
    const sessionID = `ses_message_compress_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Batch stale notes",
            content: [
                {
                    messageId: "m0002",
                    topic: "Code path note",
                    summary: "Captured the assistant's code-path findings.",
                },
                {
                    messageId: "m0003",
                    topic: "Task output note",
                    summary: "Captured the assistant's task-backed follow-up.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message",
        },
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(state.prune.messages.blocksById.size, 2)

    const blocks = Array.from(state.prune.messages.blocksById.values()).sort(
        (a, b) => a.blockId - b.blockId,
    )

    assert.equal(blocks[0]?.startId, "m0002")
    assert.equal(blocks[0]?.endId, "m0002")
    assert.equal(blocks[0]?.topic, "Code path note")
    assert.equal(blocks[1]?.startId, "m0003")
    assert.equal(blocks[1]?.endId, "m0003")
    assert.match(
        blocks[1]?.summary || "",
        /The following protected tools were used in this conversation as well:/,
    )
    assert.match(blocks[1]?.summary || "", /Tool: task/)
    assert.match(blocks[1]?.summary || "", /task output body/)
})

test("compress message mode appends protected prompt info", async () => {
    const sessionID = `ses_message_protect_tag_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const user = rawMessages.find((message) => message.info.id === "msg-user-1")
    const part = user?.parts[0]
    if (part?.type === "text") {
        part.text = "Investigate the issue. <protect>Always preserve release checklist.</protect>"
    }

    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectTags = true
    const tool = createCompressMessageTool({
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
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Protected note",
            content: [
                {
                    messageId: "m0001",
                    topic: "User request note",
                    summary: "Captured the user's investigation request.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-protect-tag",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(
        block?.summary || "",
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.match(block?.summary || "", /Always preserve release checklist\./)
})

test("compress message mode ignores protect tags on ignored user messages", async () => {
    const sessionID = `ses_message_ignored_protect_tag_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const user = rawMessages.find((message) => message.info.id === "msg-user-1")
    const part = user?.parts[0] as any
    if (part?.type === "text") {
        part.text = "Ignored notification. <protect>Do not preserve ignored note.</protect>"
        part.ignored = true
    }

    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectTags = true
    const tool = createCompressMessageTool({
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
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Ignored protected note",
            content: [
                {
                    messageId: "m0001",
                    topic: "Ignored note",
                    summary: "Captured the ignored user message.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-ignored-protect-tag",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.doesNotMatch(
        block?.summary || "",
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.doesNotMatch(block?.summary || "", /Do not preserve ignored note\./)
})

test("compress message mode stores call id for later duration attachment", async () => {
    const sessionID = `ses_message_compress_duration_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)

    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Batch stale notes",
            content: [
                {
                    messageId: "m0002",
                    topic: "Code path note",
                    summary: "Captured the assistant's code-path findings.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message",
            callID: "call-1",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.equal(block?.compressCallId, "call-1")
    assert.equal(block?.durationMs, 0)
})

test("compress message mode does not partially apply when preparation fails", async () => {
    const sessionID = `ses_message_compress_prepare_fail_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.experimental.allowSubAgents = true

    state.subAgentResultCache.get = (() => {
        throw new Error("cache failure")
    }) as typeof state.subAgentResultCache.get

    const tool = createCompressMessageTool({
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
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await assert.rejects(
        tool.execute(
            {
                topic: "Batch stale notes",
                content: [
                    {
                        messageId: "m0002",
                        topic: "Code path note",
                        summary: "Captured the assistant's code-path findings.",
                    },
                    {
                        messageId: "m0003",
                        topic: "Task output note",
                        summary: "Captured the assistant's task-backed follow-up.",
                    },
                ],
            },
            {
                ask: async () => {},
                metadata: () => {},
                sessionID,
                messageID: "msg-compress-message-prepare-fail",
            },
        ),
        /cache failure/,
    )

    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("compress message mode rejects compressed block ids", async () => {
    const sessionID = `ses_message_compress_reject_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await assert.rejects(
        tool.execute(
            {
                topic: "Reject block ids",
                content: [
                    {
                        messageId: "b1",
                        topic: "Invalid target",
                        summary: "Should not be accepted.",
                    },
                ],
            },
            {
                ask: async () => {},
                metadata: () => {},
                sessionID,
                messageID: "msg-compress-message-reject",
            },
        ),
        /Unable to compress any messages\. Found 1 issue:/,
    )
})

test("compress message mode skips protected user message references", async () => {
    const sessionID = `ses_message_compress_protected_user_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectUserMessages = true

    const tool = createCompressMessageTool({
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
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Protected user entries",
            content: [
                {
                    messageId: "BLOCKED",
                    topic: "Protected marker",
                    summary: "Should be skipped.",
                },
                {
                    messageId: "m0001",
                    topic: "Hidden protected ref",
                    summary: "Should also be skipped.",
                },
                {
                    messageId: "m0002",
                    topic: "Valid note",
                    summary: "Captured the assistant's code-path findings.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-protected-user",
        },
    )

    assert.equal(state.prune.messages.blocksById.size, 1)
    assert.match(result, /^Compressed 1 message into \[Compressed conversation section\]\./)
    assert.match(result, /Skipped 2 issues:/)
    assert.match(result, /messageId BLOCKED refers to a protected message/)
    assert.match(result, /messageId m0001 refers to a protected message/)
})

test("compress message mode allows messages containing compress tool parts", async () => {
    const sessionID = `ses_message_compress_tool_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    rawMessages.push({
        info: {
            id: "msg-assistant-compress",
            role: "assistant",
            sessionID,
            agent: "assistant",
            time: { created: 4 },
        } as WithParts["info"],
        parts: [
            {
                id: "compress-part",
                messageID: "msg-assistant-compress",
                sessionID,
                type: "tool" as const,
                tool: "compress",
                callID: "call-compress-1",
                state: {
                    status: "completed" as const,
                    input: { topic: "Earlier compression" },
                    output: "done",
                },
            },
        ],
    })

    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Compress compress call",
            content: [
                {
                    messageId: "m0004",
                    topic: "Compress tool message",
                    summary: "Captured the earlier compress tool call.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-allow-compress-tool",
        },
    )

    assert.equal(result, "Compressed 1 message into [Compressed conversation section].")
    assert.equal(state.prune.messages.blocksById.size, 1)
    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.equal(block?.startId, "m0004")
})

test("compress message mode sends one aggregated notification for batched messages", async () => {
    const sessionID = `ses_message_compress_notify_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.pruneNotification = "detailed"
    config.pruneNotificationType = "toast"

    const toastCalls: string[] = []
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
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
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Batch stale notes",
            content: [
                {
                    messageId: "m0002",
                    topic: "Code path note",
                    summary: "Captured the assistant's code-path findings.",
                },
                {
                    messageId: "m0003",
                    topic: "Task output note",
                    summary: "Captured the assistant's task-backed follow-up.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-notify",
        },
    )

    assert.equal(toastCalls.length, 1)
    assert.match(toastCalls[0] || "", /▣ DCP \| -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Compression #1/)
    assert.match(toastCalls[0] || "", /▣ Compression #1 -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Topic: Batch stale notes/)
    assert.match(toastCalls[0] || "", /Items: 2 messages/)
})

test("compress message mode skips messages that are already actively compressed", async () => {
    const sessionID = `ses_message_compress_reuse_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "First pass",
            content: [
                {
                    messageId: "m0002",
                    topic: "Code path note",
                    summary: "Captured the assistant's code-path findings.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-first-pass",
        },
    )

    const result = await tool.execute(
        {
            topic: "Second pass",
            content: [
                {
                    messageId: "m0002",
                    topic: "Already compressed note",
                    summary: "Should be skipped because it is already compressed.",
                },
                {
                    messageId: "m0003",
                    topic: "Task output note",
                    summary: "Captured the assistant's task-backed follow-up.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-second-pass",
        },
    )

    assert.equal(state.prune.messages.blocksById.size, 2)
    assert.match(result, /^Compressed 1 message into \[Compressed conversation section\]\./)
    assert.match(result, /Skipped 1 issue:/)
    assert.match(result, /messageId m0002 is already part of an active compression\./)
})

test("compress message mode skips invalid batch entries and reports issues", async () => {
    const sessionID = `ses_message_compress_partial_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Mixed entries",
            content: [
                {
                    messageId: "b1",
                    topic: "Invalid block id",
                    summary: "Should be skipped.",
                },
                {
                    messageId: "m0002",
                    topic: "Valid note",
                    summary: "Captured the assistant's code-path findings.",
                },
                {
                    messageId: "m9999",
                    topic: "Missing message",
                    summary: "Should also be skipped.",
                },
                {
                    messageId: "m0002",
                    topic: "Duplicate valid note",
                    summary: "Duplicate entry should be skipped.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-message-partial",
        },
    )

    assert.equal(state.prune.messages.blocksById.size, 1)
    assert.match(result, /^Compressed 1 message into \[Compressed conversation section\]\./)
    assert.match(result, /Skipped 3 issues:/)
    assert.match(result, /Block IDs like bN are not allowed/)
    assert.match(result, /messageId m9999 is not available in the current conversation context/)
    assert.match(result, /messageId m0002 was selected more than once in this batch\./)
})

test("compress message mode reports issues when every batch entry is skipped", async () => {
    const sessionID = `ses_message_compress_all_invalid_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressMessageTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressMessage: "", compressRange: "" }
            },
        },
    } as any)

    await assert.rejects(
        tool.execute(
            {
                topic: "All invalid",
                content: [
                    {
                        messageId: "b1",
                        topic: "Invalid block id",
                        summary: "Should be skipped.",
                    },
                    {
                        messageId: "m9999",
                        topic: "Missing message",
                        summary: "Should also be skipped.",
                    },
                ],
            },
            {
                ask: async () => {},
                metadata: () => {},
                sessionID,
                messageID: "msg-compress-message-all-invalid",
            },
        ),
        /Unable to compress any messages\. Found 2 issues:/,
    )

    assert.equal(state.prune.messages.blocksById.size, 0)
})

type FakeSummarize = (input: {
    providerID: string
    modelID: string
    prompt: string
    timeoutMs: number
}) => Promise<string>

function externalMessageTool(
    state: ReturnType<typeof createSessionState>,
    rawMessages: WithParts[],
    summarize: FakeSummarize | undefined,
    mutate?: (config: PluginConfig) => void,
) {
    const config = buildConfig()
    config.compress.summarizerModel = "litellm/nemotron"
    mutate?.(config)
    return createCompressMessageTool({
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
                return { compressMessage: "", compressRange: "" }
            },
        },
        summarize,
    } as any)
}

const messageToolCtx = (sessionID: string, messageID: string) => ({
    ask: async () => {},
    metadata: () => {},
    sessionID,
    messageID,
})

test("compress message with external summarizer stores external summaries per message", async () => {
    const sessionID = `ses_message_external_${Date.now()}`
    const state = createSessionState()
    const prompts: string[] = []
    const tool = externalMessageTool(state, buildMessages(sessionID), async ({ prompt }) => {
        prompts.push(prompt)
        return `EXTERNAL MESSAGE SUMMARY ${prompts.length}`
    })

    const result = await tool.execute(
        {
            topic: "External batch",
            content: [
                { messageId: "m0002", topic: "Code path note" },
                { messageId: "m0003", topic: "Task output note" },
            ],
        },
        messageToolCtx(sessionID, "msg-compress-external-message"),
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    const summaries = Array.from(state.prune.messages.blocksById.values()).map(
        (block) => block.summary,
    )
    assert.ok(summaries.some((summary) => summary.includes("EXTERNAL MESSAGE SUMMARY 1")))
    assert.ok(summaries.some((summary) => summary.includes("EXTERNAL MESSAGE SUMMARY 2")))
    // Protected task output is still appended verbatim on top of external text.
    assert.ok(summaries.some((summary) => summary.includes("task output body")))
    assert.match(prompts[0] || "", /I mapped the code path/)
})

test("compress message external result wins and supplied summary is the fallback", async () => {
    const winsSession = `ses_message_external_wins_${Date.now()}`
    const winsState = createSessionState()
    const winsTool = externalMessageTool(
        winsState,
        buildMessages(winsSession),
        async () => "EXTERNAL MESSAGE WINS",
    )
    await winsTool.execute(
        {
            topic: "External wins",
            content: [{ messageId: "m0002", topic: "Note", summary: "SESSION MESSAGE TEXT" }],
        },
        messageToolCtx(winsSession, "msg-compress-external-message-wins"),
    )
    const winsBlock = Array.from(winsState.prune.messages.blocksById.values())[0]
    assert.match(winsBlock?.summary || "", /EXTERNAL MESSAGE WINS/)
    assert.ok(!(winsBlock?.summary || "").includes("SESSION MESSAGE TEXT"))

    const fallbackSession = `ses_message_external_fallback_${Date.now()}`
    const fallbackState = createSessionState()
    const fallbackTool = externalMessageTool(
        fallbackState,
        buildMessages(fallbackSession),
        async () => {
            throw new Error("gateway down")
        },
    )
    await fallbackTool.execute(
        {
            topic: "Fallback batch",
            content: [{ messageId: "m0002", topic: "Note", summary: "SESSION FALLBACK TEXT" }],
        },
        messageToolCtx(fallbackSession, "msg-compress-external-message-fallback"),
    )
    const fallbackBlock = Array.from(fallbackState.prune.messages.blocksById.values())[0]
    assert.match(fallbackBlock?.summary || "", /SESSION FALLBACK TEXT/)
})

test("compress message fails atomically when the summarizer fails without a fallback", async () => {
    const sessionID = `ses_message_external_atomic_${Date.now()}`
    const state = createSessionState()
    // Simulate the already-initialized session of the real flow, where a
    // manual trigger set compress-pending during a message transform.
    state.sessionId = sessionID
    state.manualMode = "compress-pending"
    const tool = externalMessageTool(state, buildMessages(sessionID), async () => {
        throw new Error("gateway down")
    })

    await assert.rejects(
        tool.execute(
            { topic: "Atomic batch", content: [{ messageId: "m0002", topic: "Note" }] },
            messageToolCtx(sessionID, "msg-compress-external-message-atomic"),
        ),
        /litellm\/nemotron.*gateway down/,
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
    assert.equal(state.manualMode, "compress-pending")
})

test("compress message protected user messages are skipped without calling the summarizer", async () => {
    const sessionID = `ses_message_external_protected_${Date.now()}`
    const state = createSessionState()
    let calls = 0
    const tool = externalMessageTool(
        state,
        buildMessages(sessionID),
        async () => {
            calls++
            return "EXTERNAL UNPROTECTED"
        },
        (config) => {
            config.compress.protectUserMessages = true
        },
    )

    const result = await tool.execute(
        {
            topic: "Protected batch",
            content: [
                { messageId: "m0001", topic: "User note" },
                { messageId: "m0002", topic: "Code path note" },
            ],
        },
        messageToolCtx(sessionID, "msg-compress-external-message-protected"),
    )

    assert.match(String(result), /Compressed 1 message/)
    assert.equal(calls, 1)
    assert.equal(state.prune.messages.blocksById.size, 1)
})

test("compress message tool advertises external summarizer mode only when enabled", () => {
    const enabled = externalMessageTool(createSessionState(), [], async () => "x")
    assert.match(enabled.description, /EXTERNAL SUMMARIZER ACTIVE/)

    const disabled = externalMessageTool(createSessionState(), [], undefined)
    assert.doesNotMatch(disabled.description, /EXTERNAL SUMMARIZER ACTIVE/)
})

test("external message blocks record summarizer provenance", async () => {
    const sessionID = `ses_message_external_provenance_${Date.now()}`
    const state = createSessionState()
    const tool = externalMessageTool(state, buildMessages(sessionID), async () => "PROVENANCE TEXT")

    await tool.execute(
        { topic: "Provenance", content: [{ messageId: "m0002", topic: "Note" }] },
        messageToolCtx(sessionID, "msg-compress-message-provenance"),
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.equal(block?.summarizerModel, "litellm/nemotron")
})
