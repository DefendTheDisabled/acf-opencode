export * as DelegationProfile from "./profile.js"

import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Model } from "@opencode/schema/model"
import { Effect, Option, Schema } from "effect"
import type { Agent } from "../../agent.js"
import { optional } from "../../schema.js"
import { DelegationText } from "./text.js"

// ACF delegation governance (CP-ocp-055 §3.3): target-owned model profiles. The record says which profile a
// child session runs on; it lives in this module's plugin storage, keyed by the child session ID, and is valid
// only while it still names the session's current agent and parent.

export const pluginID = "acf.delegation"

export interface Record extends Schema.Schema.Type<typeof Record> {}
export const Record = Schema.Struct({
  version: Schema.Literal(1),
  alias: Schema.String,
  model: Model.Ref,
  agent: Schema.String,
  parentID: Schema.String,
  selectedAt: Schema.Number,
  /**
   * Set only when a caller named the profile. Content-filter recovery does not read it: a timestamp is no stable
   * transcript position, so the explicit choice is marked on the admitted resume prompt instead (CP-ocp-053 C-9).
   */
  lastExplicitAt: Schema.Number.pipe(optional),
})
const decode = Schema.decodeUnknownOption(Record)
const encode = Schema.encodeSync(Record)

export const key = (sessionID: string) => `profile/${sessionID}`

/** What is stored for a child: absent, present but undecodable, or a record (not yet checked against the session). */
export type Stored =
  | { readonly type: "absent" }
  | { readonly type: "invalid" }
  | { readonly type: "record"; readonly record: Record }

export const read = Effect.fnUntraced(function* (storage: StorageDomain, sessionID: string) {
  const value = yield* storage.get(key(sessionID))
  if (value === undefined) return { type: "absent" } as Stored
  return Option.match(decode(value), {
    onNone: () => ({ type: "invalid" }) as Stored,
    onSome: (record) => ({ type: "record", record }) as Stored,
  })
})

export const write = (storage: StorageDomain, sessionID: string, record: Record) =>
  storage.set(key(sessionID), encode(record) as Schema.Json)

/**
 * The validated record for a child session, or undefined. Track D (CP-ocp-053 RECOV-01) reads this; a record whose
 * agent or parent no longer matches the session is treated as absent.
 */
export const current = Effect.fnUntraced(function* (
  storage: StorageDomain,
  session: { readonly id: string; readonly agent?: string; readonly parentID?: string },
) {
  const stored = yield* read(storage, session.id)
  if (stored.type !== "record") return undefined
  return bound(stored.record, session) ? stored.record : undefined
})

const bound = (record: Record, session: { readonly agent?: string; readonly parentID?: string }) =>
  record.agent === session.agent && record.parentID === session.parentID

/** Model equality as Sessions store it: an absent variant reads back as "default" (session/info.ts). */
export const same = (left: Model.Ref, right: Model.Ref | undefined) =>
  right !== undefined &&
  left.providerID === right.providerID &&
  left.id === right.id &&
  (left.variant ?? "default") === (right.variant ?? "default")

/**
 * The native subagent tool's model string. A "default" variant is written as no variant: the tool validates any suffix
 * against the catalog's named variants (subagent.ts resolveModel), while the runner reads "default" as none
 * (model-resolver.ts).
 */
export const format = (model: Model.Ref) =>
  `${model.providerID}/${model.id}${model.variant === undefined || model.variant === "default" ? "" : `#${model.variant}`}`

type Profile = NonNullable<Agent.Info["modelProfiles"]>[number]

/**
 * Outcome of profile resolution. `select` names the profile the call runs on: `model` is what the child will run on
 * once the call commits (and what the record will state); `pass` is the model to hand upstream when the child must be
 * created on it or switched to it, or undefined when the child already runs on it.
 */
export type Decision =
  | { readonly type: "refuse"; readonly message: string }
  | {
      readonly type: "select"
      readonly alias: string
      readonly model: Model.Ref
      readonly pass?: Model.Ref
      readonly explicit: boolean
      readonly previous?: Record
    }

const refuse = (message: string): Decision => ({ type: "refuse", message })

