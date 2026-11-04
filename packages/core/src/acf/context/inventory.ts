export * as ContextInventory from "./inventory.js"

import type { Plugin } from "@opencode/schema/plugin"
import path from "node:path"
import { fileURLToPath } from "node:url"

export interface Health {
  readonly complete: boolean
  readonly reason?: string
}

export interface Requests extends Health {
  readonly requested: ReadonlySet<string>
  /** Plugin IDs disabled by configuration removal operations, excluding later re-enablement. */
  readonly disabled?: ReadonlySet<string>
}

/** Host integrity: only a settled, loss-free request list can prove an owner's source was removed. */
export interface Snapshot extends Requests {
  readonly loaded: ReadonlySet<string>
}

/** Use the same identity for requested targets and the actual generation passed to activation. */
export function source(input: Plugin.Source | string | undefined): string | undefined {
  if (input === undefined) return
  if (typeof input !== "string") {
    if (input.type === "local") return source(input.path)
    if (input.type === "package") return source(input.target)
    return
  }
  const target = input.startsWith("file://") ? fileURLToPath(input) : input
  if (path.isAbsolute(target)) {
    const normalized = path.resolve(target)
    return process.platform === "win32" ? normalized.toLowerCase() : normalized
  }
  // Only these registry forms have an earned stable identity. In particular, a Git ref is not
  // an uninstall signal: leave unfamiliar source forms unknown rather than recording their mutable target.
  return /^(?:@[\w.-]+\/)?[\w.-]+(?:@[^/\\]*)?$/.test(target)
    ? target.slice(0, target.indexOf("@", 1) === -1 ? undefined : target.indexOf("@", 1))
    : undefined
}

export function snapshot(input: Snapshot): Snapshot {
  return Object.freeze({
    ...input,
    requested: readonlySet(input.requested),
    loaded: readonlySet(input.loaded),
    ...(input.disabled ? { disabled: readonlySet(input.disabled) } : {}),
  })
}

// Object.freeze(Set) leaves add/delete usable. Expose a frozen read-only view over a private copy instead.
function readonlySet(input: ReadonlySet<string>): ReadonlySet<string> {
  const values = new Set(input)
  const view: ReadonlySet<string> = {
    size: values.size,
    has: (value) => values.has(value),
    keys: () => values.keys(),
    values: () => values.values(),
    entries: () => values.entries(),
    [Symbol.iterator]: () => values[Symbol.iterator](),
    forEach: (callback, thisArg) => values.forEach((value) => callback.call(thisArg, value, value, view)),
    union: (other) => values.union(other),
    intersection: (other) => values.intersection(other),
    difference: (other) => values.difference(other),
    symmetricDifference: (other) => values.symmetricDifference(other),
    isSubsetOf: (other) => values.isSubsetOf(other),
    isSupersetOf: (other) => values.isSupersetOf(other),
    isDisjointFrom: (other) => values.isDisjointFrom(other),
  }
  return Object.freeze(view)
}
