import assert from "node:assert/strict"
import test from "node:test"
import type { SessionState, CompressionBlock } from "../lib/state"
import { createSessionState } from "../lib/state"
import { installV1WireTransform, isWireTransformNeeded } from "../lib/v1-wire"

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
    return {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 5,
        durationMs: 0,
        topic: "t",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "a",
        compressMessageId: "c",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        protectedToolCallIds: [],
        createdAt: 0,
        summary: "SUMMARY",
        ...overrides,
    }
}

// The wire wrapper is process-global and installed once. Tests drive it through
// a mutable current-state holder and a per-test fetch spy.
const holder: { state: SessionState } = { state: createSessionState() }
const originalFetch = globalThis.fetch
const calls: Array<{ url: string; init: any }> = []
globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ url: typeof input === "string" ? input : input.toString(), init })
    return new Response("{}")
}) as typeof fetch
installV1WireTransform(() => holder.state)
test.after(() => {
    globalThis.fetch = originalFetch
})

function useState(state: SessionState = createSessionState()) {
    holder.state = state
    calls.length = 0
    return state
}

function post(body: unknown) {
    return { method: "POST", body: JSON.stringify(body) }
}

test("wire transform leaves non-LLM JSON POST bodies byte-identical", async () => {
    useState()
    const init = post({ messages: [{ role: "user", content: "hi" }], model: "x" })
    const raw = init.body
    await fetch("http://127.0.0.1:4096/api/session/ses_1/message", init)
    assert.equal(calls[0]!.init.body, raw)
})

test("wire transform passes through bodies without a model field", async () => {
    useState()
    const init = post({ input: [{ role: "user", content: "hi" }] })
    const raw = init.body
    await fetch("https://api.example.com/v1/responses", init)
    assert.equal(calls[0]!.init.body, raw)
})

test("wire transform injects ids exactly once per request", async () => {
    useState()
    const body = {
        model: "gpt",
        input: [
            { role: "user", content: [{ type: "input_text", text: "hello" }] },
            { role: "assistant", content: [{ type: "output_text", text: "hi" }] },
        ],
    }
    await fetch("https://api.example.com/v1/responses", post(body))
    await fetch("https://api.example.com/v1/responses", post(body))
    for (const call of calls) {
        const parsed = JSON.parse(call.init.body)
        assert.equal(
            parsed.input[0].content[0].text,
            "<dcp-message-id>m0001</dcp-message-id>\nhello",
        )
        assert.equal(parsed.input[1].content[0].text, "hi", "assistant turns carry no tag")
    }
    assert.equal(
        (JSON.stringify(calls[0]!.init.body).match(/dcp-message-id/g) ?? []).length,
        2,
        "one open and one close tag",
    )
})

test("wire transform prunes a compressed block range and inserts its summary", async () => {
    const state = useState()
    state.prune.messages.blocksById.set(
        1,
        block({ blockId: 1, startId: "m0002", endId: "m0003", summary: "OLD_SUMMARY" }),
    )
    state.prune.messages.activeBlockIds.add(1)
    const body = {
        model: "gpt",
        input: [
            { role: "user", content: [{ type: "input_text", text: "KEEP_ME" }] },
            { role: "user", content: [{ type: "input_text", text: "OLD_A" }] },
            { role: "assistant", content: [{ type: "output_text", text: "OLD_B" }] },
        ],
    }
    await fetch("https://api.example.com/v1/responses", post(body))
    const parsed = JSON.parse(calls[0]!.init.body)
    const text = JSON.stringify(parsed.input)
    assert.match(text, /KEEP_ME/)
    assert.match(text, /OLD_SUMMARY/)
    assert.doesNotMatch(text, /OLD_A|OLD_B/)
    assert.equal(parsed.input[0].role, "developer")
})

test("bodies the host hook already annotated are left alone", async () => {
    const state = useState()
    const annotated = {
        model: "gpt",
        input: [
            {
                role: "user",
                content: [
                    { type: "input_text", text: "<dcp-message-id>m0001</dcp-message-id>\nhi" },
                ],
            },
        ],
    }
    assert.equal(isWireTransformNeeded(state, annotated), false)
    const init = post(annotated)
    const raw = init.body
    await fetch("https://api.example.com/v1/responses", init)
    assert.equal(calls[0]!.init.body, raw, "already-annotated body is not rewritten")
})

test("an aux-agent hook run does not suppress the real request", async () => {
    // Host versions fire the transform hook for the title/summary agent but
    // skip it for the main request, whose body carries no DCP markers.
    const state = useState()
    const aux = { model: "gpt", input: [{ role: "user", content: "title me" }] }
    assert.equal(isWireTransformNeeded(state, aux), true)
    const real = post({ model: "gpt", input: [{ role: "user", content: "OLD_A" }] })
    await fetch("https://api.example.com/v1/responses", real)
    const parsed = JSON.parse(calls[0]!.init.body)
    assert.match(JSON.stringify(parsed.input), /dcp-message-id/, "ids injected on the real request")
})

test("wire transform installs only one fetch wrapper", () => {
    const before = globalThis.fetch
    installV1WireTransform(() => createSessionState())
    assert.equal(globalThis.fetch, before)
})

test("dispose restores the original fetch and allows a clean reinstall", async () => {
    const { installV1WireTransform, uninstallV1WireTransform } = await import("../lib/v1-wire")
    const { createSessionState } = await import("../lib/state/state")

    uninstallV1WireTransform()
    const baseline = globalThis.fetch
    const state = createSessionState()

    installV1WireTransform(() => state)
    const wrapped = globalThis.fetch
    assert.notEqual(wrapped, baseline, "fetch is wrapped after install")

    uninstallV1WireTransform()
    assert.equal(globalThis.fetch, baseline, "original fetch restored on dispose")

    // A second install after dispose must wrap again, not no-op.
    installV1WireTransform(() => state)
    assert.notEqual(globalThis.fetch, baseline, "reinstall wraps fetch again")
    uninstallV1WireTransform()
    assert.equal(globalThis.fetch, baseline)
})

test("marker syntax documented in the system prompt does not disable the fallback", async () => {
    const { installV1WireTransform: install } = await import("../lib/v1-wire")
    const state = useState()
    install(() => holder.state)
    const body = {
        model: "gpt",
        input: [
            { role: "developer", content: "Use <dcp-message-id> refs like @1@ when compressing." },
            { role: "user", content: [{ type: "input_text", text: "OLD_A" }] },
        ],
    }
    assert.equal(isWireTransformNeeded(state, body), true)
    await fetch("https://api.example.com/v1/responses", post(body))
    const parsed = JSON.parse(calls[0]!.init.body)
    assert.match(parsed.input[1].content[0].text, /dcp-message-id/, "ids injected into the turn")
})
