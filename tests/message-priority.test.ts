import assert from "node:assert/strict"
import test from "node:test"
import type { PluginConfig } from "../lib/config"
import { createTextCompleteHandler } from "../lib/hooks"
import { Logger } from "../lib/logger"
import { assignMessageRefs } from "../lib/message-ids"
import { injectMessageIds } from "../lib/messages/inject/inject"
import { applyAnchoredNudges } from "../lib/messages/inject/utils"
import { prune } from "../lib/messages/prune"
import { buildPriorityMap } from "../lib/messages/priority"
import { stripHallucinations, stripHallucinationsFromString } from "../lib/messages/utils"
import { createSessionState, type WithParts } from "../lib/state"

function buildConfig(mode: "message" | "range" = "message"): PluginConfig {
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
            mode,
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

function buildMessage(
    id: string,
    role: "user" | "assistant",
    sessionID: string,
    text: string,
    created: number,
): WithParts {
    const info =
        role === "user"
            ? {
                  id,
                  role,
                  sessionID,
                  agent: "assistant",
                  model: {
                      providerID: "anthropic",
                      modelID: "claude-test",
                  },
                  time: { created },
              }
            : {
                  id,
                  role,
                  sessionID,
                  agent: "assistant",
                  time: { created },
              }

    return {
        info: info as WithParts["info"],
        parts: [textPart(id, sessionID, `${id}-part`, text)],
    }
}

function repeatedWord(word: string, count: number): string {
    return Array.from({ length: count }, () => word).join(" ")
}

test("injectMessageIds injects ID into every tool output for assistant messages", () => {
    const sessionID = "ses_message_priority_tags"
    const messages: WithParts[] = [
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
                    "msg-user-1-part-1",
                    repeatedWord("investigate", 6000),
                ),
                textPart("msg-user-1", sessionID, "msg-user-1-part-2", "Trailing note."),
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
            parts: [
                textPart(
                    "msg-assistant-1",
                    sessionID,
                    "msg-assistant-1-part-1",
                    "Short follow-up note.",
                ),
                toolPart("msg-assistant-1", sessionID, "call-task-1", "task", "task output body"),
                textPart(
                    "msg-assistant-1",
                    sessionID,
                    "msg-assistant-1-part-2",
                    "Second text chunk.",
                ),
                toolPart(
                    "msg-assistant-1",
                    sessionID,
                    "call-task-2",
                    "bash",
                    "second tool output body",
                ),
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig()

    assignMessageRefs(state, messages)
    const compressionPriorities = buildPriorityMap(config, state, messages)

    injectMessageIds(state, config, messages, compressionPriorities)

    assert.equal(messages[0]?.parts.length, 2)
    assert.equal(messages[1]?.parts.length, 4)

    const userTextOne = messages[0]?.parts[0]
    const userTextTwo = messages[0]?.parts[1]
    const assistantTextOne = messages[1]?.parts[0]
    const assistantToolOne = messages[1]?.parts[1]
    const assistantTextTwo = messages[1]?.parts[2]
    const assistantToolTwo = messages[1]?.parts[3]

    assert.equal(userTextOne?.type, "text")
    assert.equal(userTextTwo?.type, "text")
    assert.equal(assistantTextOne?.type, "text")
    assert.equal(assistantToolOne?.type, "tool")
    assert.equal(assistantTextTwo?.type, "text")
    assert.equal(assistantToolTwo?.type, "tool")
    // User messages: still injected into all text parts
    assert.match(
        (userTextOne as any).text,
        /\n\n<dcp-message-id priority="high">m0001<\/dcp-message-id>/,
    )
    assert.match(
        (userTextTwo as any).text,
        /\n\n<dcp-message-id priority="high">m0001<\/dcp-message-id>/,
    )
    // Assistant messages: ID injected into every tool output
    assert.doesNotMatch((assistantTextOne as any).text, /dcp-message-id/)
    assert.match((assistantToolOne as any).state.output, /m0002<\/dcp-message-id>/)
    assert.doesNotMatch((assistantTextTwo as any).text, /dcp-message-id/)
    assert.match((assistantToolTwo as any).state.output, /m0002<\/dcp-message-id>/)
})

test("injectMessageIds marks every protected user text part as BLOCKED in message mode", () => {
    const sessionID = "ses_message_blocked_user_tags"
    const messages: WithParts[] = [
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
                    "msg-user-1-part-1",
                    repeatedWord("investigate", 6000),
                ),
                textPart("msg-user-1", sessionID, "msg-user-1-part-2", "Trailing note."),
            ],
        },
        buildMessage("msg-assistant-1", "assistant", sessionID, "Short follow-up note.", 2),
    ]
    const state = createSessionState()
    const config = buildConfig()
    config.compress.protectUserMessages = true

    assignMessageRefs(state, messages)
    const compressionPriorities = buildPriorityMap(config, state, messages)

    injectMessageIds(state, config, messages, compressionPriorities)

    const userTextOne = messages[0]?.parts[0]
    const userTextTwo = messages[0]?.parts[1]
    const assistantText = messages[1]?.parts[0]

    assert.equal(userTextOne?.type, "text")
    assert.equal(userTextTwo?.type, "text")
    assert.equal(assistantText?.type, "text")
    assert.match((userTextOne as any).text, /\n\n<dcp-message-id>BLOCKED<\/dcp-message-id>/)
    assert.match((userTextTwo as any).text, /\n\n<dcp-message-id>BLOCKED<\/dcp-message-id>/)
    assert.doesNotMatch((userTextOne as any).text, /priority=/)
    assert.doesNotMatch((userTextTwo as any).text, /priority=/)
    assert.match(
        (assistantText as any).text,
        /\n\n<dcp-message-id priority="low">m0002<\/dcp-message-id>/,
    )
})

