export * as Agent from "./agent.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Array, Context, Effect, Layer, Types } from "effect"
import { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { ProfileAgent } from "./acf/profiles/agent.js"

export const ID = Agent.ID
export type ID = typeof ID.Type
export const Name = Agent.Name
export type Name = Agent.Name
export const defaultID = ID.make("build")

export const Color = Agent.Color

export const Info = Agent.Info
export type Info = Agent.Info

export { Event } from "@opencode/schema/agent"

export interface Selection {
  /** Canonical when a definition is present; a refused ID has no info. */
  readonly id: ID
  readonly info: Info | undefined
  /** Original ID when a declared supersession or per-ID refusal was consulted. */
  readonly requested?: ID
  /** The pointer's default only; a durable or explicit model always wins. */
  readonly profile?: Agent.ModelProfile
  /** A per-ID failure leaves explicit selection of another agent possible. */
  readonly reason?: string
}

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  default?: ID
  profiles?: ProfileAgent.Scope
  checked?: { readonly failure?: ProfileAgent.ConfigurationError; readonly resolutions?: Agent.ResolutionMap }
}

/** Core-only operation view. Public plugin AgentApi retains its existing get/list contract. */
export interface Resolve {
  readonly model?: Model.Ref
  readonly unfiltered?: boolean
  readonly permissionsOnly?: boolean
}

export type Editor = {
  list: () => readonly Types.DeepMutable<Info>[]
  get: (id: ID) => Types.DeepMutable<Info> | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
  remove: (id: ID) => void
  /** Core configuration integration only. Existing partial embedding/test editors need not implement it. */
  profiles?: (scope: ProfileAgent.Scope) => void
}

