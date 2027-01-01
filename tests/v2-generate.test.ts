import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message } from "@opencode/ai/schema/messages"
import type { PluginConfig } from "../lib/config"

const root = mkdtempSync(join(tmpdir(), "dcp-v2-generate-"))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.OPENCODE_CONFIG_DIR = join(root, "config", "opencode")
test.after(() => rmSync(root, { recursive: true, force: true }))

const { Logger } = await import("../lib/logger")
const { createSessionState } = await import("../lib/state")
const { PromptStore } = await import("../lib/prompts/store")
const { runV2SessionHook } = await import("../lib/v2/session-hook")

function makeConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        compress: {
            mode: "range",
            permission: "allow",
            showUpdateToUser: false,
            nudgeFrequency: 1,
            nudgeForce: "strong",
            protectedTools: [],
            protectUserMessages: false,
            maxContextLimit: "85%",
            minContextLimit: "50%",
        },
        manualMode: { enabled: false, automaticStrategies: true },
        experimental: { allowSubAgents: false },
        turnProtection: { enabled: false, turns: 4 },
        strategies: {
            deduplication: { enabled: false, protectedTools: [] },
            purgeErrors: { enabled: false, turns: 4, protectedTools: [] },
            supersedeWrites: { enabled: false },
        },
        tools: {
            settings: {
                nudgeEnabled: true,
                nudgeFrequency: 10,
                protectedTools: [],
            },
            discard: { enabled: false },
            extract: { enabled: false, showDistillation: false },
        },
        commands: { enabled: true, protectedTools: [] },
        pruneNotification: "off",
        protectedFilePatterns: [],
    } as unknown as PluginConfig
}

test("V2 generate hook prunes compressed messages without injecting system prompts, message IDs, or consuming pending manual triggers", async () => {
    const logger = new Logger(false)
    const config = makeConfig()
    const prompts = new PromptStore(logger, root, undefined, "compact")
    const state = createSessionState("compact")
    state.sessionId = "ses_1"
    state.pendingManualTrigger = { sessionId: "ses_1", prompt: "manual compress" }
    state.prune.messages.byMessageId.set("m2", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })

    const nativeMessages: Message[] = [
        {
            id: "m1",
            role: "user",
            content: [{ type: "text", text: "first prompt" }],
        },
        {
            id: "m2",
            role: "assistant",
            content: [{ type: "text", text: "old assistant reply that was pruned" }],
        },
        {
            id: "m3",
            role: "user",
            content: [{ type: "text", text: "/btw quick question" }],
        },
    ]

    const entries = nativeMessages.map((msg, index) => ({
        id: msg.id!,
        type: msg.role,
        time: { created: index + 1 },
        agent: "build",
        model: { providerID: "lab", id: "test" },
        content: [],
        text: "",
    }))

    const originalSystem = [{ type: "text", text: "Do not call any tools." }]
    const event: any = {
        sessionID: "ses_1",
        agent: "build",
        model: { providerID: "lab", id: "test" },
        messages: nativeMessages,
        system: originalSystem,
        tools: { compress: {} },
    }

    await runV2SessionHook("generate", event, {
        client: {} as any,
        config,
        logger,
        prompts,
        limits: new Map([["lab/test", 100000]]),
        load: async () => ({
            state,
            entries: entries as any,
            session: { id: "ses_1" } as any,
            messages: [],
        }),
    })

    // Pruned m2 removed, m1 and m3 preserved without injected message IDs
    assert.equal(event.messages.length, 2)
    assert.deepEqual(
        event.messages.map((m: Message) => m.id),
        ["m1", "m3"],
    )
    assert.doesNotMatch(JSON.stringify(event.messages), /@1@|@2@|@3@/)
    // System prompt untouched
    assert.deepEqual(event.system, originalSystem)
    // Pending manual trigger not consumed
    assert.deepEqual(state.pendingManualTrigger, { sessionId: "ses_1", prompt: "manual compress" })
})
