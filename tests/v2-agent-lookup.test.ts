import assert from "node:assert/strict"
import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { build, type PluginBuild } from "esbuild"

type Hook = (event: any) => Promise<void>

// The shipped build (tsup) bundles lib/v2 and jsonc-parser. Raw Node cannot load the
// TypeScript re-exports or jsonc-parser's ESM path, so the test bundles the same entry
// with esbuild, leaving other packages external so Node resolves them from node_modules.
async function loadSetup() {
    const dir = resolve("node_modules", ".dcp-test")
    await mkdir(dir, { recursive: true })
    const outfile = join(dir, `v2-${process.pid}-${Date.now()}.mjs`)
    const bundleLocalOnly = {
        name: "bundle-local-only",
        setup(build: PluginBuild) {
            build.onResolve({ filter: /^[^./]/ }, (args) =>
                args.path.startsWith("jsonc-parser")
                    ? undefined
                    : { path: args.path, external: true },
            )
        },
    }
    try {
        await build({
            entryPoints: [resolve("lib/v2/index.ts")],
            bundle: true,
            platform: "node",
            format: "esm",
            write: true,
            outfile,
            logLevel: "silent",
            plugins: [bundleLocalOnly],
        })
        const mod = (await import(outfile)) as { setup: (ctx: unknown) => Promise<unknown> }
        return mod.setup
    } finally {
        await rm(outfile, { force: true })
    }
}

function mockContext(agent: unknown) {
    const hooks = new Map<string, Hook>()
    const models = [{ providerID: "anthropic", id: "claude", limit: { context: 200000 } }]
    const session = { id: "ses_1", agent: "build", permissions: [] as unknown[], time: {} }
    const ctx = {
        location: { directory: tmpdir() },
        model: {
            transform: async (fn: (editor: unknown) => void) => fn({ list: () => models }),
        },
        session: {
            get: async () => session,
            context: async () => [],
            hook: async (name: string, cb: Hook) => {
                hooks.set(name, cb)
            },
        },
        agent: {
            get: async ({ agentID }: { agentID: string }) => {
                assert.equal(agentID, "build")
                return agent
            },
        },
        tool: { transform: async () => {} },
        command: { transform: async () => {} },
        rpc: { register: async () => {} },
        permission: {},
    }
    return { ctx, hooks }
}

function contextEvent() {
    return {
        sessionID: "ses_1",
        agent: "build",
        model: { providerID: "anthropic", id: "claude" },
        system: [{ type: "text", text: "system prompt" }],
        messages: [],
        tools: { compress: { description: "compress" }, read: { description: "read" } },
    }
}

// Shape from the OpenCode docs: ctx.agent.get returns Agent.Info directly.
const documentedAgent = (permissions: unknown[]) => ({
    id: "build",
    name: "build",
    request: {},
    mode: "primary",
    hidden: false,
    permissions,
})

test("V2 context hook loads the agent from the documented shape", async () => {
    const setup = await loadSetup()
    const { ctx, hooks } = mockContext(documentedAgent([]))
    await setup(ctx)
    const event = contextEvent()
    await hooks.get("context")!(event)
    assert.ok(event.tools.compress, "compress tool kept when agent allows it")
})

test("V2 context hook removes compress when the agent denies it", async () => {
    const setup = await loadSetup()
    const { ctx, hooks } = mockContext(
        documentedAgent([{ action: "compress", resource: "*", effect: "deny" }]),
    )
    await setup(ctx)
    const event = contextEvent()
    await hooks.get("context")!(event)
    assert.equal(event.tools.compress, undefined)
    assert.ok(event.tools.read, "other tools are untouched")
})

test("V2 context hook also accepts the SDK-typed { data } envelope", async () => {
    const setup = await loadSetup()
    const { ctx, hooks } = mockContext({
        location: { directory: tmpdir() },
        data: documentedAgent([{ action: "compress", resource: "*", effect: "deny" }]),
    })
    await setup(ctx)
    const event = contextEvent()
    await hooks.get("context")!(event)
    assert.equal(event.tools.compress, undefined)
})

test("V2 context hook fails clearly when the agent lookup returns nothing", async () => {
    const setup = await loadSetup()
    const { ctx, hooks } = mockContext(undefined)
    await setup(ctx)
    await assert.rejects(hooks.get("context")!(contextEvent()), /agent/i)
})
