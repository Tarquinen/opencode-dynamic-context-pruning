import type { Logger } from "../logger"
import type { NotifyPayload } from "./rpc"

// Extension point for model-invisible V2 reports. Never use synthetic() here:
// its text would enter the model's context, unlike V1 ignored messages. V2
// clients receive these through the DCP RPC `notify` event instead.
export async function report(
    logger: Logger,
    text: string,
    sessionID?: string,
    options?: Pick<NotifyPayload, "title" | "variant" | "duration">,
    notify?: ((payload: NotifyPayload) => Promise<void>) | null,
) {
    logger.debug("V2 report", { sessionID, text })
    if (!notify) return
    const payload: NotifyPayload = { message: text }
    if (sessionID !== undefined) payload.sessionID = sessionID
    if (options?.title !== undefined) payload.title = options.title
    if (options?.variant !== undefined) payload.variant = options.variant
    if (options?.duration !== undefined) payload.duration = options.duration
    await notify(payload)
}
