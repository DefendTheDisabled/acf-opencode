export * as InterlinkPeerGuard from "./guard.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Predicate } from "effect"
import { Config } from "../../../config.js"
import { InterlinkConfig } from "../config.js"
import { InterlinkNetworkFormat } from "../network/format.js"
import { AcfInterlink } from "../service.js"
import { InterlinkText } from "../text.js"

// ACF: CP-ocp-113 (C29; K 2.8.9; CP 2.15 and 8.10, C-1; slice 7). K's input guard, registered in `pre` before Core's
// input repair, which deletes every key a closed schema does not declare (`core/plugin/tool-input-repair.ts`). On a
// home whose enrolment fact is `absent` the tools carry today's schemas, so a `service` would be stripped and the call
// run locally (V4-H1): the guard refuses it first. Where the fact is present the remote fields are declared for the
// whole boot (C-1), repair keeps them, and the executor decides by K's state; the guard then passes. It reads route-
// bearing fields only, never prose (V5-M1), and a project whose switch is off is no bypass (V5-H1).

export type Tool = typeof InterlinkText.name | typeof InterlinkText.statusName

export type Carried =
  | { readonly type: "none" }
  | { readonly type: "intent" }
  | { readonly type: "malformed"; readonly message: string }

const REFERENCE = "interlink://"
const none: Carried = { type: "none" }
const isReference = (value: unknown): value is string => typeof value === "string" && value.startsWith(REFERENCE)
const parses = (value: string) => {
  try {
    InterlinkNetworkFormat.parseReference(value)
    return true
  } catch {
    return false
  }
}
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
/** `sessionIDs` as repair would normalize it: an array, a JSON-encoded array string, or one string. */
const members = (value: unknown): readonly unknown[] => {
  if (Array.isArray(value)) return value
  if (typeof value !== "string") return []
  const decoded = value.trimStart().startsWith("[") ? parse(value) : undefined
  return Array.isArray(decoded) ? decoded : [value]
}

/**
 * The remote intent a call carries: an own `service` key; for `session_status`, an own `return` key; a peer
 * reference (`interlink://…`) in `sessionID`, `task` or `cancel`, or in `task` or a member of `sessionIDs` for
 * `session_status`. Only explicit remote grammar is validated: a malformed selector is refused, never read as absent.
 */
export const carried = (tool: string, input: unknown): Carried => {
  const root = typeof input === "string" ? parse(input) : input
  if (!Predicate.isObject(root)) return none
  const fields = root as Record<string, unknown>
  const status = tool === InterlinkText.statusName
  let intent = false
  if (Object.hasOwn(fields, "service")) {
    const service = fields.service
    if (typeof service !== "string" || service.trim().length === 0 || (isReference(service) && !parses(service)))
      return { type: "malformed", message: InterlinkText.peer.guard.service(status) }
    intent = true
  }
  if (status && Object.hasOwn(fields, "return")) {
    if (typeof fields.return !== "boolean") return { type: "malformed", message: InterlinkText.peer.guard.return }
    intent = true
  }
  const references = status
    ? [fields.task, ...members(fields.sessionIDs)]
    : [fields.sessionID, fields.task, fields.cancel]
  for (const value of references) {
    if (!isReference(value)) continue
    if (!parses(value)) return { type: "malformed", message: InterlinkText.peer.guard.reference(value, status) }
    intent = true
  }
  return intent ? { type: "intent" } : none
}

export const InputGuard = {
  id: "acf.interlink.guard",
  effect: Effect.fn("AcfInterlink.InputGuard")(function* (ctx: Context) {
    const service = yield* AcfInterlink.Service
    // Nothing on a service with Interlink off (C29).
    if (!service.enabled) return
    const config = yield* Config.Service
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool !== InterlinkText.name && event.tool !== InterlinkText.statusName) return
        const found = carried(event.tool, event.input)
        if (found.type === "none") return
        if (found.type === "malformed") return yield* Effect.fail(new ToolFailure({ message: found.message }))
        const status = event.tool === InterlinkText.statusName
        if (!InterlinkConfig.read(yield* config.entries()).on)
          return yield* Effect.fail(new ToolFailure({ message: InterlinkText.peer.guard.off(status) }))
        // C-1: with the fact present the fields are declared, so repair keeps them and the executor decides.
        if (service.remoteSchema) return
        return yield* Effect.fail(
          new ToolFailure({ message: InterlinkText.peer.unready({ type: "not-joined" }, status) }),
        )
      }),
    )
  }),
}
