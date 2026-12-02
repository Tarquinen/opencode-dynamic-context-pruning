import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState, type WithParts } from "../lib/state"
import { injectExtendedSubAgentResults } from "../lib/messages/inject/subagent-results"
import { Logger } from "../lib/logger"

test("seeds subagent cache from stored task_result and avoids fetch overwrite", async () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        {
            info: { id: "a1", role: "assistant", sessionID: "s1", time: { created: 1 } } as any,
            parts: [
                {
                    type: "tool",
                    tool: "task",
                    callID: "c1",
                    state: {
                        status: "completed",
                        input: {},
                        output: "<task_result>ROUND1</task_result>",
                        metadata: { sessionId: "child" },
                    },
                } as any,
            ],
        },
    ]
    let fetched = 0
    await injectExtendedSubAgentResults(
        {
            session: {
                messages: async () => {
                    fetched++
                    return { data: [] }
                },
            },
        },
        state,
        new Logger(false),
        messages,
        true,
    )
    assert.equal(fetched, 0)
    assert.equal(state.subAgentResultCache.get("c1"), "ROUND1")
    assert.match((messages[0].parts[0] as any).state.output, /ROUND1/)
})

test("empty task_result falls through to fetch", async () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        {
            info: { id: "a1", role: "assistant", sessionID: "s1", time: { created: 1 } } as any,
            parts: [
                {
                    type: "tool",
                    tool: "task",
                    callID: "c1",
                    state: {
                        status: "completed",
                        input: {},
                        output: "<task_result></task_result>",
                        metadata: { sessionId: "child" },
                    },
                } as any,
            ],
        },
    ]
    let fetched = 0
    await injectExtendedSubAgentResults(
        {
            session: {
                messages: async () => {
                    fetched++
                    return { data: [] }
                },
            },
        },
        state,
        new Logger(false),
        messages,
        true,
    )
    assert.equal(fetched, 1)
})
