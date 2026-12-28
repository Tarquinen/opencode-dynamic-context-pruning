// These format schemas are kept separate from the editable compress prompts
// so they cannot be modified via custom prompt overrides. The schemas must
// match the tool's input validation and are not safe to change independently.

import type { IdFormat } from "../../message-ids"

export function rangeFormat(format: IdFormat = "xml"): string {
    const ids = format === "compact" ? "@4@ or @b1@ (include both @ characters)" : "mNNNN or bN"
    return `
THE FORMAT OF COMPRESS

\`\`\`
{
  topic: string,           // Short label (3-5 words) - e.g., "Auth System Exploration"
  content: [               // One or more ranges to compress
    {
      startId: string,     // Boundary ID at range start: ${ids}
      endId: string,       // Boundary ID at range end: ${ids}
      summary: string      // Complete technical summary replacing all content in range
    }
  ]
}
\`\`\``
}

export function messageFormat(format: IdFormat = "xml"): string {
    const ids =
        format === "compact"
            ? "@4@ (include both @ characters; omit priority labels)"
            : "mNNNN (ignore metadata attributes like priority)"
    return `
THE FORMAT OF COMPRESS

\`\`\`
{
  topic: string,           // Short label (3-5 words) for the overall batch
  content: [               // One or more messages to compress independently
    {
      messageId: string,   // Raw message ID only: ${ids}
      topic: string,       // Short label (3-5 words) for this one message summary
      summary: string      // Complete technical summary replacing that one message
    }
  ]
}
\`\`\``
}

export const RANGE_FORMAT_EXTENSION = rangeFormat()
export const MESSAGE_FORMAT_EXTENSION = messageFormat()

// Appended after the format schema (and after any editable prompt override)
// only when an external summarizer model is configured. The session model's
// job shrinks to target selection; summary text is generated for it.
export function summarizerFormat(): string {
    return `
EXTERNAL SUMMARIZER ACTIVE

A separate summarizer model is configured: it will write the summary text for every target you select. Omit the \`summary\` field entirely - do not write summary prose yourself. Your job in this mode is only:
- choose exactly the right boundaries/messages to compress, and
- provide accurate short \`topic\` labels.

If you include a \`summary\` anyway it is ignored unless the summarizer model fails, in which case it is used as a fallback.`
}
