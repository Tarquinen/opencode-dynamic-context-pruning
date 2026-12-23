import { createHash } from "node:crypto"
import type { SessionState, WithParts } from "../state"
import { isMessageCompacted } from "../state/utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import type { IdFormat } from "../message-ids"

const SUMMARY_ID_HASH_LENGTH = 16
const DCP_BLOCK_ID_TAG_REGEX = /(<dcp-message-id(?=[\s>])[^>]*>)b\d+(<\/dcp-message-id>)/g
const DCP_PAIRED_TAG_REGEX = /<dcp[^>]*>[\s\S]*?<\/dcp[^>]*>/gi
const DCP_UNPAIRED_TAG_REGEX = /<\/?dcp[^>]*>/gi
const INJECTED_MESSAGE_ID_SUFFIX_REGEX = /(?<=\n)<dcp-message-id[^>]*>m\d+<\/dcp-message-id>\s*$/
const HALLUCINATED_PARAMETER_SUFFIX_REGEX = /(?<=\n)m\d+<\/parameter>\s*$/
const COMPACT_TAG_REGEX = /@(?:[1-9]\d*|b[1-9]\d*|blocked)@(?:[ \t]+\[(?:low|medium|high)\])?/gi

const generateStableId = (prefix: string, seed: string): string => {
    const hash = createHash("sha256").update(seed).digest("hex").slice(0, SUMMARY_ID_HASH_LENGTH)
    return `${prefix}_${hash}`
}

export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
): WithParts => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_dcp_summary", deterministicSeed)
    const partId = generateStableId("prt_dcp_summary", deterministicSeed)

    return {
        info: {
            id: messageId,
            sessionID: userInfo.sessionID,
            role: "user" as const,
            agent: userInfo.agent,
            model: userInfo.model,
            time: { created: now },
        },
        parts: [
            {
                id: partId,
                sessionID: userInfo.sessionID,
                messageID: messageId,
                type: "text" as const,
                text: content,
            },
        ],
    }
}

export const createSyntheticTextPart = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
) => {
    const userInfo = baseMessage.info as UserMessage
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const partId = generateStableId("prt_dcp_text", deterministicSeed)

    return {
        id: partId,
        sessionID: userInfo.sessionID,
        messageID: userInfo.id,
        type: "text" as const,
        text: content,
    }
}

type MessagePart = WithParts["parts"][number]
type ToolPart = Extract<MessagePart, { type: "tool" }>
type TextPart = Extract<MessagePart, { type: "text" }>

export const appendToLastTextPart = (message: WithParts, injection: string): boolean => {
    const textPart = findLastTextPart(message)
    if (!textPart) {
        return false
    }

    return appendToTextPart(textPart, injection)
}

const findLastTextPart = (message: WithParts): TextPart | null => {
    for (let i = message.parts.length - 1; i >= 0; i--) {
        const part = message.parts[i]
        if (part.type === "text") {
            return part
        }
    }

    return null
}

export const appendToTextPart = (part: TextPart, injection: string): boolean => {
    if (typeof part.text !== "string") {
        return false
    }

    const normalizedInjection = injection.replace(/^\n+/, "")
    if (!normalizedInjection.trim()) {
        return false
    }
    if (part.text.includes(normalizedInjection)) {
        return true
    }

    const baseText = part.text.replace(/\n*$/, "")
    part.text = baseText.length > 0 ? `${baseText}\n\n${normalizedInjection}` : normalizedInjection
    return true
}

export const appendToAllToolParts = (message: WithParts, tag: string): boolean => {
    let injected = false
    for (const part of message.parts) {
        if (part.type === "tool") {
            injected = appendToToolPart(part, tag) || injected
        }
    }
    return injected
}

export const appendToToolPart = (part: ToolPart, tag: string): boolean => {
    if (part.state?.status !== "completed" || typeof part.state.output !== "string") {
        return false
    }
    if (part.state.output.includes(tag)) {
        return true
    }

    part.state.output = `${part.state.output}${tag}`
    return true
}

export const hasContent = (message: WithParts): boolean => {
    return message.parts.some(
        (part) =>
            (part.type === "text" &&
                typeof part.text === "string" &&
                part.text.trim().length > 0) ||
            (part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"),
    )
}

export function buildToolIdList(state: SessionState, messages: WithParts[]): string[] {
    const toolIds: string[] = []
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }
    state.toolIdList = toolIds
    return toolIds
}

export const replaceBlockIdsWithBlocked = (text: string, format: IdFormat = "xml"): string => {
    if (format === "compact") return text.replace(/@b[1-9]\d*@/gi, "@blocked@")
    return text.replace(DCP_BLOCK_ID_TAG_REGEX, "$1BLOCKED$2")
}

export const stripHallucinationsFromString = (text: string, format: IdFormat = "xml"): string => {
    if (format === "compact") text = text.replace(COMPACT_TAG_REGEX, "")
    const withoutKnownSuffixes = text
        .replace(INJECTED_MESSAGE_ID_SUFFIX_REGEX, "")
        .replace(HALLUCINATED_PARAMETER_SUFFIX_REGEX, "")
    return withoutKnownSuffixes
        .replace(DCP_PAIRED_TAG_REGEX, "")
        .replace(DCP_UNPAIRED_TAG_REGEX, "")
}

// A model that copies DCP's markers puts them where DCP does: at the end of its reply.
const ECHOED_TAIL_REGEX = new RegExp(
    `(?:<dcp-system-reminder>(?:(?!</dcp-system-reminder>)[\\s\\S])*</dcp-system-reminder>|${COMPACT_TAG_REGEX.source})$`,
    "i",
)

