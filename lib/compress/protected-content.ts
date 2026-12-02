import type { SessionState } from "../state"
import { isIgnoredUserMessage } from "../messages/query"
import { isToolProtected } from "../protected-patterns"
import {
    buildSubagentResultText,
    getSubAgentId,
    mergeSubagentResult,
} from "../subagents/subagent-results"
import { fetchSessionMessages } from "./search"
import type { SearchContext, SelectionResolution } from "./types"

export function appendProtectedUserMessages(
    summary: string,
    selection: SelectionResolution,
    searchContext: SearchContext,
    state: SessionState,
    enabled: boolean,
): string {
    if (!enabled) return summary

    const userTexts: string[] = []

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (existingCompressionEntry && existingCompressionEntry.activeBlockIds.length > 0) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue
        if (message.info.role !== "user") continue
        if (isIgnoredUserMessage(message)) continue

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
                userTexts.push(part.text)
                break
            }
        }
    }

    if (userTexts.length === 0) {
        return summary
    }

    const heading = "\n\nThe following user messages were sent in this conversation verbatim:"
    const body = userTexts.map((text) => `\n${text}`).join("")
    return summary + heading + body
}

export function appendProtectedPromptInfo(
    summary: string,
    selection: SelectionResolution,
    searchContext: SearchContext,
    state: SessionState,
    enabled: boolean,
): string {
    if (!enabled) return summary

    const protectedTexts: string[] = []

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (existingCompressionEntry && existingCompressionEntry.activeBlockIds.length > 0) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue
        if (message.info.role !== "user") continue
        if (isIgnoredUserMessage(message)) continue

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type !== "text" || typeof part.text !== "string") continue

            protectedTexts.push(...extractProtectedPromptInfo(part.text))
        }
    }

    if (protectedTexts.length === 0) {
        return summary
    }

    const heading =
        "\n\nThe following protected prompt information was included in this conversation verbatim:"
    const body = protectedTexts.map((text) => `\n${text}`).join("")
    return summary + heading + body
}

export function extractProtectedPromptInfo(text: string): string[] {
    const protectedTexts: string[] = []
    const protectTagRegex = /<protect>([\s\S]*?)<\/protect>/gi

    for (const match of text.matchAll(protectTagRegex)) {
        const protectedText = match[1]?.trim()
        if (protectedText) {
            protectedTexts.push(protectedText)
        }
    }

    return protectedTexts
}

const PROTECTED_TOOLS_HEADING =
    "\n\nThe following protected tools were used in this conversation as well:"

function stripRepeatedProtectedHeadings(summary: string): string {
    if (!summary.includes(PROTECTED_TOOLS_HEADING)) return summary
    return summary.split(PROTECTED_TOOLS_HEADING).join("")
}

function collectConsumedProtectedCallIds(
    state: SessionState,
    consumedBlockIds: number[],
): Set<string> {
    const ids = new Set<string>()
    for (const blockId of consumedBlockIds) {
        const block = state.prune.messages.blocksById.get(blockId)
        for (const callId of block?.protectedToolCallIds ?? []) {
            if (callId) ids.add(callId)
        }
    }
    return ids
}

export async function appendProtectedTools(
    client: any,
    state: SessionState,
    allowSubAgents: boolean,
    summary: string,
    selection: SelectionResolution,
    searchContext: SearchContext,
    protectedTools: string[],
    protectedFilePatterns: string[] = [],
    consumedBlockIds: number[] = [],
): Promise<{ summary: string; protectedToolCallIds: string[] }> {
    const alreadyIncluded = collectConsumedProtectedCallIds(state, consumedBlockIds)
    const protectedOutputs: string[] = []
    const includedCallIds = new Set<string>(alreadyIncluded)

    for (const messageId of selection.messageIds) {
        const existingCompressionEntry = state.prune.messages.byMessageId.get(messageId)
        if (existingCompressionEntry && existingCompressionEntry.activeBlockIds.length > 0) {
            continue
        }

        const message = searchContext.rawMessagesById.get(messageId)
        if (!message) continue

        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const part of parts) {
            if (part.type !== "tool" || !part.callID) continue
            if (includedCallIds.has(part.callID)) continue
            if (
                !isToolProtected(
                    part.tool,
                    part.state.input,
                    protectedTools,
                    protectedFilePatterns,
                    "metadata" in part.state ? part.state.metadata : undefined,
                )
            ) {
                continue
            }

            const title = `Tool: ${part.tool}`
            let output = ""

            if (part.state?.status === "completed" && part.state?.output) {
                output =
                    typeof part.state.output === "string"
                        ? part.state.output
                        : JSON.stringify(part.state.output)
            }

            if (
                allowSubAgents &&
                (part.tool === "task" || part.tool === "subagent") &&
                part.state?.status === "completed" &&
                typeof part.state?.output === "string"
            ) {
                const cachedSubAgentResult = state.subAgentResultCache.get(part.callID)

                if (cachedSubAgentResult !== undefined) {
                    if (cachedSubAgentResult) {
                        output = mergeSubagentResult(part.state.output, cachedSubAgentResult)
                    }
                } else {
                    const subAgentSessionId = getSubAgentId(part)
                    if (subAgentSessionId) {
                        let subAgentResultText = ""
                        try {
                            const subAgentMessages = await fetchSessionMessages(
                                client,
                                subAgentSessionId,
                            )
                            subAgentResultText = buildSubagentResultText(subAgentMessages)
                        } catch {
                            subAgentResultText = ""
                        }

                        if (subAgentResultText) {
                            state.subAgentResultCache.set(part.callID, subAgentResultText)
                            output = mergeSubagentResult(part.state.output, subAgentResultText)
                        }
                    }
                }
            }

            if (output) {
                const entry = `\n### ${title}\n${output}`
                if (!summary.includes(entry)) {
                    includedCallIds.add(part.callID)
                    protectedOutputs.push(entry)
                }
            }
        }
    }

    const cleanedSummary = stripRepeatedProtectedHeadings(summary)
    const lineage = [...includedCallIds]

    if (protectedOutputs.length === 0) {
        return { summary: cleanedSummary, protectedToolCallIds: lineage }
    }

    return {
        summary: cleanedSummary + PROTECTED_TOOLS_HEADING + protectedOutputs.join(""),
        protectedToolCallIds: lineage,
    }
}
