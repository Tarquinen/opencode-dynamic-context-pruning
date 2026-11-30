import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { checkSession, createSessionState, type WithParts } from "../lib/state"

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildCompactedMessages(
    sessionID: string,
    summaryInfo: Record<string, unknown> = { finish: "stop" },
): WithParts[] {
    return [
        {
            info: {
                id: "msg-assistant-summary",
                role: "assistant",
                sessionID,
                agent: "assistant",
                summary: true,
                time: { created: 2 },
                ...summaryInfo,
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-assistant-summary",
                    sessionID,
                    "msg-assistant-summary-part",
                    "Compaction summary",
                ),
            ],
        },
        {
            info: {
                id: "msg-user-follow-up",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-user-follow-up",
                    sessionID,
                    "msg-user-follow-up-part",
                    "Continue after compaction",
                ),
            ],
        },
    ]
}

test("checkSession preserves message id aliases after native compaction", async () => {
    const sessionID = `ses_message_ids_after_compaction_${Date.now()}`
    const messages = buildCompactedMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)

    state.sessionId = sessionID
    state.messageIds.byRawId.set("old-message-9998", "m9998")
    state.messageIds.byRawId.set("old-message-9999", "m9999")
    state.messageIds.byRef.set("m9998", "old-message-9998")
    state.messageIds.byRef.set("m9999", "old-message-9999")
    state.messageIds.nextRef = 9999

    await checkSession({} as any, state, logger, messages, false)

    assert.equal(state.lastCompaction, 2)
    assert.equal(state.messageIds.byRawId.size, 2)
    assert.equal(state.messageIds.byRef.size, 2)
    assert.equal(state.messageIds.byRawId.get("old-message-9998"), "m9998")
    assert.equal(state.messageIds.byRawId.get("old-message-9999"), "m9999")
    assert.equal(state.messageIds.byRef.get("m9998"), "old-message-9998")
    assert.equal(state.messageIds.byRef.get("m9999"), "old-message-9999")
    assert.equal(state.messageIds.nextRef, 9999)
    assert.equal(state.lastCompactionAnomaly?.summaryMessageId, "msg-assistant-summary")

    const anomaly = state.lastCompactionAnomaly

    await checkSession({} as any, state, logger, messages, false)

    assert.equal(state.lastCompaction, 2)
    assert.equal(state.lastCompactionAnomaly, anomaly)
    assert.equal(state.lastCompactionAnomaly?.summaryMessageId, "msg-assistant-summary")
})

test("checkSession ignores failed native compaction summaries", async () => {
    const failedSummaries = [{}, { finish: "error", error: { name: "UnknownError" } }]
    for (const summaryInfo of failedSummaries) {
        const sessionID = `ses_message_ids_failed_compaction_${Date.now()}`
        const messages = buildCompactedMessages(sessionID, summaryInfo)
        const state = createSessionState()
        const logger = new Logger(false)

        state.sessionId = sessionID
        state.messageIds.byRawId.set("old-message", "m0001")
        state.messageIds.byRef.set("m0001", "old-message")
        state.messageIds.nextRef = 2

        await checkSession({} as any, state, logger, messages, false)

        assert.equal(state.lastCompaction, 0)
        assert.equal(state.messageIds.byRef.get("m0001"), "old-message")
        assert.equal(state.messageIds.nextRef, 2)
    }
})
