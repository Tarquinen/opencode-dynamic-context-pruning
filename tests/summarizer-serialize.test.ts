import assert from "node:assert/strict"
import test from "node:test"
import {
    generateExternalSummary,
    serializeSelection,
    SummarizerTooLargeError,
} from "../lib/compress/summarizer"
import { buildSummarizerPrompt } from "../lib/prompts/summarizer"
import { buildSearchContext } from "../lib/compress/search"
import { history } from "../lib/v2/messages"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"
import type { SelectionResolution, ToolContext } from "../lib/compress/types"
import { Logger } from "../lib/logger"

const SESSION = "ses_serializer"

function message(id: string, role: string, parts: unknown[]): WithParts {
    return {
        info: { id, role, sessionID: SESSION, time: { created: 1 } } as WithParts["info"],
        parts: parts as WithParts["parts"],
    }
}

function textPart(id: string, text: string, extra: Record<string, unknown> = {}) {
    return { id, sessionID: SESSION, messageID: "", type: "text", text, ...extra }
}

function toolPart(id: string, callID: string, tool: string, state: Record<string, unknown>) {
    return { id, sessionID: SESSION, messageID: "", type: "tool", callID, tool, state }
}

function selectionFor(messageIds: string[]): SelectionResolution {
    return {
        startReference: { kind: "message", rawIndex: 0, messageId: messageIds[0] },
        endReference: {
            kind: "message",
            rawIndex: messageIds.length - 1,
            messageId: messageIds[messageIds.length - 1],
        },
        messageIds,
        messageTokenById: new Map(),
        toolIds: [],
        requiredBlockIds: [],
    }
}

function buildState(): SessionState {
    return createSessionState()
}

test("serializer renders roles, text, and completed tool input/output", () => {
    const state = buildState()
    const messages = [
        message("m1", "user", [textPart("p1", "Fix the login bug")]),
        message("m2", "assistant", [
            textPart("p2", "Looking into it"),
            toolPart("p3", "call-1", "read", {
                status: "completed",
                input: { filePath: "src/auth.ts" },
                output: "export const ttl = 300",
            }),
        ]),
    ]
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(["m1", "m2"]),
        state,
    )
    assert.match(transcript, /User:/)
    assert.match(transcript, /Fix the login bug/)
    assert.match(transcript, /Assistant:/)
    assert.match(transcript, /Tool: read/)
    assert.match(transcript, /src\/auth\.ts/)
    assert.match(transcript, /export const ttl = 300/)
})

test("serializer skips reasoning, step parts, ignored messages, and errored output keeps error", () => {
    const state = buildState()
    const messages = [
        message("m1", "user", [textPart("p1", "DCP notification noise", { ignored: true })]),
        message("m2", "assistant", [
            { id: "p2", sessionID: SESSION, messageID: "", type: "step-start" },
            {
                id: "p3",
                sessionID: SESSION,
                messageID: "",
                type: "reasoning",
                text: "secret chain",
            },
            textPart("p4", "Visible answer"),
            toolPart("p5", "call-err", "bash", {
                status: "error",
                input: { command: "boom" },
                error: "exit code 1",
            }),
            { id: "p6", sessionID: SESSION, messageID: "", type: "step-finish" },
        ]),
    ]
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(["m1", "m2"]),
        state,
    )
    assert.ok(!transcript.includes("DCP notification noise"))
    assert.ok(!transcript.includes("secret chain"))
    assert.match(transcript, /Visible answer/)
    assert.match(transcript, /exit code 1/)
})

test("serializer shrinks pruned tool outputs to the prune placeholder", () => {
    const state = buildState()
    state.prune.tools.set("call-1", 123)
    const messages = [
        message("m1", "assistant", [
            toolPart("p1", "call-1", "read", {
                status: "completed",
                input: { filePath: "big.log" },
                output: "HUGE PRUNED OUTPUT",
            }),
        ]),
    ]
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(["m1"]),
        state,
    )
    assert.ok(!transcript.includes("HUGE PRUNED OUTPUT"))
    assert.match(transcript, /\[Output removed to save context/)
})

test("serializer marks compressed spans once and omits their raw content", () => {
    const state = buildState()
    for (const id of ["m2", "m3"]) {
        state.prune.messages.byMessageId.set(id, {
            tokenCount: 10,
            allBlockIds: [1],
            activeBlockIds: [1],
        })
    }
    const messages = [
        message("m1", "user", [textPart("p1", "Before")]),
        message("m2", "assistant", [textPart("p2", "RAW COMPRESSED ONE")]),
        message("m3", "assistant", [textPart("p3", "RAW COMPRESSED TWO")]),
        message("m4", "user", [textPart("p4", "After")]),
    ]
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(["m1", "m2", "m3", "m4"]),
        state,
    )
    assert.ok(!transcript.includes("RAW COMPRESSED"))
    assert.equal(transcript.match(/previously compressed section omitted/g)?.length, 1)
    assert.match(transcript, /Before/)
    assert.match(transcript, /After/)
})

test("serializer returns empty when nothing is summarizable", () => {
    const state = buildState()
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    const messages = [message("m1", "assistant", [textPart("p1", "already compressed")])]
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(["m1"]),
        state,
    )
    assert.equal(transcript, "")
})