test("injectMessageIds injects ID into every tool output in range mode", () => {
    const sessionID = "ses_range_message_id_tags"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("investigate", 6000), 1),
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "msg-assistant-1-part-1", "First chunk."),
                toolPart("msg-assistant-1", sessionID, "call-task-range-1", "task", "first output"),
                textPart("msg-assistant-1", sessionID, "msg-assistant-1-part-2", "Second chunk."),
                toolPart(
                    "msg-assistant-1",
                    sessionID,
                    "call-task-range-2",
                    "bash",
                    "second output",
                ),
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    injectMessageIds(state, config, messages)

    const assistantTextOne = messages[1]?.parts[0]
    const assistantToolOne = messages[1]?.parts[1]
    const assistantTextTwo = messages[1]?.parts[2]
    const assistantToolTwo = messages[1]?.parts[3]

    // Every tool output gets the ID
    assert.doesNotMatch((assistantTextOne as any).text, /dcp-message-id/)
    assert.match((assistantToolOne as any).state.output, /m0002<\/dcp-message-id>/)
    assert.doesNotMatch((assistantTextTwo as any).text, /dcp-message-id/)
    assert.match((assistantToolTwo as any).state.output, /m0002<\/dcp-message-id>/)
})

test("message mode marks compress tool messages as high priority even when short", () => {
    const sessionID = "ses_message_compress_high_priority"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Please compress this chunk.", 1),
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "msg-assistant-1-part-1", "Done."),
                toolPart(
                    "msg-assistant-1",
                    sessionID,
                    "call-compress-1",
                    "compress",
                    "[Compressed conversation section]",
                ),
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig()

    assignMessageRefs(state, messages)
    const compressionPriorities = buildPriorityMap(config, state, messages)

    assert.equal(compressionPriorities.get("msg-assistant-1")?.priority, "high")

    injectMessageIds(state, config, messages, compressionPriorities)

    const assistantText = messages[1]?.parts[0]
    const assistantTool = messages[1]?.parts[1]

    // ID injected into tool output, not the text part
    assert.doesNotMatch((assistantText as any).text, /dcp-message-id/)
    assert.match((assistantTool as any).state.output, /m0002<\/dcp-message-id>/)
    assert.match(
        (assistantTool as any).state.output,
        /<dcp-message-id priority="high">m0002<\/dcp-message-id>/,
    )
})

