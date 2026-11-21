// ACF CP-ocp-104 §2.3: reading an Interlink input for display. Everything here comes from the stored origin DTO
// (CP-ocp-103 §2.6, `metadata.acf.origin`), which the harness wrote at send; nothing is parsed from the input's text.
import type { ConfigEntry } from "@opencode/client"
import { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfOrigin } from "@opencode/schema/acf-origin"

export type InterlinkKind = "task" | "return" | "message"

export type InterlinkInput = {
  readonly kind: InterlinkKind
  /** A task's own ID, or the task a return or message cites. */
  readonly task?: string
  readonly sender: AcfOrigin.Sender
  /** When it was sent, epoch milliseconds. */
  readonly at: number
}

const kinds: ReadonlySet<string> = new Set<InterlinkKind>(["task", "return", "message"])

/**
 * A task, return or message another session sent through Interlink, or undefined for anything else: user input
 * (which carries a `user` origin where Interlink is on), the script's claimed messages, harness notices and every row
 * without an origin keep their own rendering.
 */
export function interlinkInput(message: {
  readonly type: string
  readonly metadata?: Readonly<Record<string, unknown>>
}): InterlinkInput | undefined {
  if (message.type !== "synthetic" && message.type !== "user") return undefined
  const origin = AcfOrigin.read(message.metadata)
  if (origin?.kind !== "agent" || origin.channel !== AcfOrigin.channels.interlink) return undefined
  if (origin.sender === undefined || origin.relation === undefined || !kinds.has(origin.relation.kind)) return undefined
  return {
    kind: origin.relation.kind as InterlinkKind,
    ...(origin.relation.task === undefined ? {} : { task: origin.relation.task }),
    sender: origin.sender,
    at: origin.at,
  }
}

/** ACF: CP-ocp-113 (CP 2.16): an input another service sent, as that service attested it. */
export type PeerInput = {
  readonly kind: InterlinkKind
  readonly task?: string
  /** The sending service's account of its session, worded by N's formatter at admission and never repainted. */
  readonly label: string
  readonly at: number
}

/**
 * ACF: CP-ocp-113 (CP 2.16; K 6). A task, return or message from a session on another service: the stored peer
 * origin (channel `interlink-peer`, `attested`, no `sender`), or undefined. A separate branch: native
 * `interlinkInput` and its first-hand navigation are unchanged, and nothing here can name a local session.
 */
export function peerInput(message: {
  readonly type: string
  readonly metadata?: Readonly<Record<string, unknown>>
}): PeerInput | undefined {
  if (message.type !== "synthetic" && message.type !== "user") return undefined
  const origin = AcfOrigin.read(message.metadata)
  if (origin?.kind !== "agent" || origin.channel !== AcfOrigin.channels.peer) return undefined
  if (origin.attested === undefined || origin.relation === undefined || !kinds.has(origin.relation.kind))
    return undefined
  return {
    kind: origin.relation.kind as InterlinkKind,
    ...(origin.relation.task === undefined ? {} : { task: origin.relation.task }),
    label: origin.attested.label,
    at: origin.at,
  }
}

/** "Interlink: task from workstation:daily, as reported by it": shown, never linked. */
export function peerHeading(input: PeerInput) {
  return `Interlink: ${input.kind} from ${input.label}, as reported by it`
}

/**
 * The sender as the harness names it everywhere (CP-ocp-103 §2.6, C-6): `agent:model@project:session`, with the
 * agent's ID, never its configured name, and the model its issuing call served. It matches the label the recipient's
 * model was given (`InterlinkIdentity.label` in Core).
 */
export function interlinkSender(identity: AcfAgentIdentity.Info) {
  return (
    AcfAgentIdentity.format({ ...identity, agentLabel: undefined }, identity.scope) ??
    `unknown agent@${identity.projectLabel ?? identity.projectID}:${identity.sessionID}`
  )
}

export function interlinkHeading(input: InterlinkInput) {
  return `Interlink: ${input.kind} ${interlinkSender(input.sender.identity)}`
}

/**
 * The opened row's note when the sender's issuing model is not known: the heading omits an unknown model, as the shared
 * formatter does, and the details say so rather than show the sender's later selection (CP-102's identity contract 5).
 */
export function interlinkModelNote(identity: AcfAgentIdentity.Info) {
  return identity.served.state === "unknown" ? "model unknown" : undefined
}

/** The task line under an opened row: what the input is to its task. */
export function interlinkTask(input: Pick<InterlinkInput, "kind" | "task">) {
  if (input.task === undefined) return undefined
  if (input.kind === "task") return `task ${input.task}`
  if (input.kind === "return") return `returns task ${input.task}`
  return `about task ${input.task}`
}

/**
 * What the sender wrote. An Interlink input's text is the harness's one-line label, then the sender's text
 * (CP-ocp-103 §2.5); the opened row shows that label's facts from the origin instead, so it drops the first line by
 * position. It never reads the label's content.
 */
export function interlinkBody(text: string) {
  const end = text.indexOf("\n")
  return end === -1 ? "" : text.slice(end + 1)
}

/**
 * Whether Interlink is on in a Location's configuration, folded as the server folds `interlink.enabled`
 * (`InterlinkConfig.read` in Core): documents in order, the last one that sets the key wins, unset is off. Undefined
 * while the configuration has not loaded (or its read failed): not known, which is neither on nor off (B3-01).
 */
export function interlinkOn(entries: ReadonlyArray<ConfigEntry> | undefined): boolean | undefined {
  if (entries === undefined) return undefined
  return entries.reduce<boolean>(
    (on, entry) =>
      entry.type === "document" && entry.info.interlink?.enabled !== undefined ? entry.info.interlink.enabled : on,
    false,
  )
}
