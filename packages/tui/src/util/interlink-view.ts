import type { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { interlinkPeerLabel } from "./interlink-sent"
import { Locale } from "./locale"
import { stringWidth } from "./string-width"

/** Bilateral open-task counterparts, independent of the window's historical contact map and the footer's count. */
export function interlinkPartners(view: AcfInterlinkView.Info | undefined) {
  return [
    ...new Set(
      view?.tasks.flatMap((task) => (task.other && task.other.sessionID !== view.root ? [task.other.sessionID] : [])) ??
        [],
    ),
  ]
}

/** Only sent work contributes, deduplicated against the native running-family count. */
export function interlinkCount(view: AcfInterlinkView.Info | undefined, running: ReadonlySet<string>) {
  return new Set(
    view?.tasks.filter((task) => task.sender === view.root && !running.has(task.holder)).map((task) => task.holder) ??
      [],
  ).size
}

/**
 * ACF: CP-ocp-113 (CP 2.16). The root's open tasks sent to sessions on other services, by service: never counted
 * among local sessions, never linked. Undefined when there are none.
 */
export function peerTaskLine(view: AcfInterlinkView.Info | undefined, width = Number.MAX_SAFE_INTEGER) {
  const sent = view?.peerTasks?.filter((task) => task.direction === "sent" && task.sessionID === view.root) ?? []
  if (sent.length === 0) return undefined
  const groups = new Map<string, { count: number; owed: number; unknown: number }>()
  for (const task of sent) {
    const group = groups.get(task.label) ?? { count: 0, owed: 0, unknown: 0 }
    groups.set(task.label, {
      count: group.count + 1,
      owed: group.owed + (task.delivery === "owed" ? 1 : 0),
      unknown: group.unknown + (task.delivery === "uncertain" ? 1 : 0),
    })
  }
  const line = `Sent to other services: ${sent.length} · ${[...groups]
    .map(
      ([label, group]) =>
        `${group.count} to ${label}${group.owed > 0 ? ` (${group.owed} not delivered yet)` : ""}${
          group.unknown > 0 ? ` (${group.unknown} delivery unknown)` : ""
        }`,
    )
    .join("; ")}`
  return Locale.truncateWidth(line, width)
}

/** The caller's frozen issuing identity is not repainted from a later selection. Ages are as of the last read. */
export function openTaskLine(
  view: AcfInterlinkView.Info | undefined,
  sessionID?: string,
  options: { compact?: boolean; title?: (id: string) => string | undefined; width?: number } = {},
) {
  const tasks = view?.tasks.filter((task) => task.holder === (sessionID ?? view.root)) ?? []
  if (tasks.length === 0) return undefined
  const groups = new Map<string, { id?: string; label: string; count: number; age: number }>()
  // ACF: CP-ocp-113 (CP 2.16): a task held for a session on another service is named by its service, as reported,
  // with no ID to title or open.
  const remote = new Map(
    (view?.peerTasks ?? []).filter((task) => task.direction === "held").map((task) => [task.id, task.label]),
  )
  for (const task of tasks) {
    const identity = task.other?.identity
    const peer = task.other === undefined && task.sender === undefined ? remote.get(task.id) : undefined
    // The agent's ID, never a configured name, as the sender's formatter writes it (row 4, a6fee87a §6.1).
    const label =
      (peer === undefined ? undefined : `${peer} (as reported)`) ??
      (identity
        ? AcfAgentIdentity.format({ ...identity, agentLabel: undefined }, identity.scope, { compact: true })
        : undefined) ??
      task.sender ??
      "unknown caller"
    const id = peer === undefined ? (task.other?.sessionID ?? task.sender) : undefined
    const key = JSON.stringify([id, label])
    const group = groups.get(key)
    groups.set(key, { id, label, count: (group?.count ?? 0) + 1, age: Math.max(group?.age ?? 0, task.age) })
  }
  const width = options.width ?? Number.MAX_SAFE_INTEGER
  const prefix = `Open tasks: ${tasks.length}${groups.size === 1 ? " from " : " · "}`
  const line =
    prefix +
    [...groups.values()]
      .map((group) => {
        const count = groups.size === 1 ? "" : `${group.count} from `
        const age = group.age < 60_000 ? "<1m" : `${Math.floor(group.age / 60_000)}m`
        const suffix = options.compact ? "" : ` (${group.count > 1 ? "oldest " : ""}${age})`
        const label = interlinkPeerLabel(
          group.label,
          group.id ? options.title?.(group.id) : undefined,
          Math.max(0, width - stringWidth(prefix) - stringWidth(count) - stringWidth(suffix)),
        )
        return `${count}${label}${suffix}`
      })
      .join("; ")
  // This is user context, not task addressing: keep the count/title first, and the actual question on its own line.
  return Locale.truncateWidth(line, width)
}