test("message-mode nudges go to the system prompt with static priority guidance", () => {
    const sessionID = "ses_message_priority_nudges"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("alpha", 6000), 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, repeatedWord("beta", 6000), 2),
        buildMessage("msg-user-2", "user", sessionID, repeatedWord("gamma", 6000), 3),
        buildMessage("msg-assistant-2", "assistant", sessionID, repeatedWord("delta", 6000), 4),
    ]
    const state = createSessionState()
    const config = buildConfig()

    assignMessageRefs(state, messages)
    state.prune.messages.byMessageId.set("msg-assistant-1", {
        tokenCount: 999,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.nudges.contextLimitAnchors.add("msg-user-2")

    const compressionPriorities = buildPriorityMap(config, state, messages)

    applyAnchoredNudges(
        state,
        config,
        messages,
        {
            system: "",
            compressRange: "",
            compressMessage: "",
            contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
            turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
            iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
        },
        compressionPriorities,
    )

    assert.doesNotMatch(JSON.stringify(messages), /dcp-system-reminder/)

    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.match(systemPromptNudge, /<dcp-system-reminder>Base context nudge/)
    assert.match(systemPromptNudge, /Message priority context:/)
    assert.match(systemPromptNudge, /priority="high"/)
    assert.doesNotMatch(systemPromptNudge, /m000[1-4]/)
})

test("message-mode nudges keep priority guidance free of message IDs", () => {
    const sessionID = "ses_message_blocked_priority_nudges"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("alpha", 6000), 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, repeatedWord("beta", 6000), 2),
        buildMessage("msg-user-2", "user", sessionID, repeatedWord("gamma", 6000), 3),
    ]
    const state = createSessionState()
    const config = buildConfig()
    config.compress.protectUserMessages = true

    assignMessageRefs(state, messages)
    state.nudges.contextLimitAnchors.add("msg-user-2")

    const compressionPriorities = buildPriorityMap(config, state, messages)

    applyAnchoredNudges(
        state,
        config,
        messages,
        {
            system: "",
            compressRange: "",
            compressMessage: "",
            contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
            turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
            iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
        },
        compressionPriorities,
    )

    assert.equal(messages[2]?.parts.length, 1)
    assert.doesNotMatch(JSON.stringify(messages), /dcp-system-reminder/)

    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.match(systemPromptNudge, /Message priority context:/)
    assert.match(systemPromptNudge, /priority="high"/)
    assert.doesNotMatch(systemPromptNudge, /m000[12]/)
})

test("message-mode nudges collapse to one stable guidance block for multiple anchors", () => {
    const sessionID = "ses_message_priority_multi_anchor"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("alpha", 6000), 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, repeatedWord("beta", 6000), 2),
        buildMessage("msg-user-2", "user", sessionID, repeatedWord("gamma", 6000), 3),
    ]
    const state = createSessionState()
    const config = buildConfig()

    assignMessageRefs(state, messages)
    state.prune.messages.byMessageId.set("msg-assistant-1", {
        tokenCount: 999,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.nudges.contextLimitAnchors.add("msg-user-1")
    state.nudges.contextLimitAnchors.add("msg-user-2")

    const compressionPriorities = buildPriorityMap(config, state, messages)
    applyAnchoredNudges(
        state,
        config,
        messages,
        {
            system: "",
            compressRange: "",
            compressMessage: "",
            contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
            turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
            iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
        },
        compressionPriorities,
    )

    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.equal(systemPromptNudge.match(/Message priority context:/g)?.length, 1)
    assert.doesNotMatch(systemPromptNudge, /m000[1-4]/)
})

test("message-mode nudges describe compact priority labels in compact format", () => {
    const sessionID = "ses_message_priority_compact_nudge"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("alpha", 6000), 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, repeatedWord("beta", 6000), 2),
        buildMessage("msg-user-2", "user", sessionID, repeatedWord("gamma", 6000), 3),
    ]
    const state = createSessionState("compact")
    const config = buildConfig()

    assignMessageRefs(state, messages)
    state.prune.messages.byMessageId.set("msg-assistant-1", {
        tokenCount: 999,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.nudges.contextLimitAnchors.add("msg-user-2")

    const compressionPriorities = buildPriorityMap(config, state, messages)
    applyAnchoredNudges(
        state,
        config,
        messages,
        {
            system: "",
            compressRange: "",
            compressMessage: "",
            contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
            turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
            iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
        },
        compressionPriorities,
    )

    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.match(systemPromptNudge, /Messages whose ID shows the \[high\] label/)
    assert.doesNotMatch(systemPromptNudge, /dcp-message-id/)
})

