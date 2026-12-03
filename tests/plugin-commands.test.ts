import { test } from "node:test"
import assert from "node:assert/strict"
import { registerV1Commands, type CommandEntry } from "../lib/commands/register"

test("registerV1Commands registers /dcp and /dcp-compress when commands are enabled and compress is allowed", () => {
    const opencodeConfig: { command?: Record<string, CommandEntry> } = {}

    registerV1Commands(opencodeConfig, {
        commands: { enabled: true, protectedTools: [] },
        compress: {
            permission: "allow",
            mode: "range",
            showUpdateToUser: true,
            nudgeFrequency: 10,
            nudgeForce: "strong",
            protectedTools: [],
            maxContextLimit: "85%",
            minContextLimit: "50%",
        },
    })

    assert.ok(opencodeConfig.command?.["dcp"], "expected /dcp command to be registered")
    assert.ok(
        opencodeConfig.command?.["dcp-compress"],
        "expected /dcp-compress command to be registered",
    )
})

test("registerV1Commands still registers /dcp when compress permission is deny", () => {
    const opencodeConfig: { command?: Record<string, CommandEntry> } = {}

    registerV1Commands(opencodeConfig, {
        commands: { enabled: true, protectedTools: [] },
        compress: {
            permission: "deny",
            mode: "range",
            showUpdateToUser: true,
            nudgeFrequency: 10,
            nudgeForce: "strong",
            protectedTools: [],
            maxContextLimit: "85%",
            minContextLimit: "50%",
        },
    })

    assert.ok(
        opencodeConfig.command?.["dcp"],
        "expected /dcp command to remain registered when compress is denied",
    )
    assert.equal(
        opencodeConfig.command?.["dcp-compress"],
        undefined,
        "expected /dcp-compress not to be registered when compress is denied",
    )
})

test("registerV1Commands registers no commands when commands.enabled is false", () => {
    const opencodeConfig: { command?: Record<string, CommandEntry> } = {}

    registerV1Commands(opencodeConfig, {
        commands: { enabled: false, protectedTools: [] },
        compress: {
            permission: "allow",
            mode: "range",
            showUpdateToUser: true,
            nudgeFrequency: 10,
            nudgeForce: "strong",
            protectedTools: [],
            maxContextLimit: "85%",
            minContextLimit: "50%",
        },
    })

    assert.equal(opencodeConfig.command, undefined)
})