/** Resolve a call to a profiled target (§3.3 P1, P3–P7a). `existing` is an owned child already on this target. */
export function resolve(input: {
  readonly target: { readonly id: string; readonly profiles: ReadonlyArray<Profile>; readonly default?: Profile }
  readonly named?: string
  readonly existing?: {
    readonly id: string
    readonly model?: Model.Ref
    readonly running: boolean
    readonly stored: Stored
    readonly bound: boolean
  }
}): Decision {
  const profiles = input.target.profiles
  const aliases = profiles.map((profile) => profile.alias)
  const early = input.existing
  if (early?.stored.type === "invalid") return refuse(DelegationText.refusal.invalidRecord(input.target.id))
  // P6 first, whatever the target now declares (v1 task.ts reads the stored profile of a running Task before its
  // declarations): a running recorded child takes an omitted-profile prompt on its recorded model, and refuses a named
  // one.
  const running = early?.running && early.bound && early.stored.type === "record" ? early.stored.record : undefined
  if (early !== undefined && running !== undefined) {
    if (input.named !== undefined) return refuse(DelegationText.refusal.running(early.id))
    if (!same(running.model, early.model)) return refuse(DelegationText.refusal.drift(input.target.id, running.alias))
    return { type: "select", alias: running.alias, model: running.model, explicit: false, previous: running }
  }
  // The target's profile list was removed while this idle child still has a profile history: it cannot be resumed.
  if (profiles.length === 0) {
    const stored = input.existing?.stored
    if (stored?.type === "record" && input.existing?.bound)
      return refuse(DelegationText.refusal.removedNoProvider(input.target.id, stored.record.alias))
    return refuse(DelegationText.refusal.unprofiled(input.target.id))
  }
  const named = input.named === undefined ? undefined : profiles.find((profile) => profile.alias === input.named)
  if (input.named !== undefined && named === undefined)
    return refuse(DelegationText.refusal.invalidAlias(input.named, input.target.id, aliases))

  const existing = input.existing
  // P1: a new child runs on the named profile or the first listed one.
  if (existing === undefined) {
    const profile = named ?? input.target.default ?? profiles[0]
    return {
      type: "select",
      alias: profile.alias,
      model: profile.model,
      pass: profile.model,
      explicit: named !== undefined,
    }
  }

  const live = existing.model
  const record = existing.stored.type === "record" && existing.bound ? existing.stored.record : undefined

  // A named profile: refused while running or across providers; otherwise it selects (and repairs drift). The
  // provider a recorded child is bound to is its record's, even if its live model was switched elsewhere; only a
  // child with no record is anchored to its live model (v1 task.ts compares the declared and stored providers).
  if (named !== undefined) {
    if (existing.running) return refuse(DelegationText.refusal.running(existing.id))
    const anchor = record?.model.providerID ?? live?.providerID
    if (anchor !== undefined && anchor !== named.model.providerID)
      return refuse(DelegationText.refusal.providerNamed(input.target.id, named.alias))
    return {
      type: "select",
      alias: named.alias,
      model: named.model,
      pass: same(named.model, live) ? undefined : named.model,
      explicit: true,
      previous: record,
    }
  }

  // P7: no valid record. Adopt the one listed profile the child's live model already equals.
  if (record === undefined) {
    const matches = live === undefined ? [] : profiles.filter((profile) => same(profile.model, live))
    const match = matches.length === 1 ? matches[0] : undefined
    if (match === undefined || live === undefined)
      return refuse(DelegationText.refusal.unrecorded(input.target.id, aliases))
    return { type: "select", alias: match.alias, model: live, explicit: false }
  }

  // P3 drift: the idle child's model changed under its record (a running one was handled above).
  if (!same(record.model, live)) return refuse(DelegationText.refusal.drift(input.target.id, record.alias))
  const profile = profiles.find((item) => item.alias === record.alias)
  // P4: the record's alias was removed from configuration.
  if (profile === undefined) {
    const providers = profiles
      .filter((item) => item.model.providerID === record.model.providerID)
      .map((item) => item.alias)
    return refuse(
      providers.length > 0
        ? DelegationText.refusal.removed(input.target.id, record.alias, providers)
        : DelegationText.refusal.removedNoProvider(input.target.id, record.alias),
    )
  }
  // P5: the alias now points at another provider.
  if (profile.model.providerID !== record.model.providerID)
    return refuse(DelegationText.refusal.providerOmitted(input.target.id, record.alias))
  // P3: adopt the alias's current configuration, switching only if it changed.
  return {
    type: "select",
    alias: record.alias,
    model: profile.model,
    pass: same(profile.model, record.model) ? undefined : profile.model,
    explicit: false,
    previous: record,
  }
}

export { bound }