test("range-mode nudges go to the system prompt and leave tool parts untouched", () => {
    const sessionID = "ses_range_nudge_injection"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, repeatedWord("alpha", 6000), 1),
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "msg-assistant-1-part", "Working summary."),
                toolPart("msg-assistant-1", sessionID, "call-task-2", "task", "task output body"),
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    state.prune.messages.activeBlockIds.add(7)
    state.nudges.contextLimitAnchors.add("msg-assistant-1")

    applyAnchoredNudges(state, config, messages, {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
        turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
        iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
    })

    assert.equal(messages[1]?.parts.length, 2)

    const originalText = messages[1]?.parts[0]
    const toolOutput = messages[1]?.parts[1]
    assert.equal(originalText?.type, "text")
    assert.equal((originalText as any).text, "Working summary.")
    assert.equal(toolOutput?.type, "tool")
    assert.doesNotMatch(JSON.stringify(messages), /dcp-system-reminder/)

    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.match(systemPromptNudge, /<dcp-system-reminder>Base context nudge/)
    assert.match(systemPromptNudge, /Compressed block context:/)
    assert.match(systemPromptNudge, /Active compressed blocks in this session: 1 \(b7\)/)
    assert.equal((toolOutput as any).state.output, "task output body")
})

test("range-mode nudges appear once in the system prompt for assistant messages with multiple text parts", () => {
    const sessionID = "ses_range_nudge_multi_text"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "assistant-text-1", "First chunk."),
                textPart("msg-assistant-1", sessionID, "assistant-text-2", "Second chunk."),
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    state.nudges.contextLimitAnchors.add("msg-assistant-1")

    applyAnchoredNudges(state, config, messages, {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
        turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
        iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
    })

    assert.doesNotMatch(JSON.stringify(messages), /Base context nudge/)
    assert.equal((messages[1]?.parts[0] as any).text, "First chunk.")
    assert.equal((messages[1]?.parts[1] as any).text, "Second chunk.")
    const systemPromptNudge = state.systemPromptNudge?.text ?? ""
    assert.equal(systemPromptNudge.match(/Base context nudge/g)?.length, 1)
})

test("range-mode nudges skip empty assistant messages to avoid prefill (issue #463)", () => {
    // Empty assistant turns remain untouched; the nudge is delivered in the system prompt.
    const sessionID = "ses_range_nudge_empty_assistant"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-empty",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    state.nudges.contextLimitAnchors.add("msg-assistant-empty")

    applyAnchoredNudges(state, config, messages, {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
        turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
        iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
    })

    assert.equal(messages[1]?.parts.length, 0)
    assert.match(state.systemPromptNudge?.text ?? "", /Base context nudge/)
})

test("range-mode nudges skip assistant with only pending tool parts (issue #463)", () => {
    const sessionID = "ses_range_nudge_pending_tool"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-pending",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                {
                    id: "pending-tool-part",
                    messageID: "msg-assistant-pending",
                    sessionID,
                    type: "tool" as const,
                    tool: "bash",
                    callID: "call-pending-1",
                    state: {
                        status: "pending" as const,
                        input: { command: "ls" },
                    },
                } as any,
            ],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    state.nudges.contextLimitAnchors.add("msg-assistant-pending")

    applyAnchoredNudges(state, config, messages, {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: "<dcp-system-reminder>Base context nudge</dcp-system-reminder>",
        turnNudge: "<dcp-system-reminder>Base turn nudge</dcp-system-reminder>",
        iterationNudge: "<dcp-system-reminder>Base iteration nudge</dcp-system-reminder>",
    })

    assert.equal(messages[1]?.parts.length, 1)
    assert.equal(messages[1]?.parts[0]?.type, "tool")
    assert.doesNotMatch(JSON.stringify(messages), /Base context nudge/)
    assert.match(state.systemPromptNudge?.text ?? "", /Base context nudge/)
})

test("range-mode nudges skip assistant messages with only empty text parts (issue #463)", () => {
    const sessionID = "ses_range_nudge_empty_text"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-empty-text",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-empty-text", sessionID, "empty-text-part", "")],
        },
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    state.nudges.contextLimitAnchors.add("msg-assistant-empty-text")

    applyAnchoredNudges(state, config, messages, {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: "",
        turnNudge: "",
        iterationNudge: "",
    })

    // Empty text parts and empty nudges leave both messages and system prompt untouched
    assert.equal(messages[1]?.parts.length, 1)
    assert.equal((messages[1]?.parts[0] as any).text, "")
    assert.equal(state.systemPromptNudge, null)
})

