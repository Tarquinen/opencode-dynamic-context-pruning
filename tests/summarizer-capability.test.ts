import assert from "node:assert/strict"
import test from "node:test"
import { createSummarizerFn, externalSummariesEnabled } from "../lib/compress/summarizer"
import type { ToolContext } from "../lib/compress/types"

const input = {
    providerID: "litellm",
    modelID: "nemotron",
    prompt: "Summarize this",
    timeoutMs: 5000,
}

test("capability probes experimental.generate.text before the deprecated alias", async () => {
    const calls: string[] = []
    const summarize = createSummarizerFn({
        experimental: {
            generate: {
                text: async () => {
                    calls.push("experimental")
                    return { text: "from experimental" }
                },
            },
        },
        generate: {
            text: async () => {
                calls.push("deprecated")
                return { text: "from deprecated" }
            },
        },
    })
    assert.equal(await summarize?.(input), "from experimental")
    assert.deepEqual(calls, ["experimental"])
})

test("capability falls back to deprecated generate.text", async () => {
    const summarize = createSummarizerFn({
        generate: { text: async () => ({ text: "from deprecated" }) },
    })
    assert.equal(await summarize?.(input), "from deprecated")
})

test("capability is undefined when neither generate API exists", () => {
    assert.equal(createSummarizerFn({}), undefined)
    assert.equal(createSummarizerFn({ experimental: {} }), undefined)
    assert.equal(createSummarizerFn({ experimental: { generate: { text: "nope" } } }), undefined)
    assert.equal(createSummarizerFn(undefined), undefined)
})

test("summarizer passes model, prompt, and an abort signal to the host", async () => {
    let seen: unknown[] = []
    const summarize = createSummarizerFn({
        generate: {
            text: async (...args: unknown[]) => {
                seen = args
                return { text: "ok" }
            },
        },
    })
    await summarize?.(input)
    assert.deepEqual(seen[0], {
        model: { providerID: "litellm", id: "nemotron" },
        prompt: "Summarize this",
    })
    const options = seen[1] as { signal?: unknown }
    assert.ok(options?.signal instanceof AbortSignal)
})

test("summarizer normalizes every observed return shape", async () => {
    const from = (value: unknown) =>
        createSummarizerFn({ generate: { text: async () => value } })?.(input)
    assert.equal(await from({ text: "  padded  " }), "padded")
    assert.equal(await from("raw string"), "raw string")
    assert.equal(await from({ data: { text: "nested" } }), "nested")
    assert.equal(await from({ data: "data string" }), "data string")
})

test("summarizer rejects empty or unusable results", async () => {
    const from = (value: unknown) =>
        createSummarizerFn({ generate: { text: async () => value } })?.(input)
    await assert.rejects(from({ text: "   " }), /empty/)
    await assert.rejects(from(""), /empty/)
    await assert.rejects(from(null), /empty|unusable|unexpected/i)
    await assert.rejects(from({ text: 42 }), /empty|unusable|unexpected/i)
    await assert.rejects(from({}), /empty|unusable|unexpected/i)
})

test("summarizer surfaces host errors", async () => {
    const summarize = createSummarizerFn({
        generate: {
            text: async () => {
                throw new Error("Model not found: litellm/nope")
            },
        },
    })
    await assert.rejects(summarize?.(input), /Model not found/)
})

test("summarizer rejects with a timeout error when the signal aborts", async () => {
    const summarize = createSummarizerFn({
        generate: {
            text: async (_input: unknown, options?: { signal?: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener("abort", () =>
                        reject(new Error("All fibers interrupted without error")),
                    )
                }),
        },
    })
    await assert.rejects(
        summarize?.({ ...input, timeoutMs: 1000 }),
        /litellm\/nemotron timed out after 1000ms/,
    )
})

function fakeCtx(overrides: {
    summarize?: ToolContext["summarize"]
    summarizerModel?: string
}): ToolContext {
    return {
        summarize: overrides.summarize,
        config: { compress: { summarizerModel: overrides.summarizerModel } },
    } as ToolContext
}

test("externalSummariesEnabled requires both capability and a valid model", () => {
    const summarize = async () => "ok"
    assert.equal(externalSummariesEnabled(fakeCtx({})), false)
    assert.equal(externalSummariesEnabled(fakeCtx({ summarize })), false)
    assert.equal(
        externalSummariesEnabled(fakeCtx({ summarize, summarizerModel: "noslash" })),
        false,
    )
    assert.equal(externalSummariesEnabled(fakeCtx({ summarize, summarizerModel: "" })), false)
    assert.equal(externalSummariesEnabled(fakeCtx({ summarizerModel: "litellm/nemotron" })), false)
    assert.equal(
        externalSummariesEnabled(fakeCtx({ summarize, summarizerModel: "litellm/nemotron" })),
        true,
    )
})
