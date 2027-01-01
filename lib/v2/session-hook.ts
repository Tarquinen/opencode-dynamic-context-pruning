import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { PromptStore } from "../prompts/store"
import { createSystemPromptHandler } from "../hooks"
import { syncToolCache, type SessionState } from "../state"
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
    syncCompressionBlocks,
} from "../messages"
import { countTokens } from "../token-utils"
import { project } from "./messages"

export type V2SessionHookKind = "context" | "compaction" | "generate"

export interface V2SessionHookEvent {
    sessionID: string
    agent: string
    model: { providerID: string; id: string }
    messages: Parameters<typeof project>[0]
    system: Array<{ type?: string; text: string } & Record<string, unknown>>
    tools?: Record<string, unknown>
}

export interface V2SessionHookDeps {
    client: Parameters<typeof injectExtendedSubAgentResults>[0]
    config: PluginConfig
    logger: Logger
    prompts: PromptStore
    limits: Map<string, number>
    load: (
        sessionID: string,
        agent: string,
    ) => Promise<{
        state: SessionState
        entries: Parameters<typeof project>[1]
        session: Omit<Parameters<typeof project>[2], "agent" | "model">
        messages: Parameters<typeof syncCompressionBlocks>[2]
    }>
}

export async function runV2SessionHook(
    kind: V2SessionHookKind,
    event: V2SessionHookEvent,
    deps: V2SessionHookDeps,
): Promise<void> {
    const { client, config, logger, prompts, limits, load } = deps
    const { state, entries, session, messages } = await load(event.sessionID, event.agent)
    if (state.isSubAgent && !config.experimental.allowSubAgents) {
        delete event.tools?.compress
        return
    }
    if (state.compressPermission === "deny") delete event.tools?.compress
    state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
    state.systemPromptTokens = countTokens(event.system.map((part) => part.text).join("\n"))
    const view = project(event.messages, entries, {
        ...session,
        agent: event.agent,
        model: event.model,
    })
    stripHallucinations(view.messages, state.idFormat)
    assignMessageRefs(state, view.messages)
    // Compaction may select only a prefix; block origins can be in the retained tail.
    syncCompressionBlocks(state, logger, messages)
    syncToolCache(state, config, logger, view.messages)
    buildToolIdList(state, view.messages)
    prune(state, logger, config, view.messages, view.summaryBase)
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
            state,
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
}