test("message-mode rendered compressed summaries mark block IDs as BLOCKED", () => {
    const sessionID = "ses_message_blocked_blocks"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Original request", 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, "Follow-up", 2),
    ]
    const state = createSessionState()
    const config = buildConfig("message")
    const logger = new Logger(false)

    state.prune.messages.byMessageId.set("msg-user-1", {
        tokenCount: 20,
        allBlockIds: [7],
        activeBlockIds: [7],
    })
    state.prune.messages.blocksById.set(7, {
        blockId: 7,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        mode: "range",
        topic: "Earlier notes",
        batchTopic: "Earlier notes",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "msg-user-1",
        compressMessageId: "msg-origin",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["msg-user-1"],
        directToolIds: [],
        effectiveMessageIds: ["msg-user-1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary:
            "[Compressed conversation section]\nEarlier summary\n\n<dcp-message-id>b7</dcp-message-id>",
    })
    state.prune.messages.activeBlockIds.add(7)
    state.prune.messages.activeByAnchorMessageId.set("msg-user-1", 7)

    prune(state, logger, config, messages)

    const summaryText = (messages[0]?.parts[0] as any)?.text || ""
    assert.match(summaryText, /<dcp-message-id>BLOCKED<\/dcp-message-id>/)
    assert.doesNotMatch(summaryText, /<dcp-message-id>b7<\/dcp-message-id>/)
})

test("range-mode rendered compressed summaries keep block IDs", () => {
    const sessionID = "ses_range_visible_blocks"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Original request", 1),
        buildMessage("msg-assistant-1", "assistant", sessionID, "Follow-up", 2),
    ]
    const state = createSessionState()
    const config = buildConfig("range")
    const logger = new Logger(false)

    state.prune.messages.byMessageId.set("msg-user-1", {
        tokenCount: 20,
        allBlockIds: [7],
        activeBlockIds: [7],
    })
    state.prune.messages.blocksById.set(7, {
        blockId: 7,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        mode: "range",
        topic: "Earlier notes",
        batchTopic: "Earlier notes",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "msg-user-1",
        compressMessageId: "msg-origin",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["msg-user-1"],
        directToolIds: [],
        effectiveMessageIds: ["msg-user-1"],
        effectiveToolIds: [],
        createdAt: 1,
        summary:
            "[Compressed conversation section]\nEarlier summary\n\n<dcp-message-id>b7</dcp-message-id>",
    })
    state.prune.messages.activeBlockIds.add(7)
    state.prune.messages.activeByAnchorMessageId.set("msg-user-1", 7)

    prune(state, logger, config, messages)

    const summaryText = (messages[0]?.parts[0] as any)?.text || ""
    assert.match(summaryText, /<dcp-message-id>b7<\/dcp-message-id>/)
    assert.doesNotMatch(summaryText, /<dcp-message-id>BLOCKED<\/dcp-message-id>/)
})

test("hallucination stripping removes all dcp-prefixed XML tags including variants", async () => {
    const text =
        "alpha" +
        '<dcp-message-id priority="low">m0008</dcp-message-id>' +
        '<dcp-message-id-extra priority="high">m0008</dcp-message-id-extra>' +
        "<dcp-system-reminder>strip this</dcp-system-reminder>" +
        "<dcp-system-reminder-extra>strip this too</dcp-system-reminder-extra>" +
        "omega"

    assert.equal(stripHallucinationsFromString(text), "alphaomega")

    const handler = createTextCompleteHandler()
    const output = { text }
    await handler({ sessionID: "session", messageID: "message", partID: "part" }, output)
    assert.equal(output.text, "alphaomega")
})

test("hallucination stripping removes colon and underscore dcp tag variants", async () => {
    assert.equal(stripHallucinationsFromString("beforeafter"), "beforeafter")
    assert.equal(stripHallucinationsFromString("startend"), "startend")
})

test("hallucination stripping removes orphan opening tags", async () => {
    assert.equal(
        stripHallucinationsFromString("narration\n\n<dcp:function_calls>\n\n"),
        "narration\n\n\n\n",
    )
    assert.equal(stripHallucinationsFromString('text <dcp:invoke name="edit"> more'), "text  more")
})

test("hallucination stripping removes orphan closing tags", async () => {
    assert.equal(stripHallucinationsFromString("text</dcp:function_calls> more"), "text more")
    assert.equal(stripHallucinationsFromString("before</dcp-message-id>after"), "beforeafter")
})

test("hallucination stripping handles nested dcp tags", async () => {
    assert.equal(
        stripHallucinationsFromString(
            'before<dcp:function_calls>\n<dcp:invoke name="edit">content</dcp:invoke>\n</dcp:function_calls>after',
        ),
        "before\nafter",
    )
})

