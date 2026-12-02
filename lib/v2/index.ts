import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { getConfig } from "../config"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    createSessionState,
    ensureSessionInitialized,
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    stripHallucinationsFromString,
    syncCompressionBlocks,
} from "../messages"
import { countTokens } from "../token-utils"
import { matchesGlob } from "../protected-patterns"
import { history, project } from "./messages"
import { analyzeContextTokens } from "../commands/context"
import { buildStatsReport } from "../commands/stats"
import { rpc } from "./rpc"

// Extension point for future model-invisible V2 reports. Never use synthetic()
// here: its text would enter the model's context, unlike V1 ignored messages.
async function report(logger: Logger, text: string, sessionID?: string) {
    logger.debug("V2 report (display pending)", { sessionID, text })
}

export async function setup(ctx: Plugin.Context) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    const config = getConfig({ directory: ctx.location.directory, client: warnings })
    if (!config.enabled) {
        await ctx.rpc.register(
            { ...rpc, methods: { status: rpc.methods.status } },
            { status: async () => ({ enabled: false }) },
        )
        return
    }
    const logger = new Logger(config.debug)
    const notify = async (text: string, sessionID?: string) => {
        const mode =
            (config as any).pruneNotification ?? (config as any).notification?.mode ?? "off"
        if (mode === "off") {
            logger.debug("V2 notification suppressed", { sessionID, text })
            return
        }
        const tui = (ctx as any).tui
        try {
            if (tui?.showToast) {
                await tui.showToast({ body: { message: text, variant: "info" } })
                return
            }
        } catch (error) {
            logger.debug("V2 toast notification failed", {
                error: error instanceof Error ? error.message : String(error),
            })
        }
        logger.info("DCP notification", { sessionID, text })
    }
    const prompts = new PromptStore(
        logger,
        ctx.location.directory,
        config.experimental.customPrompts,
        "compact",
    )
    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number>()
    const aliases: Record<string, string> = {
        task: "subagent",
        bash: "shell",
        apply_patch: "patch",
    }
    for (const list of [
        config.compress.protectedTools,
        config.commands.protectedTools,
        config.strategies.deduplication.protectedTools,
        config.strategies.purgeErrors.protectedTools,
    ]) {
        for (const name of [...list])
            if (aliases[name] && !list.includes(aliases[name]!)) list.push(aliases[name]!)
    }

    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
        queues.set(sessionID, pending)
        void pending
            .finally(() => {
                if (queues.get(sessionID) === pending) queues.delete(sessionID)
            })
            .catch(() => {})
        return pending
    }

    const client = {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return { data: history(entries, session) }
            },
            prompt: async (input: {
                path: { id: string }
                body: { parts: Array<{ text: string }> }
            }) => notify(input.body.parts.map((part) => part.text).join("\n"), input.path.id),
        },
        tui: {
            showToast: async (input: { body: { message: string } }) =>
                notify(input.body.message, undefined),
        },
    }

    async function load(sessionID: string, agentID?: string) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected =
            agentID ??
            session.agent ??
            entries.findLast((entry) => entry.type === "assistant")?.agent
        if (!selected) throw new Error("DCP commands require a session with a selected agent")
        const { data: agent } = await ctx.agent.get({ agentID: selected })
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState("compact")
            sessions.set(sessionID, state)
        }
        const messages = history(entries, session)
        await ensureSessionInitialized(
            client,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
        )
        await checkSession(client, state, logger, messages, config.manualMode.enabled)
        const rule = [...agent.permissions, ...(session.permissions ?? [])].findLast(
            (rule) => matchesGlob("compress", rule.action) && matchesGlob("*", rule.resource),
        )
        state.compressPermission =
            config.compress.permission === "deny"
                ? "deny"
                : rule?.effect === "deny"
                  ? "deny"
                  : config.compress.permission === "ask" || rule?.effect === "ask"
                    ? "ask"
                    : "allow"
        return { state, entries, session, messages }
    }

    function allowed(state: SessionState) {
        if (state.isSubAgent && !config.experimental.allowSubAgents)
            throw new Error("DCP compression is disabled in subagents")
        if (state.compressPermission === "deny") throw new Error("DCP compression is denied")
    }

    // permission.assert exists from OpenCode 2.0.29; the plugin types used here predate it.
    const permission = ctx.permission as typeof ctx.permission & {
        assert?: (input: {
            sessionID: string
            agent?: string
            action: string
            resources: string[]
            save?: string[]
            source?: { type: "tool"; messageID: string; id: string }
        }) => Promise<void>
    }

    await ctx.model.transform((editor) => {
        limits.clear()
        for (const model of editor.list())
            limits.set(`${model.providerID}/${model.id}`, model.limit.context)
    })
    for (const kind of ["context", "compaction", "generate"] as const)
        await ctx.session.hook(kind, (event) =>
            serial(event.sessionID, async () => {
                const { state, entries, session, messages } = await load(
                    event.sessionID,
                    event.agent,
                )
                if (state.isSubAgent && !config.experimental.allowSubAgents) {
                    delete event.tools?.compress
                    return
                }
                if (state.compressPermission === "deny") delete event.tools?.compress
                state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
                state.systemPromptTokens = countTokens(
                    event.system.map((part) => part.text).join("\n"),
                )
                const view = project(event.messages, entries, {
                    ...session,
                    agent: event.agent,
                    model: event.model,
                })
                stripHallucinations(view.messages, state.idFormat)
                // Compaction may select only a prefix; block origins can be in the retained tail.
                syncCompressionBlocks(state, logger, messages)
                syncToolCache(state, config, logger, view.messages)
                buildToolIdList(state, view.messages)
                prune(state, logger, config, view.messages, view.summaryBase)
                assignMessageRefs(state, view.messages)
                await injectExtendedSubAgentResults(
                    client,
                    state,
                    logger,
                    view.messages,
                    config.experimental.allowSubAgents,
                )
                const priorities = buildPriorityMap(config, state, view.messages)
                prompts.reload()
                if (kind !== "generate") {
                    injectCompressNudges(
                        state,
                        config,
                        logger,
                        view.messages,
                        prompts.getRuntimePrompts(),
                        priorities,
                        kind === "context",
                    )
                    injectMessageIds(state, config, view.messages, priorities)
                    applyPendingManualTrigger(state, view.messages, logger)
                }
                event.messages = view.restore()
                if (kind !== "generate") {
                    const system = { system: event.system.map((part) => part.text) }
                    await createSystemPromptHandler(
                        () => state,
                        logger,
                        config,
                        prompts,
                    )(
                        {
                            sessionID: event.sessionID,
                            model: { limit: { context: state.modelContextLimit ?? 0 } },
                        },
                        system,
                    )
                    event.system = system.system.map((text, index) => ({
                        ...event.system[index],
                        type: "text",
                        text,
                    }))
                }
                await logger.saveContext(event.sessionID, view.messages)
            }),
        )

    if (config.compress.permission !== "deny") {
        const define = (state: SessionState): ToolDefinition =>
            (config.compress.mode === "message"
                ? createCompressMessageTool
                : createCompressRangeTool)({ client, state, logger, config, prompts })
        const definition = define(createSessionState("compact"))
        await ctx.tool.transform((editor) =>
            editor.add({
                name: "compress",
                description: definition.description,
                input: tool.schema.object(definition.args),
                options: { codemode: false, permission: "compress" },
                execute: (input, context) =>
                    serial(context.sessionID, async () => {
                        const { state } = await load(context.sessionID, context.agent)
                        allowed(state)
                        const started = Date.now()
                        const legacy = define(state)
                        const content = await legacy.execute(input, {
                            sessionID: context.sessionID,
                            messageID: context.messageID,
                            callID: context.id,
                            agent: context.agent,
                            directory: ctx.location.directory,
                            worktree: ctx.location.directory,
                            abort: new AbortController().signal,
                            ask: async () => {
                                allowed(state)
                                if (state.compressPermission !== "ask") return
                                if (!permission.assert)
                                    throw new Error(
                                        "DCP: compress permission 'ask' requires OpenCode 2.0.29 or newer. Compression was not performed.",
                                    )
                                await permission.assert({
                                    sessionID: context.sessionID,
                                    agent: context.agent,
                                    action: "compress",
                                    resources: ["*"],
                                    save: ["*"],
                                    source: {
                                        type: "tool",
                                        messageID: context.messageID,
                                        id: context.id,
                                    },
                                })
                            },
                            metadata: ({ title }: { title?: string }) => {
                                void context.progress({ title })
                            },
                        } as Parameters<typeof legacy.execute>[1])
                        attachCompressionDuration(
                            state.prune.messages,
                            context.messageID,
                            context.id,
                            Date.now() - started,
                        )
                        await saveSessionState(state, logger)
                        // Both shared compression executors return text; the V1 helper's
                        // public return type also permits unrelated attachment results.
                        return { content: content as string }
                    }),
            }),
        )
    }
    if (config.commands.enabled)
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress"])
                editor.add({
                    name,
                    description: name === "dcp" ? "DCP commands" : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        const prompt = await serial(invocation.sessionID, async () => {
                            const { state } = await load(invocation.sessionID)
                            const permission =
                                state.compressPermission ?? config.compress.permission
                            if (
                                name === "dcp-compress" ||
                                invocation.prompt.text.trim().split(/\s+/)[0] === "compress"
                            )
                                allowed(state)
                            const output = { parts: [] }
                            await createCommandExecuteHandler(
                                client,
                                () => state,
                                logger,
                                config,
                                ctx.location.directory,
                                { global: { compress: permission }, agents: {} },
                            )(
                                {
                                    command: name,
                                    sessionID: invocation.sessionID,
                                    arguments: invocation.prompt.text,
                                },
                                output,
                            )
                            state.compressPermission = permission
                            const pending = state.pendingManualTrigger
                            if (!pending) return
                            allowed(state)
                            state.pendingManualTrigger = null
                            return pending.prompt
                        })
                        if (prompt)
                            await ctx.session.prompt({
                                sessionID: invocation.sessionID,
                                text: prompt,
                                delivery: invocation.delivery,
                            })
                    },
                })
        })
    const sanitizeResponseText = (text: string): string => stripHallucinationsFromString(text)

    const sanitizeJsonValue = (value: unknown): unknown => {
        if (typeof value === "string") return sanitizeResponseText(value)
        if (Array.isArray(value)) return value.map(sanitizeJsonValue)
        if (value && typeof value === "object") {
            const out: Record<string, unknown> = {}
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                if (k === "text" || k === "content" || k === "output_text" || k === "summary") {
                    out[k] = sanitizeJsonValue(v)
                } else if (
                    k === "output" ||
                    k === "parts" ||
                    k === "message" ||
                    k === "choices" ||
                    k === "delta"
                ) {
                    out[k] = sanitizeJsonValue(v)
                } else {
                    out[k] = v
                }
            }
            return out
        }
        return value
    }

    const sanitizeSseBody = (body: string): string => {
        let changed = false
        const next = body
            .split("\n")
            .map((line) => {
                if (!line.startsWith("data:")) return line
                const payload = line.slice(5).trimStart()
                if (!payload || payload === "[DONE]") return line
                try {
                    const parsed = JSON.parse(payload)
                    const sanitized = sanitizeJsonValue(parsed)
                    const serialized = JSON.stringify(sanitized)
                    if (serialized === payload) return line
                    changed = true
                    return `data: ${serialized}`
                } catch {
                    return line
                }
            })
            .join("\n")
        return changed ? next : body
    }

    try {
        await ctx.session.hook("http.response", async (event) => {
            try {
                const contentType = event.response.headers.get("content-type") || ""
                const isSse = contentType.includes("event-stream")
                const isJson = contentType.includes("json")
                if (!isSse && !isJson) return
                const body = await event.response.clone().text()
                if (!body) return
                const next = isSse
                    ? sanitizeSseBody(body)
                    : (() => {
                          const parsed = JSON.parse(body)
                          const sanitized = sanitizeJsonValue(parsed)
                          return JSON.stringify(sanitized)
                      })()
                if (next === body) return
                event.response = new Response(next, {
                    status: event.response.status,
                    statusText: event.response.statusText,
                    headers: event.response.headers,
                })
            } catch (error) {
                logger.debug("DCP V2 response sanitization skipped", {
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        })
    } catch (error) {
        logger.warn(
            "DCP V2 http.response hook unavailable; continuing without transport sanitization",
            {
                error: error instanceof Error ? error.message : String(error),
            },
        )
    }

    try {
        await ctx.rpc.register(rpc, {
            status: async () => ({ enabled: config.commands.enabled }),
            snapshot: ({ sessionID }) =>
                serial(sessionID, async () => {
                    const { state, messages } = await load(sessionID)
                    syncCompressionBlocks(state, logger, messages)
                    return {
                        manualMode: !!state.manualMode,
                        canCompress:
                            state.compressPermission !== "deny" &&
                            (!state.isSubAgent || config.experimental.allowSubAgents),
                        context: analyzeContextTokens(state, messages),
                        stats: await buildStatsReport(state, logger),
                    }
                }),
            manual: ({ sessionID, enabled }) =>
                serial(sessionID, async () => {
                    const { state } = await load(sessionID)
                    state.manualMode = enabled ? "active" : false
                    await saveSessionState(state, logger)
                    return {}
                }),
        })
    } catch (error) {
        logger.warn("DCP RPC registration unavailable; continuing without RPC", {
            error: error instanceof Error ? error.message : String(error),
        })
    }
    logger.info("DCP V2 initialized")
    return () => {
        sessions.clear()
        limits.clear()
    }
}
