import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"

const testConfigHome = join(tmpdir(), `opencode-dcp-config-summarizer-${process.pid}`)
const globalConfigDir = join(testConfigHome, "opencode")

// lib/config latches the global config directory from XDG_CONFIG_HOME at
// load time, so the env must be set before it is loaded. It is loaded via
// require() because its jsonc-parser ESM import cannot be resolved by
// Node's ESM loader (production loads the tsup bundle instead); prior
// tests only ever type-imported this module.
process.env.XDG_CONFIG_HOME = testConfigHome
delete process.env.OPENCODE_CONFIG_DIR
mkdirSync(globalConfigDir, { recursive: true })

const { getConfig, getInvalidConfigKeys, parseSummarizerModel, validateConfigTypes } =
    createRequire(import.meta.url)("../lib/config.ts") as typeof import("../lib/config")

function fakeCtx(directory: string) {
    return {
        directory,
        client: { tui: { showToast: () => {} } },
    } as Parameters<typeof getConfig>[0]
}

function writeGlobal(data: unknown) {
    writeFileSync(join(globalConfigDir, "dcp.json"), JSON.stringify(data))
}

function writeProject(name: string, data: unknown): string {
    const directory = join(testConfigHome, name)
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(join(directory, ".opencode", "dcp.json"), JSON.stringify(data))
    return directory
}

test("summarizer config defaults leave the feature off with a 180s timeout", () => {
    writeGlobal({ $schema: "https://example.invalid/dcp.schema.json" })
    const config = getConfig(fakeCtx(testConfigHome))
    assert.equal(config.compress.summarizerModel, undefined)
    assert.equal(config.compress.summarizerTimeoutMs, 180000)
})

test("summarizer keys layer independently from global to project", () => {
    writeGlobal({
        compress: { summarizerModel: "litellm/nemotron", summarizerTimeoutMs: 60000 },
    })

    const timeoutProject = writeProject("project-timeout", {
        compress: { summarizerTimeoutMs: 9000 },
    })
    const layeredTimeout = getConfig(fakeCtx(timeoutProject))
    assert.equal(layeredTimeout.compress.summarizerModel, "litellm/nemotron")
    assert.equal(layeredTimeout.compress.summarizerTimeoutMs, 9000)

    const modelProject = writeProject("project-model", {
        compress: { summarizerModel: "other/model" },
    })
    const layeredModel = getConfig(fakeCtx(modelProject))
    assert.equal(layeredModel.compress.summarizerModel, "other/model")
    assert.equal(layeredModel.compress.summarizerTimeoutMs, 60000)
})

test("parseSummarizerModel splits on the first slash", () => {
    assert.deepEqual(parseSummarizerModel("litellm/nemotron"), {
        providerID: "litellm",
        modelID: "nemotron",
    })
    assert.deepEqual(parseSummarizerModel("a/b/c"), { providerID: "a", modelID: "b/c" })
    assert.deepEqual(parseSummarizerModel(" litellm / nemotron "), {
        providerID: "litellm",
        modelID: "nemotron",
    })
})

test("parseSummarizerModel rejects malformed values", () => {
    for (const value of ["", "   ", "noslash", "/x", "x/", "/", 42, null, undefined, {}]) {
        assert.equal(parseSummarizerModel(value), undefined, JSON.stringify(value))
    }
})

test("validateConfigTypes flags summarizer type and range errors", () => {
    const keys = (data: Record<string, unknown>) =>
        validateConfigTypes(data).map((error) => error.key)

    assert.ok(keys({ compress: { summarizerModel: 42 } }).includes("compress.summarizerModel"))
    assert.ok(
        keys({ compress: { summarizerModel: "noslash" } }).includes("compress.summarizerModel"),
    )
    assert.ok(
        keys({ compress: { summarizerTimeoutMs: "soon" } }).includes(
            "compress.summarizerTimeoutMs",
        ),
    )
    const clamped = validateConfigTypes({ compress: { summarizerTimeoutMs: 500 } })
    assert.ok(
        clamped.some(
            (error) =>
                error.key === "compress.summarizerTimeoutMs" && error.actual.includes("clamped"),
        ),
    )

    assert.deepEqual(
        keys({ compress: { summarizerModel: "litellm/nemotron", summarizerTimeoutMs: 1000 } }),
        [],
    )
    assert.deepEqual(keys({ compress: { summarizerModel: "" } }), [])
})

test("getInvalidConfigKeys accepts the summarizer keys", () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            compress: { summarizerModel: "litellm/nemotron", summarizerTimeoutMs: 5000 },
        }),
        [],
    )
    assert.deepEqual(getInvalidConfigKeys({ compress: { summarizerNope: 1 } }), [
        "compress.summarizerNope",
    ])
})
