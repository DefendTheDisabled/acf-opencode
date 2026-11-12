import type { ProviderApi } from "@opencode/client/effect/api"
import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import type { ConnectionInfo } from "@opencode/client"
import type { Effect, Types } from "effect"
import type { Transform } from "./registration.js"

/** Provider metadata and immutable source definitions, including inactive providers. */
export interface ProviderRecord {
  readonly provider: Provider.Info
  readonly models: ReadonlyMap<string, Model.Info>
  readonly sourceConnection?: ConnectionInfo
}

export interface ProviderEditor {
  list(): readonly ProviderRecord[]
  get(providerID: string): ProviderRecord | undefined
  /** A discovered account-specific inventory can be bound to the connection that produced it. */
  add(input: { info: Provider.Info; models: readonly Model.Info[]; sourceConnection?: ConnectionInfo }): void
  update(providerID: string, update: (provider: Types.DeepMutable<Provider.Info>) => void): void
  remove(providerID: string): void
  readonly models: {
    set(providerID: string, models: readonly Model.Info[]): void
    /** Updates an owned copy of a source definition. */
    update(providerID: string, modelID: string, update: (model: Types.DeepMutable<Model.Info>) => void): void
    remove(providerID: string, modelID: string): void
  }
}

export interface ProviderUsageWindow {
  readonly key: "5h" | "7d"
  readonly usedPercent: number
  /** Epoch milliseconds. */
  readonly resetAt: number
}

/**
 * ACF (CP-ocp-109): subscription usage figures for a provider sign-in Core holds. Never carries the credential or
 * account identity; `plan` is a plan name such as "Plus". `unavailable` carries the same sign-in's last good figures,
 * if any. `sampledAt` (epoch milliseconds) is when the figures were read, not when they were requested.
 */
export interface ProviderUsage {
  readonly state: "ok" | "not_signed_in" | "unsupported" | "unavailable"
  readonly plan?: string
  readonly windows: readonly ProviderUsageWindow[]
  readonly sampledAt: number
}

export interface ProviderUsageInput {
  readonly providerID: string
  /** Ask the provider again, at most once per minute per sign-in; otherwise answer from memory. */
  readonly refresh?: boolean
}

export interface ProviderDomain extends ProviderApi<unknown> {
  readonly transform: Transform<ProviderEditor>
  readonly reload: () => Effect.Effect<void>
  /** ACF (CP-ocp-109). Absent on a Core without it: check before calling. Only `openai` is supported. */
  readonly usage?: (input: ProviderUsageInput) => Effect.Effect<ProviderUsage>
}
