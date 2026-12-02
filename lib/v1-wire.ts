import type { SessionState } from "./state"

type StateGetter = (sessionId?: string) => SessionState

function isLlmRequest(url: string, body: any): boolean {
    if (!body || typeof body !== "object") return false
    if (!Array.isArray(body.input) && !Array.isArray(body.messages)) return false
    if (typeof body.model !== "string" && typeof body.model !== "object") return false
    // avoid opencode server API
    if (url.includes("/api/session") || url.includes("/api/rpc")) return false
    return true
}

function injectIdsIntoResponsesInput(
    input: any[],
    idFormat: "xml" | "compact",
    state: SessionState,
): void {
    let idx = 0
    for (const item of input) {
        if (!item || typeof item !== "object") continue
        if (item.role !== "user") continue
        const ref = nextRef(state, ++idx)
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
        if (!msg || typeof msg !== "object") continue
        if (msg.role !== "user") continue
        const ref = nextRef(state, ++idx)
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
    let userIdx = 0
    const removeIndices = new Set<number>()
    for (let i = 0; i < input.length; i++) {
        const item = input[i]
        if (!item || typeof item !== "object") continue
        if (item.role === "user") {
            userIdx++
            const ref =
                state.idFormat === "compact"
                    ? `@${userIdx}@`
                    : `m${String(userIdx).padStart(4, "0")}`
            if (isCompressedRef(ref, activeBlocks)) removeIndices.add(i)
        }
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
                    if (Array.isArray(body.input)) {
                        injectIdsIntoResponsesInput(body.input, state.idFormat, state)
                        applyCompressionToResponsesInput(body.input, state)
                    } else if (Array.isArray(body.messages)) {
                        injectIdsIntoChatMessages(body.messages, state.idFormat, state)
                    }
                    init = { ...init, body: JSON.stringify(body) }
                }
            }
        } catch {}
        return orig(input, init)
    }
}
