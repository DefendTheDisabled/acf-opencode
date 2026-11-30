// CP-ocp-115: scripted local model, not a replacement for the agent loop, permissions, or Interlink.
import { createHash, randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { wrapSystemUpdate } from "../../../../../ai/src/protocols/shared"
import { object, port } from "./manifest"

/** `copy`: a copied third home, which reaches the model on its own address (CP-115 copy plans, labelled deviation). */
export type Side = "a" | "b" | "copy"
export const sides: readonly Side[] = ["a", "b", "copy"]
export type Tool = "interlink" | "session_status"
export const fixtureModel = { providerID: "fixture", id: "scripted" } as const
export const fixtureAgent = "fixture"
export const nativeRestartText = "The server restarted while you were working. Continue from where you left off without repeating completed work."

type ResolvedReply = { readonly text: string } | { readonly tool: Tool; readonly args: unknown }
/**
 * One planned provider rejection, consumed like any step and never a fixture failure. A bodied HTTP 400 whose message
 * matches none of native's overflow, auth, policy, quota or rate patterns classifies as a non-retryable invalid request
 * (`ai/src/provider-error.ts`), so native sends no second request and stores `400 <message>`.
 */
export type ScriptedRejection = { readonly error: { readonly status: 400; readonly message: string } }
type Reply = ResolvedReply | { readonly tool: Tool; readonly resolve: () => Promise<unknown> } | ScriptedRejection
/**
 * A native notice's whole input: its header item and its producer's body, exact except native timestamps. `before` and
 * `after` surround the body's one timestamp; `spans` is the body's fixed text between any number of timestamps (none:
 * the body itself, as the copy rule's notices have; two: an exposed expiry's send and stop times).
 */
type ExactNotice =
  | { readonly task: string; readonly before: string; readonly after: string }
  | { readonly task: string; readonly spans: readonly string[] }
type NoticeCue = ExactNotice & { readonly role: "notice"; readonly paired?: { readonly label: string; readonly cue: ExactNotice } }
type ReconcileCue = { readonly role: "reconcile-return"; readonly spans: readonly [string, string, string] }
type FixtureInputCue = {
  readonly role: "fixture-input"
  readonly text: string
  readonly peer?: { readonly kind: "task" | "message" | "return" | "notice"; readonly from: string; readonly clockLabel?: string; readonly task?: string }
}
export type CancelText = { readonly task: string; readonly accepted: string; readonly pending: string }
type CancelShape = "inline" | "pending"
type CancelContinuation = CancelText & { readonly role: "cancel-continuation"; readonly after: string }
type AcceptedCancelNotice = { readonly role: "accepted-cancel-notice"; readonly task: string; readonly text: string }
export const acceptedCancelReply = "Fixture accepted cancel read"
/**
 * A plan's designed alternatives for one waking input (K-CTL-6's two orders at A): each a complete exact cue of its
 * own; the request must match exactly one, and the observation names which. Not a looser match: no alternative is
 * relaxed, and one input matching both is refused.
 */
type AlternativeCue = FixtureInputCue | ReconcileCue | NoticeCue
type EitherCue = { readonly role: "either"; readonly options: readonly { readonly name: string; readonly cue: AlternativeCue }[] }
/** A peer item by its exact header and body; any of `cues` (a sender's project may print as its label or its stored ID). */
type PeerItemCues = readonly Pick<FixtureInputCue, "text" | "peer">[]
/**
 * One exact waking input a plain cue may require (NH12 (f)'s two designed orders), data only:
 * `item`: a peer item, exactly one of `cues`;
 * `round`: a reconcile round whose first line is exactly `head`'s spans around one native time and whose one line
 * naming `task` is exactly one of `lines`' span forms (timed or not). Other tasks' lines are not this cue's.
 */
export type ExactPeerInput =
  | { readonly name: string; readonly kind: "item"; readonly cues: PeerItemCues }
  | { readonly name: string; readonly kind: "round"; readonly head: readonly string[]; readonly task: string
    readonly lines: readonly (readonly string[])[] }
/**
 * One exact passive native input a side's requests may carry beside their cues (`allowPassive`). It wakes nothing,
 * but native promotes it with whatever is pending, or into a continuation of a running turn. Data only:
 * `peer`: a peer item, exactly one of `cues`, with native's `history` phrase on its label line (`matchesHistoryInput`);
 * `notice`: a local notice for `task` (header item and time), whose body is `before`, one native time, `between`, a
 * whole positive count and `after`;
 * `round`: a bare reconcile notice whose first body line is exactly `head`'s spans around one native time and whose one
 * other line names `task` and is exactly one of `lines`' span forms.
 * `repeats`: the product may write several distinct inputs of this form (a round's notice is per round, not deduped);
 * without it, at most one such input reaches the model on its side.
 */
export type PassiveInput = (
  | { readonly name: string; readonly kind: "peer"; readonly cues: PeerItemCues; readonly history: string }
  | { readonly name: string; readonly kind: "notice"; readonly task: string; readonly before: string; readonly between: string
    readonly after: string }
  | { readonly name: string; readonly kind: "round"; readonly head: readonly string[]; readonly task: string
    readonly lines: readonly (readonly string[])[] }
) & { readonly repeats?: true }
/** What makes an input a plain cue's own: its text, never `excludes`, and, when set, exactly one `exact` input. */
type PlainSpec = { readonly text: string; readonly excludes?: string; readonly exact?: readonly ExactPeerInput[] }

export type Intent = {
  readonly label: string
  readonly cue:
    /**
     * `paired`: another armed plain cue for the same session that native may promote into the same turn (two inputs
     * arriving together). Alone, each matches its own input; together, the unanswered batch must hold exactly two
     * inputs, one matching each, and one answer (the last input's) consumes both.
     * `excludes`: an input containing this text is never this cue's own input.
     * `exact`: the cue's own input must also be exactly one of these; the observation names which (`alternative`).
     * `paired` carries the other cue's own `PlainSpec`, so the other input is classified exactly as that cue would.
     * A side's allowed passive inputs (`allowPassive`) are removed from every request before any cue is matched.
     */
    | ({ readonly role: "user"; readonly paired?: PlainSpec & { readonly label: string } } & PlainSpec)
    | { readonly role: "title"; readonly text: string; readonly peer?: FixtureInputCue["peer"] }
    | { readonly role: "tool"; readonly after: string }
    /**
     * `from`: a copy resumes its source's interrupted call; the call was observed on the source's own address.
     * `environment`: native's exact changed-environment update (`instructions/builtins.ts:66-70`), which follows the
     * restart marker when the resuming home's folders differ from the session's last recorded ones (a copy's do).
     */
    | { readonly role: "native-restart"; readonly after: string; readonly from?: Side; readonly environment?: string }
    | CancelContinuation
    | AcceptedCancelNotice
    | NoticeCue
    | ReconcileCue
    | FixtureInputCue
    | EitherCue
  readonly reply: Reply
  readonly expectRemoteField?: boolean
  readonly expectInterlink?: boolean
  readonly hold?: Promise<void>
}

function content(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value
    .flatMap((part: unknown) => {
      if (typeof part !== "object" || part === null) return []
      const item = object(part)
      return item.type === "text" && typeof item.text === "string" ? [item.text] : []
    })
    .join("\n")
}

function exactToolText(value: unknown) {
  if (typeof value === "string") return value
  if (!Array.isArray(value) || value.length !== 1) return undefined
  const part = object(value[0])
  return part.type === "text" && typeof part.text === "string" ? part.text : undefined
}

/**
 * The restart marker as the whole user input, or, with `environment`, the marker followed by native's changed-environment
 * update exactly as the chat route lowers a mid-conversation system message: appended to the preceding user text with one
 * newline, or as its own text part when it carries cache control (`ai/src/protocols/openai-chat.ts:697-738`).
 */
export function restartInput(value: unknown, environment?: string) {
  if (environment === undefined) return exactToolText(value) === nativeRestartText
  const update = wrapSystemUpdate([{ text: environment }])
  if (typeof value === "string") return value === `${nativeRestartText}\n${update}`
  if (!Array.isArray(value) || value.length !== 2) return false
  const texts = value.map(object).map((part) => part.type === "text" && typeof part.text === "string" ? part.text : undefined)
  return texts[0] === nativeRestartText && texts[1] === update
}

/** Inspect actual product requests. A marker in earlier history, or a named but unavailable tool, is not evidence. */
export function matchIntent(input: unknown, step: Intent, previousCall?: number): ReturnType<typeof matchOne> & { readonly alternative?: string } {
  const cue = step.cue
  if (cue.role !== "either") return matchOne(input, step, previousCall)
  if (cue.options.length < 2 || new Set(cue.options.map((option) => option.name)).size !== cue.options.length ||
    cue.options.some((option) => option.cue.role === "notice" && option.cue.paired))
    throw new Error("Designed alternatives need two or more distinct, unpaired exact cues")
  const matched = cue.options.flatMap((option) => {
    try {
      return [{ name: option.name, result: matchOne(input, { ...step, cue: option.cue }, previousCall) }]
    } catch {
      return []
    }
  })
  if (matched.length !== 1) throw new Error("Latest native input does not match exactly one designed alternative")
  return { ...matched[0]!.result, alternative: matched[0]!.name }
}

function matchOne(input: unknown, step: Intent, previousCall?: number) {
  const body = object(input)
  if (body.model !== fixtureModel.id || body.stream !== true || !Array.isArray(body.messages))
    throw new Error("Expected the scripted model and streamed chat messages")
  const messages = body.messages.map(object)
  const tail = messages.findLast((message) => message.role === "user" || message.role === "tool")
  const text = tail?.role === "user" ? content(tail.content) : ""
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : []
  // Native title preparation runs concurrently with the actual first turn and embeds the same first input.
  const title =
    tools.length === 0 &&
    /^Here is the first message of the conversation:\n\n<message>\n([\s\S]+)\n<\/message>\n\nReply with only the title\.$/.exec(
      text,
    )
  const cue = step.cue
  const matchedCall = (message: Record<string, unknown> | undefined) =>
    previousCall !== undefined && message?.role === "tool" && message.tool_call_id === `FixtureCall${previousCall}`
  let noticeItem: string | undefined
  let cancelShape: CancelShape | undefined
  let pairedLabel: string | undefined
  let pairedLast: boolean | undefined
  let exactName: string | undefined
  // The turn's unanswered native batch: separate user messages, or one text carrying several Interlink headers.
  const batch = (split: RegExp) => {
    const boundary = messages.findLastIndex((message) => message.role === "assistant" || message.role === "tool")
    return messages.slice(boundary + 1).filter((message) => message.role === "user")
      .flatMap((message) => content(message.content).split(split))
  }
  if (cue.role === "cancel-continuation") {
    const latestTool = messages.findLast((message) => message.role === "tool")
    if (matchedCall(latestTool)) {
      const output = exactToolText(latestTool?.content)
      if (tail === latestTool && output === cue.pending) cancelShape = "pending"
      else if (tail?.role === "user" && output === cue.accepted) {
        noticeItem = cancelOutcomeItem(text, cue.task, cue.accepted)
        if (noticeItem) cancelShape = "inline"
      }
    }
  } else if (cue.role === "accepted-cancel-notice") {
    noticeItem = cancelOutcomeItem(text, cue.task, cue.text)
  }
  const matches = (() => {
    switch (cue.role) {
      case "title": return title && (cue.peer ? matchesFixtureInput(title[1], cue) :
        (title[1] === cue.text || title[1]?.endsWith(`\n${cue.text}`)))
      case "user": {
        if (!cue.paired) {
          if (title || !ownInput(cue, text)) return false
          exactName = exactInputName(cue, text)
          return true
        }
        if (title) return false
        const inputs = batch(/\n(?=\[Interlink )/)
        const paired = cue.paired
        if (inputs.length === 1) {
          if (!ownInput(cue, inputs[0]!) || ownInput(paired, inputs[0]!)) return false
          exactName = exactInputName(cue, inputs[0]!)
          return true
        }
        const own = inputs.flatMap((input, index) => ownInput(cue, input) ? [index] : [])
        const other = inputs.flatMap((input, index) => ownInput(paired, input) ? [index] : [])
        if (inputs.length !== 2 || own.length !== 1 || other.length !== 1 || own[0] === other[0]) return false
        pairedLabel = paired.label
        pairedLast = own[0] === 1
        exactName = exactInputName(cue, inputs[own[0]!]!)
        return true
      }
      case "fixture-input": return !title && matchesFixtureInput(exactToolText(tail?.content) ?? "", cue) && tail?.role === "user"
      case "tool": return matchedCall(tail)
      case "native-restart": return tail?.role === "user" && restartInput(tail.content, cue.environment) &&
        matchedCall(messages.findLast((message) => message.role === "tool"))
      case "reconcile-return": return tail?.role === "user" && matchesReconcileReturn(exactToolText(tail.content) ?? "", cue.spans)
      case "notice": {
        if (!cue.paired) return matchesNotice(text, cue)
        // Only the two named retirement notices may be co-promoted. Check the unanswered native batch,
        // whether the provider sees separate user messages or one text with both native headers.
        const boundary = messages.findLastIndex((message) => message.role === "assistant" || message.role === "tool")
        const inputs = messages.slice(boundary + 1).filter((message) => message.role === "user")
          .flatMap((message) => content(message.content).split(/\n(?=\[Interlink notice · task )/))
        const peer = cue.paired.cue
        if (inputs.length === 1) return matchesNotice(inputs[0], cue)
        if (inputs.length !== 2 || inputs.filter((input) => matchesNotice(input, cue)).length !== 1 ||
          inputs.filter((input) => matchesNotice(input, peer)).length !== 1) return false
        pairedLabel = cue.paired.label
        return true
      }
      case "cancel-continuation": return cancelShape !== undefined
      case "accepted-cancel-notice": return noticeItem !== undefined
      case "either": return false
    }
  })()
  if (!matches) throw new Error("Latest native input does not match the scripted case cue")
  const offered = (name: Tool) =>
    tools.map(object).find((tool) => {
      if (tool.type !== "function") return false
      return object(tool.function).name === name
    })
  if ("tool" in step.reply && !offered(step.reply.tool)) throw new Error("The model was not offered the scripted tool")
  const interlink = offered("interlink")
  if (step.expectInterlink !== undefined && Boolean(interlink) !== step.expectInterlink)
    throw new Error("Native Interlink tool visibility differs from the project-policy control")
  const parameters = interlink ? object(object(interlink.function).parameters) : undefined
  const properties = parameters?.properties ? object(parameters.properties) : undefined
  const remoteField = Boolean(properties && Object.hasOwn(properties, "service"))
  if (step.expectRemoteField !== undefined && remoteField !== step.expectRemoteField)
    throw new Error("Unexpected remote service field on the model's tool schema")
  return { remoteField, ...(noticeItem === undefined ? {} : { noticeItem }), ...(cancelShape ? { cancelShape } : {}),
    ...(pairedLabel ? { pairedLabel } : {}), ...(pairedLast === undefined ? {} : { pairedLast }),
    ...(exactName === undefined ? {} : { alternative: exactName }) }
}

/** A plain cue's own input: its text, not `excludes`, and with `exact`, exactly one of those inputs. */
function ownInput(spec: PlainSpec, input: string) {
  return input.includes(spec.text) && (spec.excludes === undefined || !input.includes(spec.excludes)) &&
    (spec.exact === undefined || spec.exact.filter((exact) => exactPeerInput(input, exact)).length === 1)
}

function exactInputName(spec: PlainSpec, input: string) {
  return spec.exact?.find((exact) => exactPeerInput(input, exact))?.name
}

function exactPeerInput(input: string, exact: ExactPeerInput) {
  if (exact.kind === "item") return exact.cues.some((cue) => matchesFixtureInput(input, cue))
  if (!isReconcileNotice(input)) return false
  const [, head, ...lines] = input.split("\n")
  if (head === undefined || !timedBody(head, exact.head)) return false
  const own = lines.filter((line) => line.includes(exact.task))
  return own.length === 1 && exact.lines.some((spans) => timedBody(own[0]!, spans))
}

/** How many lines `passive` spans when its exact input starts at `lines[at]`, else 0. */
function passiveAt(lines: readonly string[], at: number, passive: PassiveInput) {
  if (!lines[at]?.startsWith("[Interlink ")) return 0
  if (passive.kind === "peer") {
    for (const cue of passive.cues) {
      const span = 1 + cue.text.split("\n").length
      if (at + span <= lines.length && matchesHistoryInput(lines.slice(at, at + span).join("\n"), cue, passive.history)) return span
    }
    return 0
  }
  if (passive.kind === "notice") {
    if (at + 2 > lines.length || noticeHeader.exec(lines[at]!)?.[1] !== passive.task) return 0
    const body = lines[at + 1]!
    const timeLength = "2000-01-01 00:00 +00:00".length
    if (!body.startsWith(passive.before) || !timeText.test(body.slice(passive.before.length, passive.before.length + timeLength))) return 0
    const rest = body.slice(passive.before.length + timeLength)
    if (!rest.startsWith(passive.between) || !rest.endsWith(passive.after)) return 0
    return /^[1-9][0-9]*$/.test(rest.slice(passive.between.length, rest.length - passive.after.length)) ? 2 : 0
  }
  if (at + 3 > lines.length || !bareNoticeHeader.test(lines[at]!) || !timedBody(lines[at + 1]!, passive.head)) return 0
  // The round's only finding: it ends here (another task's line would follow it in the same round).
  if (at + 3 < lines.length && !lines[at + 3]!.startsWith("[Interlink ")) return 0
  const line = lines[at + 2]!
  return line.includes(passive.task) && passive.lines.some((spans) => timedBody(line, spans)) ? 3 : 0
}

/** A whole native input that is exactly `passive` (as `stripPassives` finds it), for binding a served one to its record. */
export function isPassiveText(text: string, passive: PassiveInput) {
  const lines = text.split("\n")
  return passiveAt(lines, 0, passive) === lines.length
}

/** The exact text of one served passive input, as a digest: what its stored native record is later compared with. */
export function passiveDigest(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/**
 * A request with a side's allowed passive inputs removed from its unanswered batch (`allowPassive`): each is found by
 * its exact lines wherever it sits, as its own message or joined with others, and `found` records each occurrence with
 * its exact text. A message holding nothing else is dropped; one holding other inputs keeps exactly their text. Earlier
 * history (before the last assistant or tool message) is never touched or counted. Messages without a passive input are
 * unchanged. `onlyPassives`: a well-framed request whose whole unanswered batch was passive inputs after an assistant
 * reply; never after a tool result, whose continuation must still meet its own exact completion cue.
 */
export function stripPassives(input: unknown, passives: readonly PassiveInput[]) {
  const body = object(input)
  const none = { body: input, found: [] as { readonly name: string; readonly text: string }[], onlyPassives: false }
  if (!Array.isArray(body.messages)) return none
  const messages = body.messages.map(object)
  const boundary = messages.findLastIndex((message) => message.role === "assistant" || message.role === "tool")
  const found: { readonly name: string; readonly text: string }[] = []
  const kept: Record<string, unknown>[] = []
  let removed = false
  messages.forEach((message, index) => {
    if (index <= boundary || message.role !== "user") return void kept.push(message)
    const lines = content(message.content).split("\n")
    const left: string[] = []
    let at = 0
    let hit = false
    while (at < lines.length) {
      const matched = passives.flatMap((passive) => {
        const span = passiveAt(lines, at, passive)
        return span ? [{ passive, span }] : []
      })
      if (matched.length > 1) throw new Error("A passive input matches more than one allowed form")
      if (matched.length === 1) {
        found.push({ name: matched[0]!.passive.name, text: lines.slice(at, at + matched[0]!.span).join("\n") })
        at += matched[0]!.span
        hit = true
        continue
      }
      left.push(lines[at]!)
      at++
    }
    if (!hit) return void kept.push(message)
    removed = true
    if (left.length) kept.push({ ...message, content: left.join("\n") })
  })
  if (!found.length) return none
  const framed = body.model === fixtureModel.id && body.stream === true
  const onlyPassives = framed && removed && kept.length === boundary + 1 && kept.at(-1)?.role === "assistant"
  return { body: { ...body, messages: kept }, found, onlyPassives }
}

const noticeHeader =
  /^\[Interlink notice · task (msg_[A-Za-z0-9_-]+) · \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}\]$/
const timeText = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}$/
const bareNoticeHeader = /^\[Interlink notice · \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}\]$/

export function isReconcileNotice(input: string) {
  const newline = input.indexOf("\n")
  return newline >= 0 && bareNoticeHeader.test(input.slice(0, newline)) && input.slice(newline + 1).startsWith("Reconciled with ")
}

/** Reconcile pages have a bare header and one outcome line for the only commissioned task. */
export function matchesReconcileReturn(input: string, [before, between, after]: ReconcileCue["spans"]) {
  if (!isReconcileNotice(input)) return false
  const timeLength = "2000-01-01 00:00 +00:00".length
  const body = input.slice(input.indexOf("\n") + 1)
  if (!body.startsWith(before) || !timeText.test(body.slice(before.length, before.length + timeLength))) return false
  const rest = body.slice(before.length + timeLength)
  return rest.startsWith(between) && timeText.test(rest.slice(between.length, between.length + timeLength)) &&
    rest.slice(between.length + timeLength) === after
}

/** Full native input, not a substring cue. Only the producer's fresh item and clock fields vary. */
/**
 * A passive peer input, stored and never sent to the model: native appends its history phrase to the label line
 * (`il/rows.ts:360`, `${label} ${history}\n${prompt}`); apart from that phrase, exactly the cue.
 */
export function matchesHistoryInput(input: string, cue: Pick<FixtureInputCue, "text" | "peer">, history: string) {
  const line = input.indexOf("\n")
  const suffix = ` ${history}`
  if (line < 0 || !input.slice(0, line).endsWith(suffix)) return false
  return matchesFixtureInput(`${input.slice(0, line - suffix.length)}${input.slice(line)}`, cue)
}

export function matchesFixtureInput(input: string, cue: Pick<FixtureInputCue, "text" | "peer">) {
  const peer = cue.peer
  if (!peer) return input === cue.text
  const newline = input.indexOf("\n")
  if (newline < 0 || input.slice(newline + 1) !== cue.text) return false
  const prefix = `[Interlink ${peer.kind} · from ${peer.from} · `
  const header = input.slice(0, newline)
  if (!header.startsWith(prefix) || !header.endsWith("]")) return false
  const field = header.slice(prefix.length, -1)
  const nativeClock = (value: string) => {
    const [received, sent, ...extra] = value.split(" · sent ")
    if (extra.length || !timeText.test(received)) return false
    if (sent === undefined) return true
    if (peer.clockLabel === undefined) return false
    const suffix = ` (${peer.clockLabel}'s clock)`
    return sent.endsWith(suffix) && timeText.test(sent.slice(0, -suffix.length))
  }
  if (peer.kind === "message") return nativeClock(field)
  const task = /^task (msg_[A-Za-z0-9_-]+) · (.+)$/.exec(field)
  return task !== null && (peer.task === undefined ? peer.kind === "task" : task[1] === peer.task) && nativeClock(task[2])
}

export function matchesNotice(input: string, cue: ExactNotice) {
  const [header, body, ...extra] = input.split("\n")
  // Except for the native timestamps, require the entire input: header item, producer's body, nothing appended.
  return extra.length === 0 && noticeHeader.exec(header)?.[1] === cue.task && body !== undefined &&
    timedBody(body, "spans" in cue ? cue.spans : [cue.before, cue.after])
}

/** The body is exactly its fixed spans in order, each pair separated by one native timestamp. */
function timedBody(body: string, spans: readonly string[]) {
  const timeLength = "2000-01-01 00:00 +00:00".length
  if (!spans.length || !body.startsWith(spans[0]!)) return false
  let at = spans[0]!.length
  for (const span of spans.slice(1)) {
    if (!timeText.test(body.slice(at, at + timeLength))) return false
    at += timeLength
    if (body.slice(at, at + span.length) !== span) return false
    at += span.length
  }
  return at === body.length
}

export function cancelOutcomeItem(text: string, task: string, outcome: string) {
  const [header, body, ...extra] = text.split("\n")
  if (extra.length || body !== outcome) return
  // Natively the header names the newly minted cancel item, not its target. Preserve and compare that ID to the
  // actual accepted cancel row after the response; the exact body names the target and the tool ordinal ties this turn.
  const item = noticeHeader.exec(header)?.[1]
  return item !== task ? item : undefined
}

export function cancelFollowup(step: Intent, shape: CancelShape | undefined): Intent | undefined {
  const cue = step.cue
  if (cue.role !== "cancel-continuation" || shape !== "pending") return
  return {
    label: `${step.label}-Accepted`,
    cue: { role: "accepted-cancel-notice", task: cue.task, text: cue.accepted },
    reply: { text: acceptedCancelReply },
  }
}

export const scriptedRejectionMessage = "FixtureScriptedRejection"
/** Bound on a held request's connection (seconds): longer than any planned hold, finite if a controller never releases. */
const heldRequestSeconds = 120

/** The exact planned rejection body: the `{error:{message}}` layout native decodes. */
function assertRejection(reply: ScriptedRejection) {
  if (Object.keys(reply).length !== 1 || Object.keys(reply.error).length !== 2 || reply.error.status !== 400 ||
    reply.error.message !== scriptedRejectionMessage)
    throw new Error("Only the one pinned scripted rejection is commissioned")
}

export function rejectionResponse(reply: ScriptedRejection) {
  assertRejection(reply)
  return new Response(JSON.stringify({ error: { message: reply.error.message } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  })
}

export async function resolveReply(reply: Exclude<Reply, ScriptedRejection>): Promise<ResolvedReply> {
  // A receiver can read the task before the sender records the tool success that supplies its item ID.
  // Resolve these arguments only for a matched real input, never guess the ID or synthesize a receipt.
  return "resolve" in reply ? { tool: reply.tool, args: await reply.resolve() } : reply
}

export function streamResponse(reply: ResolvedReply, call: number) {
  // Ordered exactly as a chat-completions streaming provider: arguments before tool finish, usage after finish.
  const choices = (delta: object, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
  })
  const chunks =
    "tool" in reply
      ? [
          choices({
            role: "assistant",
            tool_calls: [
              { index: 0, id: `FixtureCall${call}`, type: "function", function: { name: reply.tool, arguments: "" } },
            ],
          }),
          choices({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(reply.args) } }] }),
          choices({}, "tool_calls"),
        ]
      : [choices({ role: "assistant", content: reply.text }), choices({}, "stop")]
  return new Response(
    [...chunks, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  )
}

