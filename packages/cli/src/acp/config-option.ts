import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import type { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Order } from "effect"
import { builtinCommands, findModel, type Catalog } from "./catalog"
import { ACPError } from "./error"
import { resolveSavedAgent, roleProfiles } from "@opencode/client/saved-agent"
import { preferredModel } from "@opencode/client/profile-selection"

const DEFAULT_VARIANT_VALUE = "default"

export type Selection = {
  readonly model?: Model.Ref
  readonly modeID?: Agent.ID
}

export type Change = { readonly model: Model.Ref } | { readonly modeID: Agent.ID }

export function currentModel(catalog: Catalog, selection: Selection) {
  if (selection.model) return selection.model
  const saved = resolveSavedAgent({ catalog: catalog.agents, session: { agent: selection.modeID }, interlink: false })
  const model = saved.state === "ready" ? saved.profile?.model : undefined
  return model
    ? {
        providerID: Provider.ID.make(model.providerID),
        id: Model.ID.make(model.id),
        ...(model.variant === undefined ? {} : { variant: Model.VariantID.make(model.variant) }),
      }
    : catalog.defaultModel
}

export function configOptions(catalog: Catalog, selection: Selection): SessionConfigOption[] {
  const model = currentModel(catalog, selection)
  const variants = findModel(catalog.models, model)?.variants.map((variant) => variant.id) ?? []
  const saved = resolveSavedAgent({ catalog: catalog.agents, session: { agent: selection.modeID }, interlink: false })
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: advertisedModel(model),
      options: catalog.models
        .toSorted((a, b) => Order.String(a.providerID, b.providerID) || a.name.localeCompare(b.name))
        .map((item) => ({
          value: advertisedModel(item),
          name: `${catalog.providerNames.get(item.providerID) ?? item.providerID} / ${item.name}`,
        })),
    },
    ...(variants.length > 0
      ? [
          {
            id: "effort",
            name: "Effort",
            description: "Available effort levels for this model",
            category: "thought_level",
            type: "select",
            currentValue: roleProfiles(catalog.agents)
              ? (model.variant ?? DEFAULT_VARIANT_VALUE)
              : selectVariant(model.variant, variants),
            options: [...new Set([...variants, DEFAULT_VARIANT_VALUE])].map((variant) => ({
              value: variant,
              name: variant
                .split(/[_-]/)
                .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
                .join(" "),
            })),
          } satisfies SessionConfigOption,
        ]
      : []),
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: saved.state === "ready" ? saved.id : (selection.modeID ?? catalog.defaultModeID),
      options: catalog.modes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    },
  ]
}

export function availableCommands(catalog: Catalog) {
  return [
    ...catalog.commands.map((command) => ({ name: command.name, description: command.description ?? "" })),
    ...Array.from(builtinCommands, ([name, command]) => ({ name, description: command.description })),
    ...catalog.skills.map((skill) => ({ name: skill.id, description: skill.description ?? "" })),
  ]
}

export const resolveChange = Effect.fnUntraced(function* (
  catalog: Catalog,
  selection: Selection,
  configId: string,
  value: string,
) {
  const current = currentModel(catalog, selection)
  switch (configId) {
    case "model":
      return { model: yield* requireModel(catalog, value, selection.model, selection.modeID) }
    case "effort": {
      const model = findModel(catalog.models, current)
      if (!model || (value !== DEFAULT_VARIANT_VALUE && !model.variants.some((variant) => variant.id === value)))
        return yield* new ACPError.InvalidEffortError({ effort: value })
      return { model: { ...current, variant: Model.VariantID.make(value) } }
    }
    case "mode": {
      const mode = catalog.modes.find((item) => item.id === value)
      if (!mode) return yield* new ACPError.InvalidModeError({ mode: value })
      return { modeID: mode.id }
    }
    default:
      return yield* new ACPError.InvalidConfigOptionError({ configId })
  }
})

export function parseModelSelection(value: string, models: ReadonlyArray<Model.Info>): Model.Ref {
  const exact = models.find((model) => advertisedModel(model) === value)
  if (exact) return { providerID: exact.providerID, id: exact.id }
  const separator = value.lastIndexOf("/")
  const variant = Model.VariantID.make(value.slice(separator + 1))
  const base = models.find(
    (model) =>
      advertisedModel(model) === value.slice(0, separator) && model.variants.some((item) => item.id === variant),
  )
  if (base) return { providerID: base.providerID, id: base.id, variant }
  const providerEnd = value.indexOf("/")
  if (providerEnd === -1) return { providerID: Provider.ID.make(value), id: Model.ID.make("") }
  return { providerID: Provider.ID.make(value.slice(0, providerEnd)), id: Model.ID.make(value.slice(providerEnd + 1)) }
}

const requireModel = Effect.fnUntraced(function* (
  catalog: Catalog,
  value: string,
  current: Model.Ref | undefined,
  agentID?: Agent.ID,
) {
  const selected = parseModelSelection(value, catalog.models)
  const fallback = current ?? catalog.defaultModel
  const model = findModel(catalog.models, selected)
  if (!model) return yield* new ACPError.InvalidModelError({ providerId: selected.providerID, modelId: value })
  const selectedVariant = model.variants.find((variant) => variant.id === selected.variant)
  if (selected.variant && !selectedVariant) return yield* new ACPError.InvalidEffortError({ effort: selected.variant })
  if (roleProfiles(catalog.agents)) {
    if (selected.variant === undefined && current?.providerID === model.providerID && current.id === model.id)
      return current
    const saved = resolveSavedAgent({
      catalog: catalog.agents,
      session: { agent: agentID ?? catalog.defaultModeID },
      interlink: false,
    })
    const agent =
      saved.state === "ready"
        ? saved.agent
        : catalog.agents?.find((agent) => agent.id === (agentID ?? catalog.defaultModeID))
    const preferred = yield* Effect.try({
      try: () =>
        preferredModel(agent, selected, {
          fallback: fallback.providerID === model.providerID && fallback.id === model.id ? fallback.variant : undefined,
          variants: model.variants.map((variant) => variant.id),
        }),
      catch: (cause) =>
        new ACPError.InvalidRequestError({
          message: cause instanceof Error ? cause.message : "Profile default unavailable",
        }),
    })
    return {
      providerID: model.providerID,
      id: model.id,
      ...(preferred.variant === undefined || (selected.variant === undefined && preferred.variant === "default")
        ? {}
        : { variant: Model.VariantID.make(preferred.variant) }),
    } satisfies Model.Ref
  }
  const variant =
    selectedVariant?.id ??
    (fallback.providerID === model.providerID &&
    fallback.id === model.id &&
    (fallback.variant === DEFAULT_VARIANT_VALUE || model.variants.some((variant) => variant.id === fallback.variant))
      ? fallback.variant
      : undefined)
  return { providerID: model.providerID, id: model.id, variant } satisfies Model.Ref
})

function advertisedModel(model: { readonly providerID: string; readonly id: string }) {
  return `${model.providerID}/${model.id}`
}

function selectVariant(variant: string | undefined, variants: readonly string[]) {
  if (!variant || variant === DEFAULT_VARIANT_VALUE) return DEFAULT_VARIANT_VALUE
  if (variants.includes(variant)) return variant
  if (variants.includes(DEFAULT_VARIANT_VALUE)) return DEFAULT_VARIANT_VALUE
  return variants[0] ?? DEFAULT_VARIANT_VALUE
}