test("hallucination stripping handles mixed paired and orphan tags", async () => {
    assert.equal(
        stripHallucinationsFromString(
            'text\n<dcp-message-id priority="low">m0045</dcp-message-id>\n<dcp:function_calls>\n',
        ),
        "text\n\n\n",
    )
})

test("hallucination stripping does not affect non-dcp tags", async () => {
    assert.equal(
        stripHallucinationsFromString("<div>hello</div> <system-reminder>keep</system-reminder>"),
        "<div>hello</div> <system-reminder>keep</system-reminder>",
    )
})

test("hallucination stripping preserves content when dcp-message-id is mentioned in text (issue #556)", () => {
    const input =
        "The tag called `<dcp-message-id>` is used to track messages. " +
        "This text should survive.\n\n" +
        "<dcp-message-id>m0369</dcp-message-id>"

    assert.equal(
        stripHallucinationsFromString(input),
        "The tag called `` is used to track messages. This text should survive.\n\n",
    )
})

test("hallucination stripping handles priority on injected message-id suffixes", () => {
    const input =
        "The tag called `<dcp-message-id>` is used to track messages. " +
        "This text should survive.\n\n" +
        '<dcp-message-id priority="low">m0370</dcp-message-id>'

    assert.equal(
        stripHallucinationsFromString(input),
        "The tag called `` is used to track messages. This text should survive.\n\n",
    )
})

test("hallucination stripping removes trailing mXXXX</parameter> artifact (issue #555)", () => {
    assert.equal(
        stripHallucinationsFromString("Total: maybe 20 lines changed.\n\nm0340</parameter>\n\n"),
        "Total: maybe 20 lines changed.\n\n",
    )
})

test("hallucination stripping keeps dcp tags in tool output (issue #657)", () => {
    const sessionID = "ses_tool_output_tags"
    const output = "AAA\n\n<dcp-system-reminder>\nHELLO-INSIDE\n</dcp-system-reminder>\n\nZZZ"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "cat /tmp/t.txt", 1),
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [toolPart("msg-assistant-1", sessionID, "call-1", "bash", output)],
        },
    ]

    stripHallucinations(messages)

    assert.equal((messages[1]?.parts[0] as any).state.output, output)
})

test("injectMessageIds skips empty assistant messages to avoid prefill (issue #463)", () => {
    const sessionID = "ses_empty_assistant"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-empty",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [],
        },
        buildMessage("msg-user-2", "user", sessionID, "continue", 3),
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    injectMessageIds(state, config, messages)

    const emptyAssistant = messages[1]!
    assert.equal(emptyAssistant.parts.length, 0, "empty assistant should get no synthetic parts")
})

test("injectMessageIds skips assistant with only pending tool parts (issue #463)", () => {
    const sessionID = "ses_pending_tool_assistant"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-pending",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                {
                    id: "pending-tool-part",
                    messageID: "msg-assistant-pending",
                    sessionID,
                    type: "tool" as const,
                    tool: "bash",
                    callID: "call-pending-1",
                    state: {
                        status: "pending" as const,
                        input: { command: "ls" },
                    },
                } as any,
            ],
        },
        buildMessage("msg-user-2", "user", sessionID, "continue", 3),
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    injectMessageIds(state, config, messages)

    const pendingAssistant = messages[1]!
    assert.equal(
        pendingAssistant.parts.length,
        1,
        "assistant with only pending tools should not get a synthetic text part",
    )
    assert.equal(pendingAssistant.parts[0]!.type, "tool")
})

test("injectMessageIds skips assistant with empty text part (issue #463)", () => {
    const sessionID = "ses_empty_text_assistant"
    const messages: WithParts[] = [
        buildMessage("msg-user-1", "user", sessionID, "Hello", 1),
        {
            info: {
                id: "msg-assistant-empty-text",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-empty-text", sessionID, "empty-text-part", "")],
        },
        buildMessage("msg-user-2", "user", sessionID, "continue", 3),
    ]
    const state = createSessionState()
    const config = buildConfig("range")

    assignMessageRefs(state, messages)
    injectMessageIds(state, config, messages)

    const emptyTextAssistant = messages[1]!
    assert.equal(emptyTextAssistant.parts.length, 1, "should not add a synthetic part")
    assert.equal(
        (emptyTextAssistant.parts[0] as any).text,
        "",
        "empty text part should remain untouched",
    )
})
