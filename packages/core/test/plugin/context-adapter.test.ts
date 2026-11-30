import { expect } from "bun:test"
import { ai, LanguageModel } from "@opencode/ai/effect"
import { routes } from "@opencode/ai/providers/openai"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import type {
  ContextDomain,
  RegisterInput,
  View,
  ProjectInput,
  PreparedInput,
} from "@opencode/plugin/effect/acf-context"
import type {
  ContextDomain as PromiseDomain,
  Registration as PromiseRegistration,
} from "@opencode/plugin/promise/acf-context"
import { Effect, Exit, Scope } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { facts } from "../acf/context/suite"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

it.live("Promise context stays absent on a host without the ACF domain", () =>
  Effect.gen(function* () {
    const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test")
    const seen: boolean[] = []
    yield* PluginPromise.fromPromise({
      id: "context-absent",
      async setup(context) {
        seen.push(Object.hasOwn(context, "context"))
      },
    }).effect(host)
    expect(seen).toEqual([false])
  }),
)

it.live("Promise context forwards all methods and hook values by reference and retains its activation Scope", () =>
  Effect.gen(function* () {
    const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test")
    const scope = yield* Scope.make()
    const captured: { input?: RegisterInput; api?: PromiseDomain; registration?: PromiseRegistration } = {}
    const calls: unknown[][] = []
    const hooks: unknown[][] = []
    const disposed = { count: 0, done: false }
    const dispose = Effect.sync(() => {
      if (!disposed.done) {
        disposed.done = true
        disposed.count++
      }
    })
    const view: View = { revision: 8, rows: [], records: [], commits: [], template: null }
    const forward = <A>(name: string, args: unknown[], result: A) =>
      Effect.sync(() => {
        calls.push([name, ...args])
        return result
      })
    const domain: ContextDomain = {
      api: { major: 1, features: [] },
      register: (input) =>
        Effect.gen(function* () {
          captured.input = input
          yield* Effect.addFinalizer(() => dispose)
          return { dispose: () => dispose }
        }),
      view: (...args) => forward("view", args, view),
      bodies: (...args) => forward("bodies", args, []),
      commit: (...args) => forward("commit", args, { ok: true, revision: 9 } as const),
      readings: (...args) => forward("readings", args, []),
    }
    const projection = { figure: 7, overTrigger: true }
    const floor = {}
    yield* PluginPromise.fromPromise({
      id: "context-present",
      async setup(context) {
        captured.api = context.context
        if (!context.context) throw new Error("Missing Promise context")
        const registration: Parameters<PromiseDomain["register"]>[0] = {
          owner: "logical-icm",
          api: 1,
          owns: (...args) => {
            hooks.push(["owns", ...args])
            return true
          },
          hooks: {
            preRender: async (input) => {
              hooks.push(["preRender", input])
            },
            project: async (input) => {
              hooks.push(["project", input])
              return projection
            },
            floor: async (input) => {
              hooks.push(["floor", input])
              return floor
            },
            prepared: async (input) => {
              hooks.push(["prepared", input])
            },
            lifecycle: async (input) => {
              hooks.push(["lifecycle", input])
            },
          },
        }
        captured.registration = await context.context.register(registration)
      },
    })
      .effect({ ...host, context: domain })
      .pipe(Scope.provide(scope))
    const input = captured.input
    const api = captured.api
    if (!input || !api || !captured.registration) throw new Error("Registration was not adapted")
    const initial = facts()
    const parent = { parentID: undefined }
    expect(yield* input.owns(initial.sessionID, initial.agent, initial.model, parent)).toBe(true)
    yield* input.hooks.preRender(initial)
    // The request is only a carrier the hooks must forward by reference; upstream v2.4 requires `messages` or `prompt`
    // (an absent one used to normalize to an empty history, which is what `messages: []` gives).
    const request = ai.request({
      model: LanguageModel.make({ id: "fixture", provider: "fixture", route: routes[0]! }),
      messages: [],
    })
    const project: ProjectInput = {
      ...initial,
      assistantMessageID: SessionMessage.ID.make("msg_sdk"),
      attempt: 2,
      request,
      sources: new Map(),
    }
    expect(yield* input.hooks.project(project)).toBe(projection)
    const batch = { sessionID: initial.sessionID, revision: 8, projected: 50, tailSeq: 2, mode: "prepare" } as const
    expect(yield* input.hooks.floor(batch)).toBe(floor)
    const prepared: PreparedInput = {
      ...project,
      boundary: "latest",
      population: { boundary: 0, skipped: [] },
      intervals: [{ lo: 0, hi: 2 }],
    }
    yield* input.hooks.prepared(prepared)
    const lifecycle = { type: "reconcile", sessionID: initial.sessionID } as const
    yield* input.hooks.lifecycle(lifecycle)
    expect(hooks.map((entry) => entry[0])).toEqual(["owns", "preRender", "project", "floor", "prepared", "lifecycle"])
    expect(hooks[0]?.[3]).toBe(initial.model)
    expect(hooks[0]?.[4]).toBe(parent)
    expect(hooks[1]?.[1]).toBe(initial)
    expect(hooks[2]?.[1]).toBe(project)
    expect(hooks[4]?.[1]).toBe(prepared)
    const options = { presented: false, bodies: true } as const
    const body = { presented: false } as const
    const commit = { base: 8, author: { kind: "preparation" }, records: [] } as const
    const since = { since: 3 }
    yield* Effect.promise(async () => {
      expect(await api.view(initial.sessionID, options)).toBe(view)
      await api.bodies(initial.sessionID, undefined, body)
      await api.commit(initial.sessionID, commit)
      await api.readings(initial.sessionID, since)
    })
    expect(calls.map((entry) => entry[0])).toEqual(["view", "bodies", "commit", "readings"])
    expect(api.api).toBe(domain.api)
    expect(Object.hasOwn(api, "release")).toBe(false)
    expect(Object.hasOwn(api, "reenroll")).toBe(false)
    expect(calls[0]?.[2]).toBe(options)
    expect(calls[1]?.[2]).toBeUndefined()
    expect(calls[1]?.[3]).toBe(body)
    expect(calls[2]?.[2]).toBe(commit)
    expect(calls[3]?.[2]).toBe(since)
    expect(disposed.count).toBe(0)
    yield* Scope.close(scope, Exit.void)
    expect(disposed.count).toBe(1)
    yield* Effect.promise(() => captured.registration!.dispose())
    expect(disposed.count).toBe(1)
  }),
)