/** Missing native wiring is an error, never a feature-detection fallback that drops the guard. */
export function profiles(editor: Editor, scope: ProfileAgent.Scope) {
  if (!editor.profiles) throw new Error("Core Agent editor does not provide role-profile scope")
  editor.profiles(scope)
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string, options?: Resolve) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID) => Effect.Effect<Selection>
  readonly list: () => Effect.Effect<Info[]>
  /** ACF: CP-ocp-116. Moves synchronously with every change to the agents, before any notification of it. */
  readonly revision: () => number
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Agent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    // One check per rebuilt native value. Incompatible generations retain every registered ID, but cannot select
    // or run a model. A transform must not throw: State.group would detach the entire config plugin and lose denies.
    const checked = (data: Data) => {
      if (data.checked) return data.checked
      const loss = data.profiles?.lost?.[0]
      const disabled = !data.profiles?.enabled && data.profiles?.declarations?.[0]
      data.checked = {
        resolutions: ProfileAgent.resolutions(data.agents, data.profiles),
        failure: loss
          ? new ProfileAgent.ConfigurationError(loss.agent, loss.field, loss.reason, loss.source)
          : disabled
            ? new ProfileAgent.ConfigurationError(
                disabled.agent,
                disabled.field,
                "this declaration requires experimental.acf_role_profiles: true",
                disabled.source,
              )
            : Array.fromIterable(data.agents.values())
                .map((item) => ProfileAgent.refusal(item, data.profiles))
                .find((item) => item !== undefined),
      }
      return data.checked
    }
    const failure = (data: Data) => checked(data).failure
    const check = (data: Data) => {
      const error = failure(data)
      if (error) throw error
    }
    const view = (data: Data, agent: Info, options?: Resolve) => {
      const published = ProfileAgent.publish(agent, data.profiles?.enabled === true, checked(data).resolutions)
      // Even incompatible OFF sources retain 8b36's catalog definitions. The generation guard, not a changed
      // default persona/permission view, refuses selection/model operations before effects or requests.
      if (!data.profiles?.enabled) return published
      const error = failure(data)
      if (error)
        return {
          ...published,
          system: error.message,
          permissions: [{ action: "*", resource: "*", effect: "deny" as const }],
        }
      if (options?.unfiltered) return published
      return ProfileAgent.resolve(published, options?.model ?? agent.model, {
        source: data.profiles.sources?.get(agent.id)?.system,
        permissionsOnly: options?.permissionsOnly,
      }).agent
    }
    const selectable = (agent: Info | undefined) =>
      agent && agent.mode !== "subagent" && !agent.hidden ? agent : undefined
    const selectedDefault = (data: Data) => {
      const resolutions = checked(data).resolutions
      const available = (id: ID) =>
        !Object.hasOwn(resolutions ?? {}, id) ? selectable(data.agents.get(id)) : undefined
      const configured = data.default ? available(data.default) : undefined
      if (configured) return configured
      const build = available(defaultID)
      if (build) return build
      for (const agent of data.agents.values()) {
        const fallback = Object.hasOwn(resolutions ?? {}, agent.id) ? undefined : selectable(agent)
        if (fallback) return fallback
      }
    }
    const selection = (data: Data, id?: ID): Selection => {
      const resolutions = checked(data).resolutions
      if (!resolutions) {
        const info = id !== undefined ? data.agents.get(id) : selectedDefault(data)
        return { id: id ?? info?.id ?? defaultID, info }
      }
      const configured =
        data.default !== undefined &&
        (Object.hasOwn(resolutions ?? {}, data.default) || selectable(data.agents.get(data.default)))
          ? data.default
          : undefined
      const requested =
        id ??
        configured ??
        (Object.hasOwn(resolutions ?? {}, defaultID) ? defaultID : selectedDefault(data)?.id) ??
        defaultID
      const resolution = resolutions?.[requested]
      if (resolution && "reason" in resolution)
        return { id: requested, info: undefined, requested, reason: resolution.reason }
      if (resolution) {
        const info = data.agents.get(resolution.agent)
        const profile = info?.modelProfiles?.find((entry) => entry.alias === resolution.profile)
        return { id: resolution.agent, info, requested, profile }
      }
      return { id: requested, info: data.agents.get(requested) }
    }
    const list = (data: Data) => {
      const agents = Array.fromIterable(data.agents.values()).filter(
        (agent) => !Object.hasOwn(checked(data).resolutions ?? {}, agent.id),
      )
      const selected = selection(data).info
      const ordered = selected ? [selected, ...agents.filter((agent) => agent.id !== selected.id)] : agents
      return ordered.map((agent) => view(data, agent))
    }
    const state = State.create<Data, Editor>({
      name: "agent",
      initial: () => ({ agents: new Map() }),
      editor: (editor) => ({
        list: () => Array.fromIterable(editor.agents.values()),
        get: (id) => editor.agents.get(id),
        default: (id) => {
          editor.default = id
        },
        update: (id, fn) => {
          const current = editor.agents.get(id) ?? (Info.default(id) as Types.DeepMutable<Info>)
          if (!editor.agents.has(id)) editor.agents.set(id, current)
          fn(current)
          current.id = id
        },
        remove: (id) => {
          editor.agents.delete(id)
        },
        profiles: (scope) => {
          editor.profiles = scope
        },
      }),
      notify: State.changes(list, () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid)),
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("Agent.get")(function* (id) {
        const data = state.get()
        const selected = selection(data, id)
        return selected.info && view(data, selected.info, { model: selected.profile?.model })
      }),
      resolve: Effect.fnUntraced(function* (id, options) {
        const data = state.get()
        check(data)
        const selected = selection(data, id === undefined ? undefined : ID.make(id))
        return (
          selected.info && view(data, selected.info, { ...options, model: options?.model ?? selected.profile?.model })
        )
      }),
      select: Effect.fn("Agent.select")(function* (id) {
        const data = state.get()
        check(data)
        const selected = selection(data, id)
        return {
          ...selected,
          info:
            selected.info &&
            ProfileAgent.publish(selected.info, data.profiles?.enabled === true, checked(data).resolutions),
        }
      }),
      list: Effect.fn("Agent.list")(function* () {
        return list(state.get())
      }),
      // ACF: CP-ocp-116
      revision: state.revision,
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node] })
