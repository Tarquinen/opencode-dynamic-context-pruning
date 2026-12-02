import assert from "node:assert/strict"
import test from "node:test"
import { countTokens } from "../lib/token-utils"

test("countTokens bounds pathological repeated-char input", () => {
    const text = "a".repeat(20_000)
    const start = Date.now()
    const tokens = countTokens(text)
    const elapsed = Date.now() - start
    assert.equal(tokens, 5_000)
    assert.ok(elapsed < 1000, `too slow: ${elapsed}ms`)
})

test("countTokens returns 0 for empty input", () => {
    assert.equal(countTokens(""), 0)
})
