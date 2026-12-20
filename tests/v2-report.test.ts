import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { report } from "../lib/v2/report"

test("V2 report emits a notify payload with defined fields", async () => {
    const notifications: unknown[] = []
    await report(
        new Logger(false),
        "Compressed 2 messages",
        "ses_notify",
        { title: "DCP", variant: "info", duration: 5000 },
        async (payload) => {
            notifications.push(payload)
        },
    )

    assert.deepEqual(notifications, [
        {
            message: "Compressed 2 messages",
            sessionID: "ses_notify",
            title: "DCP",
            variant: "info",
            duration: 5000,
        },
    ])
})

test("V2 report omits undefined notify fields", async () => {
    const notifications: unknown[] = []
    await report(new Logger(false), "Plain report", undefined, undefined, async (payload) => {
        notifications.push(payload)
    })

    assert.deepEqual(notifications, [{ message: "Plain report" }])
})
