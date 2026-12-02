import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"

test("Logger skips stack extraction when disabled", async () => {
    const original = Error.prepareStackTrace
    let called = 0
    Error.prepareStackTrace = ((_, stack) => {
        called++
        return stack
    }) as any
    try {
        const logger = new Logger(false)
        await logger.info("hi")
        await logger.debug("hi")
        await logger.warn("hi")
        await logger.error("hi")
        assert.equal(called, 0)
    } finally {
        Error.prepareStackTrace = original
    }
})
