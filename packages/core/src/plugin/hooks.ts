export * as PluginHooks from "./hooks.js"

import type { AISDKHooks } from "@opencode/plugin/effect/aisdk"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellHooks } from "@opencode/plugin/effect/shell"
import type { ToolFailures, ToolHooks } from "@opencode/plugin/effect/tool"
import type { ModelHookOptions } from "@opencode/plugin/effect/registration"
import type { PermissionHooks } from "@opencode/plugin/effect/permission"
import { Context, Effect, Layer, Scope } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { EventLoop } from "@opencode/util/observability/event-loop"
import { State } from "../state.js"
import type { Permission } from "../permission.js"

export interface Domains {
  readonly aisdk: AISDKHooks
  readonly session: SessionHooks
  readonly permission: PermissionHooks & Permission.PrivateHooks
  readonly shell: ShellHooks
  readonly tool: ToolHooks
}

type NoFailures<Spec> = { readonly [Name in keyof Spec]: never }

// Failure channel for each hook event. Only tool execute.before may fail: a Tool.Error rejects the call before it runs.
interface Failures extends Record<keyof Domains, unknown> {
  readonly aisdk: NoFailures<AISDKHooks>
  readonly session: NoFailures<SessionHooks>
  readonly permission: NoFailures<Domains["permission"]>
  readonly shell: NoFailures<ShellHooks>
  readonly tool: ToolFailures
}

type Callback<Event, Error> = (event: Event) => Effect.Effect<void, Error>
export type Owner = { readonly id: string; readonly builtin: boolean }
type Entry = { readonly callback: Function; readonly options?: ModelHookOptions; readonly owner?: Owner }

const eventProviderID = (event: unknown) => {
  if (typeof event !== "object" || event === null || !("model" in event)) return undefined
  const model = event.model
  if (typeof model !== "object" || model === null || !("providerID" in model)) return undefined
  return typeof model.providerID === "string" ? model.providerID : undefined
}

export interface Interface {
  readonly has: <Domain extends keyof Domains>(
    domain: Domain,
    name: keyof Domains[Domain] & keyof Failures[Domain],
    providerID?: string,
  ) => Effect.Effect<boolean>
  readonly register: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    callback: Callback<Domains[Domain][Name], Failures[Domain][Name]>,
    options?: ModelHookOptions,
    owner?: Owner,
  ) => Effect.Effect<State.Registration, never, Scope.Scope>
  readonly trigger: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
  ) => Effect.Effect<Domains[Domain][Name], Failures[Domain][Name]>
  /** ACF CP-ocp-075: filtered, ordered dispatch with the registration's host-owned attribution. */
  readonly triggerGuarded: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
    guard: (
      owner: Owner | undefined,
      run: Callback<Domains[Domain][Name], Failures[Domain][Name]>,
    ) => Effect.Effect<void, Failures[Domain][Name]>,
  ) => Effect.Effect<Domains[Domain][Name], Failures[Domain][Name]>
  /** ACF CP-ocp-074: preserves registration order and filters while the caller wraps each callback separately. */
  readonly dispatch: <Domain extends keyof Domains, Name extends keyof Domains[Domain] & keyof Failures[Domain]>(
    domain: Domain,
    name: Name,
    event: Domains[Domain][Name],
    run: (
      callback: Callback<Domains[Domain][Name], Failures[Domain][Name]>,
      owner?: Owner,
    ) => Effect.Effect<void, Failures[Domain][Name]>,
  ) => Effect.Effect<Domains[Domain][Name], Failures[Domain][Name]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PluginHooks") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const callbacks = new Map<string, Entry[]>()
    const key = (domain: keyof Domains, name: PropertyKey) => `${domain}.${String(name)}`

    const register: Interface["register"] = Effect.fn("PluginHooks.register")(
      function* (domain, name, callback, options, owner) {
        const scope = yield* Scope.Scope
        const id = key(domain, name)
        let active = true
        const entry = { callback, options, owner }
        callbacks.set(id, [...(callbacks.get(id) ?? []), entry])
        const dispose = Effect.sync(() => {
          if (!active) return
          active = false
          const next = (callbacks.get(id) ?? []).filter((item) => item !== entry)
          if (next.length === 0) callbacks.delete(id)
          else callbacks.set(id, next)
        })
        yield* Scope.addFinalizer(scope, dispose)
        return { dispose }
      },
    )

    const dispatch: Interface["dispatch"] = Effect.fnUntraced(function* (domain, name, event, run) {
      for (const entry of callbacks.get(key(domain, name)) ?? []) {
        if (entry.options?.providerID !== undefined && entry.options.providerID !== eventProviderID(event)) continue
        // ACF: names the hook and its plugin as running work when the service thread is held (EventLoop).
        yield* EventLoop.track(
          `hook ${domain}.${String(name)} ${entry.owner?.id ?? "core"}`,
          run(
            entry.callback as Callback<Domains[typeof domain][typeof name], Failures[typeof domain][typeof name]>,
            entry.owner,
          ),
        )
      }
      return event
    })
    const trigger: Interface["trigger"] = (domain, name, event) =>
      dispatch(domain, name, event, (callback) => callback(event))
    const triggerGuarded: Interface["triggerGuarded"] = (domain, name, event, guard) =>
      dispatch(domain, name, event, (callback, owner) => guard(owner, callback))

    const has: Interface["has"] = (domain, name, providerID) =>
      Effect.sync(() =>
        (callbacks.get(key(domain, name)) ?? []).some(
          (entry) => entry.options?.providerID === undefined || entry.options.providerID === providerID,
        ),
      )

    return Service.of({ has, register, trigger, triggerGuarded, dispatch })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [] })
