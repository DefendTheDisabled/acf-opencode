import type { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { formatSessionIdShort } from "./session-id"

/** Peer rows come from open tasks, not a widened native family or a history of message contacts. */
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

/** The caller's frozen issuing identity is not repainted from a later selection. Ages are as of the last read. */
export function openTaskLine(
  view: AcfInterlinkView.Info | undefined,
  sessionID?: string,
  options: { compact?: boolean } = {},
) {
  const tasks = view?.tasks.filter((task) => task.holder === (sessionID ?? view.root)) ?? []
  if (tasks.length === 0) return undefined
  const caller = (task: AcfInterlinkView.Task) => {
    const identity = task.other?.identity
    return (
      (identity ? AcfAgentIdentity.format(identity, identity.scope, { compact: true }) : undefined) ??
      task.sender ??
      "unknown caller"
    )
  }
  // The asks list has one row per question. Counts and distinct frozen callers leave the actual question readable;
  // task IDs and ages stay in the Sessions window's own-tasks line rather than forcing a middle-ellipsis over it.
  if (options.compact) return `Open tasks: ${tasks.length} from ${[...new Set(tasks.map(caller))].join(", ")}`
  return `Open tasks: ${tasks
    .map((task) => {
      const age = task.age < 60_000 ? "<1m" : `${Math.floor(task.age / 60_000)}m`
      return `${formatSessionIdShort(task.id)} from ${caller(task)} (${age})`
    })
    .join("; ")}`
}
