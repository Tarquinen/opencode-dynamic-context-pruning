import type { SessionState } from "./state"

type StateGetter = (sessionId?: string) => SessionState

function isLlmRequest(url: string, body: any): boolean {
    if (!body || typeof body !== "object") return false
    if (!Array.isArray(body.input) && !Array.isArray(body.messages)) return false
    if (typeof body.model !== "string" && (typeof body.model !== "object" || body.model === null))
        return false
    // OpenCode server API endpoints also accept JSON POST bodies (some carrying
    // `messages`); never rewrite them.
    if (url.includes("/api/")) return false
    return true
}

// The wire fallback only exists for host versions that skip
// `experimental.chat.messages.transform` for the main `run` request. Host
// versions that do fire it mutate the messages before sending, so the wire body
// already carries DCP markers and must not be transformed a second time.
// Detection is content-based rather than per-session: some host versions fire
// the hook for aux agents (title/summary) while skipping it for the real
// request, so a session-level flag would wrongly suppress the real request.
const DCP_MARKER_REGEX = /<dcp-message-id[^>]*>|@(?:[1-9]\d*|b[1-9]\d*|blocked)@|<dcp:[a-z_]+[\s>]/i

function bodyHasDcpMarkers(body: any): boolean {
    const items = Array.isArray(body.input) ? body.input : body.messages
    if (!Array.isArray(items)) return false
    for (const item of items) {
        if (!item || typeof item !== "object") continue
        // The system/developer prompt legitimately documents DCP marker syntax,
        // so only conversation turns prove the host already annotated this body.
        if (item.role === "system" || item.role === "developer") continue
        if (typeof item.content === "string" && DCP_MARKER_REGEX.test(item.content)) return true
        if (!Array.isArray(item.content)) continue
        for (const part of item.content) {
            if (typeof part?.text === "string" && DCP_MARKER_REGEX.test(part.text)) return true
        }
    }
    return false
}

export function isWireTransformNeeded(_state: SessionState, body?: any): boolean {
    return !body || !bodyHasDcpMarkers(body)
}

function injectIdsIntoResponsesInput(
    input: any[],
    idFormat: "xml" | "compact",
    state: SessionState,
): void {
    let idx = 0
    for (const item of input) {
        if (!isRefCountedItem(item)) continue
        if (isIgnoredItem(item, "input_text")) continue
        const ref = nextRef(state, ++idx)
        if (item.role !== "user") continue
        const tag = idFormat === "compact" ? `@${idx}@` : `<dcp-message-id>${ref}</dcp-message-id>`
        if (typeof item.content === "string") {
            if (!item.content.includes(tag)) item.content = tag + "\n" + item.content
        } else if (Array.isArray(item.content)) {
            for (const c of item.content) {
                if (c?.type === "input_text" && typeof c.text === "string") {
                    if (!c.text.includes(tag)) c.text = tag + "\n" + c.text
                    break
                }
            }
        }
    }
}

function injectIdsIntoChatMessages(
    messages: any[],
    idFormat: "xml" | "compact",
    state: SessionState,
): void {
    let idx = 0
    for (const msg of messages) {
        if (!isRefCountedItem(msg)) continue
        if (isIgnoredItem(msg, "text")) continue
        const ref = nextRef(state, ++idx)
        if (msg.role !== "user") continue
        const tag = idFormat === "compact" ? `@${idx}@` : `<dcp-message-id>${ref}</dcp-message-id>`
        if (typeof msg.content === "string") {
            if (!msg.content.includes(tag)) msg.content = tag + "\n" + msg.content
        } else if (Array.isArray(msg.content)) {
            for (const c of msg.content) {
                if (c?.type === "text" && typeof c.text === "string") {
                    if (!c.text.includes(tag)) c.text = tag + "\n" + c.text
                    break
                }
            }
        }
    }
}

function nextRef(state: SessionState, idx: number): string {
    const fmt = state.idFormat
    if (fmt === "compact") return `@${idx}@`
    return `m${String(idx).padStart(4, "0")}`
}

function refIndex(ref: string): number {
    const m = /^m(\d+)$/.exec(ref)
    if (m) return parseInt(m[1], 10)
    const c = /^@(\d+)@$/.exec(ref)
    if (c) return parseInt(c[1], 10)
    return -1
}

const PLAN_MODE_RE =
    /<system-update>[\s\S]*?\bYou are (?:NO LONGER )?in Plan mode\.[\s\S]*?<\/system-update>/i

function itemText(item: any, textPartType: string): string {
    if (typeof item?.content === "string") return item.content
    if (!Array.isArray(item?.content)) return ""
    const part = item.content.find(
        (c: any) => c?.type === textPartType && typeof c.text === "string",
    )
    return part?.text ?? ""
}