function stripEchoedTail(text: string) {
    let clean = text.trimEnd()
    if (!ECHOED_TAIL_REGEX.test(clean)) return text
    while (ECHOED_TAIL_REGEX.test(clean)) clean = clean.replace(ECHOED_TAIL_REGEX, "").trimEnd()
    return clean
}

// OpenCode stores the text of a Responses message from its final event, replacing the
// streamed deltas, so cleaning that one event cleans the reply.
export function cleanResponsesEvent(json: string) {
    if (!json.includes('"response.output_item.done"')) return json
    const event = JSON.parse(json)
    if (event.type !== "response.output_item.done" || event.item?.type !== "message") return json
    if (!Array.isArray(event.item.content)) return json
    let last
    for (const part of event.item.content) if (part.type === "output_text") last = part
    if (typeof last?.text !== "string") return json
    const text = stripEchoedTail(last.text)
    if (text === last.text) return json
    last.text = text
    return JSON.stringify(event)
}

export function cleanResponsesStream(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let pending = ""
    return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
                pending = lines.pop()!
                let out = ""
                for (const line of lines) {
                    if (line.startsWith("data: "))
                        out += "data: " + cleanResponsesEvent(line.slice(6))
                    else out += line
                    out += "\n"
                }
                controller.enqueue(encoder.encode(out))
            },
            flush(controller) {
                controller.enqueue(encoder.encode(pending + decoder.decode()))
            },
        }),
    )
}

const prefixes = (text: string) =>
    Array.from(text, (_, index) => text.slice(0, text.length - index)).join("|")

// Text at the end of a partial reply that is, or could still become, an echoed tail.
const POSSIBLE_TAIL_REGEX = new RegExp(
    `\\s*(?:(?:<dcp-system-reminder>(?:(?!</dcp-system-reminder>)[\\s\\S])*</dcp-system-reminder>|${COMPACT_TAG_REGEX.source})\\s*)*` +
        `(?:<dcp-system-reminder>(?:(?!</dcp-system-reminder>)[\\s\\S])*|${prefixes("<dcp-system-reminder>")}` +
        `|@(?:b?\\d*|${prefixes("blocked")})|${COMPACT_TAG_REGEX.source}[ \\t]+\\[[a-z]*)?$`,
    "i",
)

type TextDelta = { text: string; replace: (text: string) => string }

function readTextDelta(event: any): TextDelta | undefined {
    const choice = event.choices?.[0]
    if (typeof choice?.delta?.content === "string")
        return {
            text: choice.delta.content,
            replace: (content) =>
                JSON.stringify({
                    ...event,
                    choices: [{ ...choice, delta: { ...choice.delta, content } }],
                }),
        }
    if (event.type === "content_block_delta" && event.delta?.type === "text_delta")
        return {
            text: event.delta.text,
            replace: (text) => JSON.stringify({ ...event, delta: { ...event.delta, text } }),
        }
}

function endsText(event: any) {
    const choice = event.choices?.[0]
    return (
        event.type === "content_block_stop" ||
        Boolean(choice?.finish_reason || choice?.delta?.tool_calls?.length)
    )
}

// Chat Completions and Anthropic Messages only send text as deltas, so text that may be an
// echoed tag is held back until the next text, or the end of the text, settles it.
export function cleanDeltaStream(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let pending = ""
    let block: string[] = []
    let held = ""
    let release: ((text: string) => string) | undefined

    const settle = () => {
        const text = stripEchoedTail(held)
        held = ""
        return text && release ? release(text) : ""
    }

    const cleanBlock = (lines: string[]) => {
        const raw = lines.join("\n") + "\n"
        const index = lines.findIndex((line) => line.startsWith("data:"))
        if (index === -1) return raw
        const data = lines[index]!.slice(5).trim()
        if (data === "[DONE]") return settle() + raw
        let event
        try {
            event = JSON.parse(data)
        } catch {
            return raw
        }
        const delta = event && readTextDelta(event)
        const ends = event && endsText(event)
        if (!delta) return ends ? settle() + raw : raw
        const withText = (text: string) =>
            lines
                .map((line, i) => (i === index ? `data: ${delta.replace(text)}` : line))
                .join("\n") + "\n"
        const text = held + delta.text
        if (ends) {
            held = ""
            const clean = stripEchoedTail(text)
            return clean === delta.text ? raw : withText(clean)
        }
        held = text.slice(text.search(POSSIBLE_TAIL_REGEX))
        const ready = text.slice(0, text.length - held.length)
        release = withText
        return ready === delta.text ? raw : withText(ready)
    }

    return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
                pending = lines.pop()!
                let out = ""
                for (const line of lines) {
                    block.push(line)
                    if (line.trim()) continue
                    out += cleanBlock(block)
                    block = []
                }
                if (out) controller.enqueue(encoder.encode(out))
            },
            flush(controller) {
                const rest = [...block, pending + decoder.decode()].join("\n")
                controller.enqueue(encoder.encode(settle() + rest))
            },
        }),
    )
}

export const stripHallucinations = (messages: WithParts[], format: IdFormat = "xml"): void => {
    for (const message of messages) {
        for (const part of message.parts) {
            if (part.type === "text" && typeof part.text === "string") {
                part.text = stripHallucinationsFromString(part.text, format)
            }
        }
    }
}
