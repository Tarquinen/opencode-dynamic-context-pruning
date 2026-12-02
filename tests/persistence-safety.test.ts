import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState } from "../lib/state"
import { saveSessionState } from "../lib/state/persistence"
import { Logger } from "../lib/logger"

test("saveSessionState rejects unsafe session ids", async () => {
    const logger = new Logger(false)
    const state = createSessionState()
    state.sessionId = "../evil"
    await assert.rejects(() => saveSessionState(state, logger), /Invalid session id/)
})
