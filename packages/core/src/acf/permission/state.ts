export * as AcfPermissionState from "./state.js"

import { Permission } from "../../permission.js"
import type { SessionSchema } from "../../session/schema.js"

export type Decision = "once" | "session" | "always" | "allowed"

export interface Entry {
  readonly request: Permission.Request
  status: "expired" | "pending" | "rejected"
  call?: Permission.Source
  raised?: Permission.Wait
  decision?: Decision
}

export type Claim =
  | { readonly type: "ready"; readonly entry: Entry }
  | { readonly type: "missing" | "pending" | "rejected" }

function source(left: Permission.Source | undefined, right: Permission.Source | undefined) {
  return left?.type === "tool" && right?.type === "tool" && left.messageID === right.messageID && left.id === right.id
}

export const make = () => {
  const records = new Map<string, Entry>()
  const grants = new Map<
    SessionSchema.ID,
    Array<{
      readonly action: string
      readonly resources: ReadonlyArray<string>
      readonly patterns: Readonly<Record<string, number>>
    }>
  >()

  const trim = () => {
    const idle = Array.from(records.values()).filter((entry) => entry.status !== "pending")
    for (const entry of idle.slice(0, Math.max(0, idle.length - 200))) records.delete(entry.request.id)
  }

  const remove = (entry: Entry) => {
    if (records.get(entry.request.id) === entry) records.delete(entry.request.id)
  }

  const restore = (entry: Entry) => {
    if (records.get(entry.request.id) !== entry || entry.status !== "pending") return
    entry.status = "expired"
    entry.call = undefined
    entry.raised = undefined
    trim()
  }

  const grant = (entry: Entry) => {
    const list = grants.get(entry.request.sessionID) ?? []
    list.push({
      action: entry.request.action,
      resources: [...entry.request.resources],
      patterns: Object.fromEntries(
        entry.request.resources.flatMap((resource) => {
          const value = Permission.pattern(entry.request.metadata, resource)
          return value === undefined ? [] : [[resource, value]]
        }),
      ),
    })
    if (list.length > 20) list.splice(0, list.length - 20)
    grants.set(entry.request.sessionID, list)
  }

  const owned = (input: Pick<Permission.AssertInput, "sessionID" | "action" | "resources" | "source" | "metadata">) => {
    const petition = input.metadata?.petition
    if (typeof petition !== "object" || petition === null || !("originalRequestID" in petition)) return undefined
    if (typeof petition.originalRequestID !== "string") return undefined
    const entry = records.get(petition.originalRequestID)
    if (
      entry?.status !== "pending" ||
      entry.request.sessionID !== input.sessionID ||
      entry.request.action !== input.action ||
      !source(entry.call, input.source) ||
      entry.request.resources.length !== input.resources.length ||
      !entry.request.resources.every((resource, index) => resource === input.resources[index]) ||
      (input.action === "external_directory" &&
        !input.resources.every(
          (resource) =>
            Permission.pattern(entry.request.metadata, resource) === Permission.pattern(input.metadata, resource),
        ))
    )
      return undefined
    return entry
  }

  return {
    remember(request: Permission.Request) {
      if (records.get(request.id)?.status === "pending") return
      records.delete(request.id)
      records.set(request.id, {
        request: {
          ...request,
          resources: [...request.resources],
          save: request.save && [...request.save],
          metadata: Permission.patterns(request.metadata).length
            ? {
                ...request.metadata,
                [Permission.PATTERNS]: [...Permission.patterns(request.metadata)],
                [Permission.PREFIXES]: { ...Permission.prefixes(request.metadata) },
              }
            : request.metadata,
        },
        status: "expired",
      })
      trim()
    },
    claim(id: string, sessionID: SessionSchema.ID, call: Permission.Source): Claim {
      const entry = records.get(id)
      if (!entry || entry.request.sessionID !== sessionID) return { type: "missing" }
      if (entry.status === "pending") return { type: "pending" }
      if (entry.status === "rejected") return { type: "rejected" }
      entry.status = "pending"
      entry.call = call
      entry.raised = undefined
      entry.decision = undefined
      return { type: "ready", entry }
    },
    owned,
    bind(event: Permission.Wait) {
      const entry = owned(event.request)
      if (!entry || (entry.raised !== undefined && entry.raised !== event)) return undefined
      entry.raised = event
      return entry
    },
    settle(entry: Entry, event: Permission.Wait, outcome: Permission.Settlement) {
      if (records.get(entry.request.id) !== entry || entry.status !== "pending" || entry.raised !== event) return
      if (outcome.type === "allowed") {
        entry.decision = "allowed"
        remove(entry)
        return
      }
      if (outcome.type !== "reply") return restore(entry)
      if (outcome.reply === "reject") {
        entry.status = "rejected"
        entry.call = undefined
        entry.raised = undefined
        trim()
        return
      }
      entry.decision =
        outcome.reply === "session"
          ? "session"
          : outcome.reply === "always" && event.request.save?.length
            ? "always"
            : "once"
      if (entry.decision === "once") grant(entry)
      remove(entry)
    },
    allowed(entry: Entry) {
      if (records.get(entry.request.id) !== entry || entry.status !== "pending") return
      entry.decision = "allowed"
      remove(entry)
    },
    consume(input: Permission.AssertInput, rules: Permission.Ruleset) {
      if (owned(input)) return false
      const list = grants.get(input.sessionID)
      if (!list) return false
      const rule = Permission.scoped(input)
      const remaining = input.resources.filter((resource) => rule(resource, rules).effect !== "allow")
      // A public hook can force Ask over native Allow; its complete scope still needs approval.
      const resources = remaining.length > 0 ? remaining : input.resources
      if (resources.length === 0) return false
      const index = list.findIndex(
        (item) =>
          item.action === input.action &&
          resources.every(
            (resource) =>
              item.resources.includes(resource) &&
              (input.action !== "external_directory" ||
                item.patterns[resource] === Permission.pattern(input.metadata, resource)),
          ),
      )
      if (index < 0) return false
      list.splice(index, 1)
      if (list.length === 0) grants.delete(input.sessionID)
      return true
    },
    restore,
  }
}
