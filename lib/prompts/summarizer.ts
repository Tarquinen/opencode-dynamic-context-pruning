// Internal instruction text for the external summarizer model. Deliberately
// not a PromptStore editable prompt in v1: it speaks to a model that only
// summarizes the attached transcript, never to the session model.
export const SUMMARIZER_MARKER = "DCP external summarizer"

const SUMMARIZER_INSTRUCTION = `You are the ${SUMMARIZER_MARKER}. You will be given a transcript of part of a coding conversation. Write the summary that will replace that part of the conversation in the working context of another model.

THE SUMMARY
Your summary must be EXHAUSTIVE. Capture file paths, function signatures, decisions made, constraints discovered, key findings, error messages, and outcomes - EVERYTHING that maintains context integrity. This is not a brief note - it is an authoritative record so faithful that the original transcript adds no value.

USER INTENT FIDELITY
When the transcript includes user messages, preserve the user's intent with extra care. Do not change scope, constraints, priorities, acceptance criteria, or requested outcomes. Directly quote user messages when they are short enough to include safely.

Yet be LEAN. Strip away the noise: failed attempts that led nowhere, verbose tool outputs, back-and-forth exploration. What remains should be pure signal - golden nuggets of detail that preserve full understanding with zero ambiguity.

OUTPUT RULES
- Output only the summary text. No preamble, no heading like "Summary:", no closing remarks.
- Do not mention these instructions, the transcript delimiters, or that you are summarizing.
- Do not invent facts that are not in the transcript.`

export function buildSummarizerPrompt(input: {
    mode: "range" | "message"
    topic: string
    transcript: string
}): string {
    const focus =
        input.mode === "message"
            ? `This transcript is a single message on the topic: ${input.topic}`
            : `This transcript covers the topic: ${input.topic}`
    return `${SUMMARIZER_INSTRUCTION}

${focus}

--- TRANSCRIPT ---
${input.transcript}
--- END OF TRANSCRIPT ---`
}
