import type { ModelInfo, SessionMessageInfo, SessionInfo } from "@opencode/client"
import { lastAssistantWithUsage } from "@opencode/client/solid"
import { Locale } from "./locale"

type SessionNode = {
  id: string
  parentID?: string | null
}

/**
 * The subagent tree of `sessionID`'s family, root excluded. With `filter`, rows are kept by `keep`, and
 * `pin` (the session on screen) is always listed; ancestors of every listed row are added as `context`
 * rows, and connectors are computed over the listed rows only, so no `└─` points at a hidden row.
 */
export function sessionFamily<T extends SessionNode>(
  sessions: readonly T[],
  sessionID: string,
  filter?: { keep: (session: T) => boolean; pin?: string },
) {
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const current = byID.get(sessionID)
  if (!current) return []

  const children = new Map<string, T[]>()
  sessions.forEach((session) => {
    if (!session.parentID) return
    const group = children.get(session.parentID)
    if (group) group.push(session)
    else children.set(session.parentID, [session])
  })

  function root(session: T): T {
    const parent = session.parentID ? byID.get(session.parentID) : undefined
    return parent ? root(parent) : session
  }

  const top = root(current)
  const listed = new Set<string>()
  function list(session: T | undefined): void {
    if (!session || session.id === top.id || listed.has(session.id)) return
    listed.add(session.id)
    list(session.parentID ? byID.get(session.parentID) : undefined)
  }
  if (filter) {
    sessions.filter((session) => root(session).id === top.id && filter.keep(session)).forEach(list)
    const pinned = filter.pin ? byID.get(filter.pin) : undefined
    if (pinned && root(pinned).id === top.id) list(pinned)
  }

  function walk(parentID: string, ancestors: boolean[]): Array<{ session: T; prefix: string; context?: true }> {
    const group = (children.get(parentID) ?? []).filter((session) => !filter || listed.has(session.id))
    return group.flatMap((session, index) => {
      const last = index === group.length - 1
      const prefix =
        ancestors.length === 0
          ? ""
          : ancestors
              .slice(1)
              .map((ancestor) => (ancestor ? "   " : "│  "))
              .join("") + (last ? "└─ " : "├─ ")
      const row = filter && !filter.keep(session) ? { session, prefix, context: true as const } : { session, prefix }
      return [row, ...walk(session.id, [...ancestors, last])]
    })
  }

  return walk(top.id, [])
}

export function contextUsage(
  messages: ReadonlyArray<SessionMessageInfo>,
  models: ReadonlyArray<ModelInfo> | undefined,
  boundary?: string,
  figure?: SessionInfo["acfContextFigure"],
):
  | { tokens: number; percent: number | undefined; status?: NonNullable<SessionInfo["acfContextFigure"]>["status"] }
  | undefined {
  // Unknown owner figures use upstream's gauge, absent until an assistant has usage.
  if (figure && figure.figure > 0 && figure.status !== "released")
    return {
      tokens: figure.figure,
      percent: figure.limit > 0 ? Math.round((figure.figure / figure.limit) * 100) : undefined,
      status: figure.status,
    }
  const last = lastAssistantWithUsage(messages, boundary)
  if (!last) return
  const tokens =
    last.tokens.input + last.tokens.output + last.tokens.reasoning + last.tokens.cache.read + last.tokens.cache.write
  if (tokens <= 0) return
  const model = models?.find((model) => model.providerID === last.model.providerID && model.id === last.model.id)
  const limit = usageLimit(model?.limit)
  return {
    tokens,
    percent: limit ? Math.round((tokens / limit) * 100) : undefined,
  }
}

/**
 * The denominator of a context gauge: the input the model accepts, else its whole context window. A model
 * with a separate input limit cannot take a request beyond it, so 100% means the next request cannot fit.
 */
export function usageLimit(limit: { context?: number; input?: number } | undefined) {
  return limit?.input || limit?.context || undefined
}

export function formatContextUsage(tokens: number, percent?: number) {
  const value = Locale.number(tokens)
  return percent === undefined ? value : `${value} (${percent}%)`
}
