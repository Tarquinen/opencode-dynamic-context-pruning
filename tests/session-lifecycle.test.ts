import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "dcp-session-lifecycle-"))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
test.after(() => rmSync(root, { recursive: true, force: true }))

// Imported after the sandbox env is set so persistence resolves under it.
const { Logger } = await import("../lib/logger")
const { createSessionState } = await import("../lib/state")
const { saveSessionState } = await import("../lib/state/persistence")
const { createEventHandler } = await import("../lib/hooks")

const logger = new Logger(false)

// Mirrors the per-session registry in index.ts.
function createRegistry() {
    const states = new Map<string, ReturnType<typeof createSessionState>>()
    let activeSessionId: string | null = null
    const getState = (sessionId?: string) => {
        const id = sessionId ?? activeSessionId ?? "__default__"
        let state = states.get(id)
        if (!state) {
            state = createSessionState()
            states.set(id, state)
        }
        activeSessionId = id
        return state
    }
    const forgetSession = (sessionId: string) => {
        states.delete(sessionId)
        if (activeSessionId === sessionId) activeSessionId = null
    }
    return { states, getState, forgetSession, active: () => activeSessionId }
}

test("session.deleted drops in-memory state for that session only", async () => {
    const registry = createRegistry()
    const handler = createEventHandler(registry.getState, logger, {
        onSessionDeleted: registry.forgetSession,
    })

    const deleted = registry.getState("ses_deleted")
    deleted.sessionId = "ses_deleted"
    deleted.prune.messages.blocksById.set(1, {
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
        summary: "SECRET_SUMMARY",
    })
    await saveSessionState(deleted, logger)

    const kept = registry.getState("ses_kept")
    kept.sessionId = "ses_kept"
    kept.prune.tools.set("call_keep", 42)

    // Point the active session at the one being deleted.
    assert.equal(registry.getState("ses_deleted"), deleted)

    await handler({
        event: { type: "session.deleted", properties: { info: { id: "ses_deleted" } } },
    })

    assert.equal(registry.states.has("ses_deleted"), false, "deleted state dropped")
    assert.equal(registry.active(), null, "active session reset after deletion")

    const keptNow = registry.getState("ses_kept")
    assert.equal(keptNow, kept, "other session state untouched")
    assert.equal(keptNow.prune.tools.get("call_keep"), 42)
    assert.equal(keptNow.prune.messages.blocksById.size, 0)

    // A later lookup for the deleted id returns a fresh, empty state.
    const fresh = registry.getState("ses_deleted")
    assert.notEqual(fresh, deleted)
    assert.equal(fresh.prune.messages.blocksById.size, 0)
    assert.equal(fresh.stats.totalPruneTokens, 0)
})

test("session.deleted tolerates a missing persisted file", async () => {
    const registry = createRegistry()
    const handler = createEventHandler(registry.getState, logger, {
        onSessionDeleted: registry.forgetSession,
    })
    registry.getState("ses_never_saved")
    await handler({
        event: { type: "session.deleted", properties: { info: { id: "ses_never_saved" } } },
    })
    assert.equal(registry.states.has("ses_never_saved"), false)
})