test("serializer works on V2 history() projections", () => {
    const state = createSessionState("compact")
    const session = {
        id: SESSION,
        agent: "build",
        model: { id: "qwen4", providerID: "litellm" },
    } as Parameters<typeof history>[1]
    const entries = [
        { id: "u1", type: "user", text: "V2 user asks", time: { created: 1 } },
        {
            id: "a1",
            type: "assistant",
            time: { created: 2 },
            agent: "build",
            model: { id: "qwen4", providerID: "litellm" },
            content: [
                { type: "reasoning", text: "v2 reasoning" },
                { type: "text", text: "V2 assistant answers" },
                {
                    type: "tool",
                    id: "call-v2",
                    name: "read",
                    state: {
                        status: "completed",
                        input: { path: "v2.txt" },
                        content: [{ type: "text", text: "v2 tool output" }],
                    },
                },
            ],
        },
    ] as unknown as Parameters<typeof history>[0]
    const messages = history(entries, session)
    const transcript = serializeSelection(
        buildSearchContext(state, messages),
        selectionFor(messages.map((m) => m.info.id)),
        state,
    )
    assert.match(transcript, /V2 user asks/)
    assert.match(transcript, /V2 assistant answers/)
    assert.match(transcript, /v2 tool output/)
    assert.ok(!transcript.includes("v2 reasoning"))
})

test("summarizer prompt carries topic and transcript without boundary instructions", () => {
    const prompt = buildSummarizerPrompt({
        mode: "range",
        topic: "auth fix",
        transcript: "User: hi",
    })
    assert.match(prompt, /auth fix/)
    assert.match(prompt, /User: hi/)
    assert.ok(!/startId|endId|\(bN\)|@b1@|mNNNN/.test(prompt))
})

function buildCtx(
    summarize: ToolContext["summarize"],
    state: SessionState,
    extra: Partial<ToolContext> = {},
): ToolContext {
    return {
        client: {},
        state,
        logger: new Logger(false),
        config: {
            compress: { summarizerModel: "litellm/nemotron", summarizerTimeoutMs: 5000 },
        } as ToolContext["config"],
        prompts: {} as ToolContext["prompts"],
        summarize,
        ...extra,
    }
}

test("generateExternalSummary returns cleaned external text", async () => {
    const state = buildState()
    const messages = [message("m1", "user", [textPart("p1", "Hello summarizer")])]
    const ctx = buildCtx(async ({ prompt }) => {
        assert.match(prompt, /Hello summarizer/)
        return "  Clean summary (b2) with @b3@ tokens  "
    }, state)
    const summary = await generateExternalSummary(
        ctx,
        selectionFor(["m1"]),
        buildSearchContext(state, messages),
        { topic: "greeting", mode: "range" },
    )
    assert.equal(summary, "Clean summary  with  tokens")
})

test("generateExternalSummary returns empty for range mode with no new content", async () => {
    const state = buildState()
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    const messages = [message("m1", "assistant", [textPart("p1", "old")])]
    let called = false
    const ctx = buildCtx(async () => {
        called = true
        return "should not happen"
    }, state)
    const summary = await generateExternalSummary(
        ctx,
        selectionFor(["m1"]),
        buildSearchContext(state, messages),
        { topic: "again", mode: "range" },
    )
    assert.equal(summary, "")
    assert.equal(called, false)
})

test("generateExternalSummary rejects empty message-mode content and failures", async () => {
    const state = buildState()
    const messages = [
        message("m1", "assistant", [
            { id: "p1", sessionID: SESSION, messageID: "", type: "step-start" },
        ]),
    ]
    const search = buildSearchContext(state, messages)
    await assert.rejects(
        generateExternalSummary(
            buildCtx(async () => "x", state),
            selectionFor(["m1"]),
            search,
            {
                topic: "empty",
                mode: "message",
            },
        ),
        /no summarizable content/i,
    )

    const real = [message("m2", "user", [textPart("p2", "real content")])]
    await assert.rejects(
        generateExternalSummary(
            buildCtx(async () => {
                throw new Error("gateway down")
            }, state),
            selectionFor(["m2"]),
            buildSearchContext(state, real),
            { topic: "t", mode: "message" },
        ),
        /litellm\/nemotron.*gateway down/,
    )
    await assert.rejects(
        generateExternalSummary(
            buildCtx(async () => "   ", state),
            selectionFor(["m2"]),
            buildSearchContext(state, real),
            {
                topic: "t",
                mode: "range",
            },
        ),
        /empty/,
    )
})

test("generateExternalSummary enforces the summarizer input budget", async () => {
    const state = buildState()
    const filler =
        "The deployment completed with three warnings about stale caches and latency budgets. ".repeat(
            500,
        )
    const messages = [message("m1", "user", [textPart("p1", filler)])]
    const ctx = buildCtx(async () => "unused", state, { summarizerContextLimit: 10000 })
    await assert.rejects(
        generateExternalSummary(ctx, selectionFor(["m1"]), buildSearchContext(state, messages), {
            topic: "big",
            mode: "range",
        }),
        (error: unknown) => {
            assert.ok(error instanceof SummarizerTooLargeError)
            assert.match((error as Error).message, /too large.*split/i)
            return true
        },
    )
})
