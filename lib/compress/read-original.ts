// ============================================
// Hermes
// powered me
// ============================================
/**
 * DCP read_original tool (model-facing).
 * Lets the model re-read the original messages behind a compressed block
 * without decompressing: the block stays active, and the peek is bounded
 * by a token budget (newest messages that fit). Pure read — no state
 * writes, no notifications, no permission ask.
 */

import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "./types"
import { fetchSessionMessages } from "./search"
import { ensureSessionInitialized } from "../state"
import { assignMessageRefs } from "../message-ids"
import { syncCompressionBlocks } from "../messages"
import { resolveCompressionTarget } from "../commands/compression-targets"
import { peekBlockOriginals, parseBlockRefLoose, type PeekResult } from "../commands/read-original"
import { formatTokenCount } from "../ui/utils"

export interface ReadOriginalToolArgs {
    block: string
    maxTokens?: number
}

const DEFAULT_PEEK_TOKENS = 4000
const MAX_PEEK_TOKENS = 20000

function buildDescription(format: "xml" | "compact"): string {
    const refExample = format === "compact" ? "@3@" : "b3"
    return [
        "Peek at the original messages behind a compressed block WITHOUT decompressing it.",
        `The block stays compressed; the peek is a read-only view of the raw content the summary replaced.`,
        `Use it when a block's summary is too coarse to act on and you need the exact details.`,
        `Args: block = the block reference (${refExample}); maxTokens = optional budget in tokens (default ${DEFAULT_PEEK_TOKENS}, max ${MAX_PEEK_TOKENS}).`,
        "Returns the most recent original messages that fit the budget, including tool calls with input/output snippets.",
    ].join(" ")
}

export function createReadOriginalTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: buildDescription(ctx.state.idFormat),
        args: {
            block: tool.schema
                .string()
                .describe(
                    `Compressed block reference (e.g. ${ctx.state.idFormat === "compact" ? "@3@" : "b3"})`,
                ),
            maxTokens: tool.schema
                .number()
                .optional()
                .describe(
                    `Token budget for the peek (default ${DEFAULT_PEEK_TOKENS}, max ${MAX_PEEK_TOKENS})`,
                ),
        },
        async execute(args, toolCtx) {
            const input = args as ReadOriginalToolArgs
            const sessionID: string = toolCtx.sessionID

            const maxTokens = Math.min(
                MAX_PEEK_TOKENS,
                Number.isFinite(input.maxTokens) && (input.maxTokens as number) > 0
                    ? (input.maxTokens as number)
                    : DEFAULT_PEEK_TOKENS,
            )

            const rawMessages = await fetchSessionMessages(ctx.client, sessionID)
            await ensureSessionInitialized(
                ctx.client,
                ctx.state,
                sessionID,
                ctx.logger,
                rawMessages,
                ctx.config.manualMode.enabled,
            )
            assignMessageRefs(ctx.state, rawMessages)
            syncCompressionBlocks(ctx.state, ctx.logger, rawMessages)

            const blockRef = parseBlockRefLoose(String(input.block ?? ""))
            if (blockRef === null) {
                return `Invalid block reference "${input.block}". Use the block reference shown in the compressed block header (e.g. ${ctx.state.idFormat === "compact" ? "@3@" : "b3"}).`
            }

            const target = resolveCompressionTarget(ctx.state.prune.messages, blockRef)
            if (!target) {
                return `Compression ${blockRef} does not exist.`
            }

            const activeBlocks = target.blocks.filter((block) => block.active)
            if (activeBlocks.length === 0) {
                return `Compression ${target.displayId} is not active — its originals are back in context. Nothing to peek.`
            }

            const messageIds = activeBlocks.flatMap((block) => block.effectiveMessageIds)
            const peek = peekBlockOriginals(rawMessages, messageIds, maxTokens)
            if (!peek) {
                return `No original messages for Compression ${target.displayId} remain in this session (removed by host compaction?).`
            }

            const header = [
                `[DCP] Peeked Compression #${target.displayId} ("${target.topic || "untitled"}")`,
                `${peek.included} of ${peek.total} original messages (~${formatTokenCount(peek.tokens)} tokens, budget ${formatTokenCount(maxTokens)}).`,
                "The block remains compressed.",
                "",
            ]

            return header.join("\n") + peek.text
        },
    })
}