// DCP refs are assigned to every conversation message in order (user and
// assistant), not just user turns. Counting only users shifts later refs, so a
// compressed range would remove the wrong message. Responses function-call/
// function-call-output items have no conversation role and must not count.
function isRefCountedItem(item: any): boolean {
    if (!item || typeof item !== "object") return false
    if (item.role !== "user" && item.role !== "assistant") return false
    if (typeof item.type === "string" && item.type !== "message") return false
    return true
}

// Plan-mode transition messages are ignored by the host and receive no ref.
function isIgnoredItem(item: any, textPartType: string): boolean {
    return item?.role === "user" && PLAN_MODE_RE.test(itemText(item, textPartType))
}

function isCompressedRef(ref: string, blocks: any[]): boolean {
    const idx = refIndex(ref)
    for (const b of blocks) {
        if (b.startId && b.endId) {
            const s = refIndex(b.startId)
            const e = refIndex(b.endId)
            if (idx >= 0 && s >= 0 && e >= 0 && idx >= s && idx <= e) return true
        }
        if (Array.isArray(b.directMessageIds) && b.directMessageIds.includes(ref)) return true
        if (Array.isArray(b.effectiveMessageIds) && b.effectiveMessageIds.includes(ref)) return true
    }
    return false
}

function applyCompressionToResponsesInput(input: any[], state: SessionState): void {
    const activeBlocks = [...state.prune.messages.blocksById.values()].filter((b: any) => b.active)
    if (activeBlocks.length === 0) return
    const summaries = activeBlocks.map((b: any) => b.summary).filter(Boolean)
    const removeIndices = new Set<number>()
    let idx = 0
    for (let i = 0; i < input.length; i++) {
        const item = input[i]
        if (!isRefCountedItem(item)) continue
        if (isIgnoredItem(item, "input_text")) continue
        idx++
        if (isCompressedRef(nextRef(state, idx), activeBlocks)) removeIndices.add(i)
    }
    if (removeIndices.size === 0) return
    const filtered = input.filter((_, i) => !removeIndices.has(i))
    const summaryText = summaries.join("\n\n")
    if (summaryText) {
        filtered.unshift({
            role: "developer",
            content: [{ type: "input_text", text: summaryText }],
        })
    }
    input.length = 0
    input.push(...filtered)
}

const WIRE_FLAG = Symbol.for("dcp.v1.wire")
const WIRE_DISPOSE = Symbol.for("dcp.v1.wire.dispose")
const WIRE_WRAPPER = Symbol.for("dcp.v1.wire.wrapper")

/**
 * Restore the previous global fetch and clear the install guard. Called from
 * the plugin's dispose hook so a reload or disable does not leave a stale
 * wrapper reading a dead state closure.
 */
export function uninstallV1WireTransform(): void {
    const restore = (globalThis as any)[WIRE_DISPOSE] as (() => void) | undefined
    if (!restore) return
    restore()
}

export function installV1WireTransform(getState: StateGetter): void {
    if ((globalThis as any)[WIRE_FLAG]) return
    ;(globalThis as any)[WIRE_FLAG] = true
    const orig = globalThis.fetch
    globalThis.fetch = async (input: any, init?: any): Promise<Response> => {
        try {
            const url =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : (input as any).url
            const method = init?.method ?? ((input as any)?.method ? (input as any).method : "GET")
            if (method.toUpperCase() === "POST" && init?.body && typeof init.body === "string") {
                let body: any
                try {
                    body = JSON.parse(init.body)
                } catch {
                    body = null
                }
                if (body && isLlmRequest(url, body)) {
                    const state = getState()
                    if (isWireTransformNeeded(state, body)) {
                        if (Array.isArray(body.input)) {
                            injectIdsIntoResponsesInput(body.input, state.idFormat, state)
                            applyCompressionToResponsesInput(body.input, state)
                        } else if (Array.isArray(body.messages)) {
                            injectIdsIntoChatMessages(body.messages, state.idFormat, state)
                        }
                        init = { ...init, body: JSON.stringify(body) }
                    }
                }
            }
        } catch {}
        return orig(input, init)
    }
    ;(globalThis as any)[WIRE_DISPOSE] = () => {
        if (globalThis.fetch === (globalThis as any)[WIRE_WRAPPER]) {
            globalThis.fetch = orig
        }
        delete (globalThis as any)[WIRE_FLAG]
        delete (globalThis as any)[WIRE_DISPOSE]
        delete (globalThis as any)[WIRE_WRAPPER]
    }
    ;(globalThis as any)[WIRE_WRAPPER] = globalThis.fetch
}
