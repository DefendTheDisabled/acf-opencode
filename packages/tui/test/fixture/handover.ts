import type { SessionMessageInfo } from "@opencode/client"

// What Core writes for a handover (CP-ocp-097 17.4), as the TUI reads it: the original messages, then a boundary (a
// completed compaction marked `metadata.acf.handover`), then one copy of each. A copy keeps its original's content and
// time, gets a fresh ID and `metadata.acf.copyOf`, and carries no usage.
const model = { providerID: "fixture", id: "fixture" }
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

export const ids = {
  plan: "msg_a01",
  shipIt: "msg_a05",
  boundary: "msg_b01",
  copyOfPlan: "msg_c01",
  copyOfShipIt: "msg_c05",
  after: "msg_d01",
} as const

export const prompt = (id: string, text: string, created: number): SessionMessageInfo => ({
  type: "user",
  id,
  text,
  time: { created },
})
export const answer = (id: string, text: string, created: number): SessionMessageInfo => ({
  type: "assistant",
  id,
  agent: "build",
  model,
  finish: "stop",
  content: [{ type: "text", text }],
  time: { created, completed: created + 1 },
})

/** The seven messages a handover copies: user, assistant, synthetic, date (system) and failed-compaction rows. */
export const originals: SessionMessageInfo[] = [
  prompt(ids.plan, "Plan the migration", 1),
  answer("msg_a02", "First answer text", 2),
  {
    type: "synthetic",
    id: "msg_a03",
    text: "Loaded project state",
    description: "Loaded project state",
    time: { created: 3 },
  },
  {
    type: "system",
    id: "msg_a04",
    text: "Today's date is Wednesday",
    description: "Date changed to Wednesday",
    time: { created: 4 },
  },
  prompt(ids.shipIt, "Ship the fix", 5),
  answer("msg_a06", "Second answer text", 6),
  {
    type: "compaction",
    id: "msg_a07",
    status: "failed",
    reason: "auto",
    error: { type: "provider.timeout", message: "Compaction timed out" },
    time: { created: 7 },
  },
]

export function boundary(summary = "Checkpoint summary text"): SessionMessageInfo {
  return {
    type: "compaction",
    id: ids.boundary,
    status: "completed",
    reason: "auto",
    summary,
    metadata: { acf: { handover: { owner: "icm" } } },
    time: { created: 8 },
  }
}

/** A history with a native compaction and no handover: the two prompts and their answers around a plain checkpoint. */
export function ordinaryHistory(): SessionMessageInfo[] {
  return [
    originals[0],
    originals[1],
    {
      type: "compaction",
      id: "msg_a03",
      status: "completed",
      reason: "manual",
      summary: "Native checkpoint text",
      time: { created: 3 },
    },
    originals[4],
    originals[5],
  ]
}

/** `suffix` makes a copy's visible text differ from its original's, so a test can tell the two apart on screen. */
export function carried(message: SessionMessageInfo, id: string, suffix = ""): SessionMessageInfo {
  const metadata = { ...message.metadata, acf: { copyOf: message.id } }
  if (message.type === "user") return { ...message, id, text: `${message.text}${suffix}`, metadata }
  if (message.type === "synthetic" || message.type === "system")
    return {
      ...message,
      id,
      text: `${message.text}${suffix}`,
      description: `${message.description ?? ""}${suffix}`,
      metadata,
    }
  if (message.type === "assistant")
    return {
      ...message,
      id,
      content: message.content.map((part) =>
        part.type === "text" ? { ...part, text: `${part.text}${suffix}` } : part,
      ),
      tokens: zero,
      cost: 0,
      metadata,
    }
  if (message.type === "compaction" && message.status === "failed")
    return { ...message, id, error: { ...message.error, message: `${message.error.message}${suffix}` }, metadata }
  throw new Error(`No handover copy fixture for ${message.type}`)
}

/**
 * Oldest first. With `after`, the session went on past the handover with a new prompt and answer; without it the unit is
 * the end of the history, as right after a handover, when the newest prompt is a copy. `filler` adds that many more
 * prompts to what is copied, for a unit longer than a page of history.
 */
export function handoverHistory(input: { suffix?: string; after?: boolean; summary?: string; filler?: number } = {}) {
  const pad = (value: number) => String(value).padStart(2, "0")
  const copied = [
    ...originals,
    ...Array.from({ length: input.filler ?? 0 }, (_, index) =>
      prompt(`msg_a${pad(originals.length + index + 1)}`, `Filler prompt ${index + 1}`, 8),
    ),
  ]
  const copies = copied.map((message, index) => carried(message, `msg_c${pad(index + 1)}`, input.suffix))
  return [
    ...copied,
    boundary(input.summary),
    ...copies,
    ...(input.after
      ? [prompt(ids.after, "Continue after handover", 20), answer("msg_d02", "Reply after handover", 21)]
      : []),
  ]
}
