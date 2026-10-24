import type { SessionMessageInfo } from "@opencode/client/promise"

// A finished subagent's tool-call count and duration for its cards' status line (CP-ocp-072). Read from the server,
// never from the shared store: a reload racing live events can leave the store's copy short with every sign of being
// current, and the total is the one figure on the card that would then be silently wrong. The messages are reduced as
// pages arrive and dropped; one result per subagent and idle time is kept for the life of the window.

export type SubagentSummary = { calls: number; duration: number }

type Page = { data: readonly SessionMessageInfo[]; cursor: { next?: string | null } }
export type ListMessages = (input: {
  sessionID: string
  limit: number
  order?: "asc"
  cursor?: string
}) => Promise<Page>

type Fold = { calls: number; first?: number; last?: number }

function fold(state: Fold, messages: readonly SessionMessageInfo[]) {
  for (const message of messages) {
    // v1 measured from the first non-notice user message; v2's notices are synthetic messages.
    if (message.type === "user" && state.first === undefined) state.first = message.time.created
    if (message.type !== "assistant") continue
    state.calls += message.content.filter((part) => part.type === "tool").length
    if (message.time.completed !== undefined) state.last = Math.max(state.last ?? 0, message.time.completed)
  }
  return state
}

function finish(state: Fold): SubagentSummary {
  const duration = state.first !== undefined && state.last !== undefined ? Math.max(0, state.last - state.first) : 0
  return { calls: state.calls, duration }
}

export function subagentSummary(messages: readonly SessionMessageInfo[]) {
  return finish(fold({ calls: 0 }, messages))
}

const PAGE = 200
const READS = 2

const cache = new Map<string, { idle: number; result: Promise<SubagentSummary> }>()
const slots = { active: 0, waiting: [] as (() => void)[] }

// A slot is taken when the read is asked for, and a finishing read hands its slot straight to the next waiter, so a
// burst of finished cards never runs more than READS reads at once.
function slot<T>(run: () => Promise<T>) {
  const free = slots.active < READS
  if (free) slots.active++
  const ready = free ? Promise.resolve() : new Promise<void>((resolve) => slots.waiting.push(resolve))
  return ready.then(() =>
    run().finally(() => {
      const next = slots.waiting.shift()
      if (next) return next()
      slots.active--
    }),
  )
}

async function read(list: ListMessages, sessionID: string) {
  const state: Fold = { calls: 0 }
  const first = await list({ sessionID, limit: PAGE, order: "asc" })
  fold(state, first.data)
  let next = first.cursor.next ?? undefined
  while (next) {
    const page = await list({ sessionID, limit: PAGE, cursor: next })
    fold(state, page.data)
    next = page.cursor.next ?? undefined
  }
  return finish(state)
}

/** The summary for a subagent as of its idle time; cards of one subagent share one read. A failed read is forgotten so
 * the next card or reconnect retries; a request for an idle time older than the one cached keeps the newer result. */
export function readSubagentSummary(list: ListMessages, sessionID: string, idle: number) {
  const cached = cache.get(sessionID)
  if (cached && cached.idle >= idle) return cached.result
  const result = slot(() => read(list, sessionID))
  cache.set(sessionID, { idle, result })
  result.catch(() => {
    if (cache.get(sessionID)?.result === result) cache.delete(sessionID)
  })
  return result
}

/** For tests, between tests: forget every cached summary and any read a test left waiting. */
export function resetSubagentSummaries() {
  cache.clear()
  slots.active = 0
  slots.waiting.length = 0
}