export function modelConfig(origin: string, side: Side, password: string, enabled: boolean) {
  const url = new URL(origin)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !port(Number(url.port)) || url.origin !== origin)
    throw new Error("Scripted model must use its explicit loopback origin")
  return {
    update: "disable",
    model: `${fixtureModel.providerID}/${fixtureModel.id}`,
    default_agent: fixtureAgent,
    interlink: { enabled },
    providers: {
      [fixtureModel.providerID]: {
        name: "Fixture",
        // Native built-in provider: unlike an aisdk: package this never asks the child to install an SDK.
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${origin}/${side}/v1`, apiKey: password },
        models: {
          [fixtureModel.id]: {
            name: "Scripted",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: { input: 0, output: 0 },
            limit: { context: 100_000, output: 10_000 },
          },
        },
      },
    },
    agents: {
      [fixtureAgent]: {
        mode: "primary",
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "interlink", resource: "*", effect: "allow" },
          { action: "session_status", resource: "*", effect: "allow" },
        ],
      },
    },
  }
}

/** Created explicitly by the run controller. No socket starts at import. */
export function scriptedModel(modelPort: number) {
  if (!port(modelPort)) throw new Error("Expected the manifest's model port")
  const password = randomBytes(32).toString("base64url")
  const queue: Record<Side, Intent[]> = { a: [], b: [], copy: [] }
  const observations: {
    side: Side; label: string; remoteField: boolean; call: number; noticeItem?: string; cancelShape?: CancelShape
    alternative?: string; passives?: readonly { readonly name: string; readonly digest: string }[]; passive?: true
  }[] = []
  /** A side's allowed passive inputs (`allowPassive`) and the optional reply for a request that carries only them. */
  const passiveAllowance: Record<Side, { readonly label: string; readonly passives: readonly PassiveInput[]; readonly reply: string } | undefined> =
    { a: undefined, b: undefined, copy: undefined }
  /**
   * A form the product writes at most once (no `repeats`) reaches the model at most once per side, whatever it rode
   * with: a later batch holding it again (after an answered boundary) is a second input, refused. A repeating form may
   * arrive any number of times, each a distinct native input; its stored records are counted when they are bound. Earlier
   * history replayed before the boundary is never counted.
   */
  const passivesServed: Record<Side, Set<string>> = { a: new Set(), b: new Set(), copy: new Set() }
  const servePassives = (side: Side, found: readonly { readonly name: string }[]) => {
    for (const { name } of found) passivesServed[side].add(name)
  }
  const servedRecord = (found: readonly { readonly name: string; readonly text: string }[]) =>
    found.map(({ name, text }) => ({ name, digest: passiveDigest(text) }))
  const failures: { side: Side; expected?: string; reason: string }[] = []
  /** What was actually answered for a matched step, after any hold: a match alone is not a served response. */
  const responses: { side: Side; label: string; call: number; sent: "rejection" | "stream" | "closed" }[] = []
  const labels = new Set<string>()
  const closing = new AbortController()
  let next = 1
  function enqueue(side: Side, ...steps: Intent[]) {
    for (const step of steps) {
      if (("text" in step.cue && !step.cue.text.trim()) || !/^Fixture[A-Za-z0-9-]+$/.test(step.label) || labels.has(step.label))
        throw new Error("Fixture model needs a distinct label and exact native input cue")
      if ("error" in step.reply) assertRejection(step.reply)
      labels.add(step.label)
      queue[side].push(step)
    }
  }
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: modelPort,
    reusePort: false,
    async fetch(request, server) {
      const url = new URL(request.url)
      const side = /^\/(a|b|copy)\/v1\/chat\/completions$/.exec(url.pathname)?.[1] as Side | undefined
      if (request.method !== "POST" || side === undefined || url.search) return new Response(null, { status: 404 })
      if (request.headers.get("authorization") !== `Bearer ${password}`) return new Response(null, { status: 401 })
      try {
        const body = await request.text()
        if (body.length > 2_000_000) throw new Error("Fixture request exceeds its bound")
        const parsed: unknown = JSON.parse(body)
        // A side's allowed passive inputs ride with whatever native promotes; each is removed before any cue is
        // matched, once per side. With no allowance the request is matched exactly as sent.
        const allowance = passiveAllowance[side]
        const stripped = allowance ? stripPassives(parsed, allowance.passives)
          : { body: parsed, found: [] as { readonly name: string; readonly text: string }[], onlyPassives: false }
        const found = stripped.found
        const once = found.filter(({ name }) => !allowance?.passives.find((passive) => passive.name === name)?.repeats)
        if (new Set(once.map(({ name }) => name)).size !== once.length || once.some(({ name }) => passivesServed[side].has(name)))
          throw new Error("A passive input reached the model twice")
        const decoded = stripped.body
        // Independent sessions in one home can make concurrent model requests. The request itself must select one
        // distinct armed cue, not win a test-defined order that OpenCode does not promise.
        const matches = queue[side].flatMap((step, index) => {
          const cue = step.cue
          // Only the copy may name a call observed on another (its source's) address.
          const from = cue.role === "native-restart" && cue.from !== undefined && side === "copy" ? cue.from : side
          const previous =
            "after" in cue ? observations.find((prior) => prior.side === from && prior.label === cue.after) : undefined
          try {
            return [{ step, index, ...matchIntent(decoded, step, previous?.call) }]
          } catch {
            return []
          }
        })
        if (matches[0]?.pairedLabel) {
          const [first, second] = matches
          const left = first?.step.reply
          const right = second?.step.reply
          // Plain paired cues (two plan replies, each its own text) answer with the last input's reply; notices share one.
          const plain = first?.step.cue.role === "user" && second?.step.cue.role === "user"
          if (matches.length !== 2 || first.pairedLabel !== second?.step.label || second.pairedLabel !== first.step.label ||
            !left || !right || !("text" in left) || !("text" in right) || (!plain && left.text !== right.text) ||
            (plain && first.pairedLast === second.pairedLast) || first.step.hold || second.step.hold)
            throw new Error("Paired native notices did not match their two exact armed responses")
          servePassives(side, found)
          const call = next++
          for (const match of matches.toReversed()) queue[side].splice(match.index, 1)
          for (const match of matches) observations.push({ side, label: match.step.label, remoteField: match.remoteField, call,
            ...(plain ? { paired: match.step.cue.role === "user" ? match.step.cue.paired?.label : undefined } : {}),
            ...(found.length ? { passives: servedRecord(found) } : {}),
            ...(match.alternative === undefined ? {} : { alternative: match.alternative }) })
          const answer = streamResponse(plain && second.pairedLast ? right : left, call)
          for (const match of matches) responses.push({ side, label: match.step.label, call, sent: "stream" })
          return answer
        }
        if (matches.length === 0 && allowance && stripped.onlyPassives) {
          // A request whose whole unanswered batch was allowed passive inputs (they arrived while the session's turn ran,
          // and native continued it): answered by the allowance's optional reply, never as an armed cue's input.
          servePassives(side, found)
          const call = next++
          observations.push({ side, label: allowance.label, remoteField: false, call, passive: true, passives: servedRecord(found) })
          responses.push({ side, label: allowance.label, call, sent: "stream" })
          return streamResponse({ text: allowance.reply }, call)
        }
        if (matches.length !== 1) throw new Error("Model request did not match exactly one armed native case step")
        const { step, index, remoteField, noticeItem, cancelShape, alternative } = matches[0]
        servePassives(side, found)
        queue[side].splice(index, 1)
        // Arm the distinct real notice before answering the pending turn, not during a later controller poll.
        const followup = cancelFollowup(step, cancelShape)
        if (followup) enqueue(side, followup)
        const call = next++
        observations.push({
          side,
          label: step.label,
          remoteField,
          call,
          ...(noticeItem === undefined ? {} : { noticeItem }),
          ...(cancelShape ? { cancelShape } : {}),
          ...(alternative === undefined ? {} : { alternative }),
          ...(found.length ? { passives: servedRecord(found) } : {}),
        })
        if (step.hold) {
          // A held request outlives Bun's default 10 s idle timer, which would reset it before any byte and reach
          // native as a transport failure rather than the planned answer. Bounded here; the controller releases it.
          server.timeout(request, heldRequestSeconds)
          await releaseOrClose(step.hold, closing.signal)
        }
        if (closing.signal.aborted) {
          responses.push({ side, label: step.label, call, sent: "closed" })
          return new Response(null, { status: 503 })
        }
        if ("error" in step.reply) {
          const answer = rejectionResponse(step.reply)
          responses.push({ side, label: step.label, call, sent: "rejection" })
          return answer
        }
        const answer = streamResponse(await resolveReply(step.reply), call)
        responses.push({ side, label: step.label, call, sent: "stream" })
        return answer
      } catch (error) {
        // Never copy request bodies or provider headers into errors. Parse errors may quote the actual input.
        failures.push({
          side,
          expected: queue[side].map((step) => step.label).join(", "),
          reason: error instanceof SyntaxError ? "Invalid fixture JSON" : "Scripted request rejected",
        })
        return new Response(null, { status: 400 })
      }
    },
  })
  const origin = `http://127.0.0.1:${modelPort}`
  return {
    password,
    config: (side: Side, enabled = true) => modelConfig(origin, side, password, enabled),
    /**
     * A copied home's configuration: exactly its source home's own, with only the model address moved to `/copy/v1`, so
     * each request reaches the queue of the home that sent it. A labelled fixture deviation: neither K nor N reads it.
     */
    copyConfig(source: unknown, from: "a" | "b", to: Side = "copy") {
      const enabled = object(object(source).interlink).enabled
      if (typeof enabled !== "boolean" || !isDeepStrictEqual(source, modelConfig(origin, from, password, enabled)))
        throw new Error("A copy's configuration must be its named source home's exact fixture configuration")
      // CP-ocp-114 §14.21's second copy of one source (a run with no B home) answers on the free `b` queue.
      if (to === from) throw new Error("A copy answers on a queue other than its source's")
      return modelConfig(origin, to, password, enabled)
    },
    enqueue,
    /**
     * The exact passive inputs a side's requests may carry (`stripPassives`): each is removed before any cue is matched,
     * at most once per side across answered requests, and a request carrying only them gets `reply`. One allowance per
     * side. Never required: a passive input that never arrives, or an unused reply, is not an unconsumed step.
     */
    allowPassive(side: Side, entry: { readonly label: string; readonly passives: readonly PassiveInput[]; readonly reply: string }) {
      const exact = (passive: PassiveInput) => passive.kind === "peer"
        ? passive.cues.length > 0 && !!passive.history.trim() && passive.cues.every((cue) => !!cue.text.trim() && !!cue.peer)
        : passive.kind === "notice"
          ? /^msg_[A-Za-z0-9_-]+$/.test(passive.task) && !!passive.before.trim() && !!passive.after.trim()
          : /^msg_[A-Za-z0-9_-]+$/.test(passive.task) && passive.head.length === 2 && passive.lines.length > 0 &&
            passive.lines.every((spans) => spans.length > 0 && spans.join("").includes(passive.task))
      if (!/^Fixture[A-Za-z0-9-]+$/.test(entry.label) || labels.has(entry.label) || passiveAllowance[side] !== undefined ||
        !entry.passives.length || new Set(entry.passives.map((passive) => passive.name)).size !== entry.passives.length ||
        !entry.passives.every(exact) || !entry.reply.trim())
        throw new Error("A passive allowance needs a distinct label, distinct exact passive inputs and a reply")
      labels.add(entry.label)
      passiveAllowance[side] = entry
    },
    abandonCompletion(side: Side, label: string) {
      // The driver calls this only after its exact owning process stopped at the planned cut.
      // Never hide a request that arrived, a distinct cue, or a not-yet-issued tool call.
      const index = queue[side].findIndex((step) => step.label === `${label}-Complete` && step.cue.role === "tool" && step.cue.after === label)
      if (index < 0 || !observations.some((step) => step.side === side && step.label === label))
        throw new Error("The interrupted native call has no exact unserved tool continuation")
      queue[side].splice(index, 1)
    },
    observations: () => observations.slice(),
    responses: () => responses.slice(),
    assertConsumed() {
      if (failures.length || sides.some((side) => queue[side].length))
        throw new Error("Scripted model mismatch or unconsumed step")
    },
    async close() {
      closing.abort()
      await host.stop(true)
      return { observations, failures, unconsumed: sides.flatMap((side) => queue[side]).map((step) => step.label) }
    },
  }
}

async function releaseOrClose(release: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return
  let end: () => void = () => {}
  try {
    await Promise.race([
      release,
      new Promise<void>((resolve) => {
        end = resolve
        signal.addEventListener("abort", end, { once: true })
      }),
    ])
  } finally {
    signal.removeEventListener("abort", end)
  }
}
