// CP-ocp-103 follow-up (CP-ocp-111 audit, ISC 745/747): a session with no stored agent runs as its project's default
// (native `Agent.select`, `session/context.ts:213-218`). Every `interlink` and `interlink_reset` resource is that
// effective agent, never "". Covered: a send to such a session, its `session_status` visibility (warm and cold), and
// the reset ask of the two task-authorized paths (a task's follow-up message and a converted return). Each case has an
// explicit-agent or allowed-default control.
import { beforeEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin/service"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import {
  call,
  enabled,
  execution,
  location,
  metadata,
  party,
  ref,
  scope,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }
const allowAll: Rule = { action: "interlink", resource: "*", effect: "allow" }

/**
 * Two contactable primary agents, `allowed` and `denied`; the caller `principal` may contact anything but `denied`, and
 * may reset any pair but one with `denied`. `default_agent` names the agent a session without one runs as.
 */
const config = (defaultAgent: string) => ({
  default_agent: defaultAgent,
  agents: {
    principal: {
      mode: "primary",
      model: "test/parent",
      permissions: [
        allowAll,
        { action: "interlink", resource: "denied", effect: "deny" },
        { action: "interlink_reset", resource: "*", effect: "allow" },
        { action: "interlink_reset", resource: "denied", effect: "deny" },
      ],
    },
    allowed: { mode: "primary", model: "test/parent", permissions: [allowAll] },
    denied: { mode: "primary", model: "test/parent", permissions: [allowAll] },
  },
})

/** A top-level session created with no agent, as native `Session.create` allows; it acts as `runsAs`. */
const unset = Effect.fn("InterlinkTest.unset")(function* (where: Location.Ref, runsAs: string) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ location: where, model: ref("test/parent") })
  expect(session.agent).toBeUndefined()
  const scoped = yield* scope(session)
  const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
  return { session, scoped, registry, agent: runsAs } satisfies Party
})

const sent = (result: { readonly status?: string }) => result.status === "completed"

describe("CP-ocp-103: a session with no stored agent is judged as its project's default agent", () => {
  for (const runsAs of ["denied", "allowed"])
    enabled.live(`a send to it: default ${runsAs} is ${runsAs === "denied" ? "refused" : "sent"}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config(runsAs))
          const caller = yield* party(where, "principal")
          const target = yield* unset(where, runsAs)
          const result = yield* call(caller, "interlink", { sessionID: target.session.id, prompt: "hello" })
          expect(sent(result)).toBe(runsAs === "allowed")
          // Control: the same agent stored explicitly is judged the same way.
          const explicit = yield* party(where, runsAs)
          const control = yield* call(caller, "interlink", { sessionID: explicit.session.id, prompt: "hello" })
          expect(sent(control)).toBe(runsAs === "allowed")
        }),
      ),
    )

  for (const runsAs of ["denied", "allowed"])
    enabled.live(`session_status lists it only if its default may be contacted: default ${runsAs}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config(runsAs))
          const caller = yield* party(where, "principal")
          const target = yield* unset(where, runsAs)
          const active = text(yield* call(caller, "session_status", { mode: "active" }))
          expect(active.includes(target.session.id)).toBe(runsAs === "allowed")
          const named = text(
            yield* call(caller, "session_status", { mode: "session", sessionIDs: [target.session.id] }),
          )
          expect(named.includes(`${target.session.id}: not visible`)).toBe(runsAs === "denied")
        }),
      ),
    )

  enabled.live("session_status does not list a cold session with no stored agent; a cold explicit one is listed", () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config("allowed"))
          const caller = yield* party(where, "principal")
          // A second project, never loaded: its default agent cannot be read without loading it.
          const far = yield* location(other, config("allowed"))
          const sessions = yield* Session.Service
          const cold = yield* sessions.create({ location: far, model: ref("test/parent") })
          const explicit = yield* sessions.create({
            location: far,
            agent: Agent.ID.make("allowed"),
            model: ref("test/parent"),
          })
          const service = yield* AcfInterlink.Service
          const active = text(yield* call(caller, "session_status", { mode: "active" }))
          expect(active).not.toContain(cold.id)
          expect(active).toContain(explicit.id)
          // Listing never loads the project.
          expect(yield* service.live(cold)).toBe(false)
        }),
      ),
    ),
  )

  // ISC 767 (re-audit of 51e9): with no stored agent and no agent read, an unset agent was taken as already judged.
  enabled.live("session_status hides a loaded session that runs as no agent; an explicit one beside it is listed", () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config("allowed"))
          const caller = yield* party(where, "principal")
          // A second, loaded project where no agent is selectable, so native `Agent.select` resolves no default.
          const far = yield* location(other, config("allowed"))
          const sessions = yield* Session.Service
          const none = yield* sessions.create({ location: far, model: ref("test/parent") })
          const explicit = yield* sessions.create({
            location: far,
            agent: Agent.ID.make("allowed"),
            model: ref("test/parent"),
          })
          const agents = yield* Agent.Service.pipe(Effect.provide(yield* scope(none)))
          yield* agents.transform((editor) => {
            for (const entry of editor.list()) editor.update(entry.id, (info) => void (info.mode = "subagent"))
          })
          const service = yield* AcfInterlink.Service
          expect(yield* service.live(none)).toBe(true)
          expect(yield* service.agentOf(none)).toBeUndefined()
          const active = text(yield* call(caller, "session_status", { mode: "active" }))
          expect(active).not.toContain(none.id)
          expect(active).toContain(explicit.id)
          const named = text(
            yield* call(caller, "session_status", { mode: "session", sessionIDs: [none.id, explicit.id] }),
          )
          expect(named).toContain(`${none.id}: not visible`)
          expect(named).not.toContain(`${explicit.id}: not visible`)
        }),
      ),
    ),
  )

  // ISC 767: an incomplete plugin catalog makes the identity read return stored facts with no agent; the session still
  // runs as its project's default, which is what is judged.
  for (const runsAs of ["denied", "allowed"])
    enabled.live(`session_status with an incomplete catalog judges the native default: default ${runsAs}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config(runsAs))
          const caller = yield* party(where, "principal")
          const target = yield* unset(where, runsAs)
          const plugins = yield* Plugin.Service.pipe(Effect.provide(target.scoped))
          const original = plugins.contextInventory!
          const mutable = plugins as { contextInventory?: typeof original }
          mutable.contextInventory = () => ({ ...original(), complete: false })
          yield* Effect.gen(function* () {
            const service = yield* AcfInterlink.Service
            // The read no longer names the agent; native selection still does.
            const read = yield* service.identify(target.session).pipe(Effect.option)
            expect(read._tag === "Some" ? read.value.identity.agentID : undefined).toBeUndefined()
            expect(yield* service.agentOf(target.session)).toBe(Agent.ID.make(runsAs))
            const active = text(yield* call(caller, "session_status", { mode: "active" }))
            expect(active.includes(target.session.id)).toBe(runsAs === "allowed")
            const named = text(
              yield* call(caller, "session_status", { mode: "session", sessionIDs: [target.session.id] }),
            )
            expect(named.includes(`${target.session.id}: not visible`)).toBe(runsAs === "denied")
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                mutable.contextInventory = original
              }),
            ),
          )
          expect(plugins.contextInventory!().complete).toBe(true)
        }),
      ),
    )

  const limited = withSettings({ pairLimit: 1 })

  for (const runsAs of ["denied", "allowed"])
    limited.live(
      `a task's follow-up past the pair limit is reset-asked over the party's default: ${runsAs === "denied" ? "denied, refused" : "allowed, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, config(runsAs))
            const caller = yield* party(where, "principal")
            // The caller may not task `denied` itself, so in that case the party opens the task; either way the caller's
            // message cites it and is authorized by the task, leaving the reset ask as the only rule it meets.
            const target = yield* unset(where, runsAs)
            const task =
              runsAs === "allowed"
                ? yield* call(caller, "interlink", { kind: "task", sessionID: target.session.id, prompt: "work" })
                : yield* call(target, "interlink", { kind: "task", sessionID: caller.session.id, prompt: "work" })
            expect(sent(task)).toBe(true)
            const followUp = yield* call(caller, "interlink", {
              kind: "message",
              task: metadata(task).id,
              prompt: "past the limit",
            })
            expect(sent(followUp)).toBe(runsAs === "allowed")
          }),
        ),
    )

  for (const runsAs of ["denied", "allowed"])
    limited.live(
      `a converted return past the pair limit is reset-asked over its caller's default: ${runsAs === "denied" ? "denied, refused" : "allowed, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, config(runsAs))
            const holder = yield* party(where, "principal")
            const caller = yield* unset(where, runsAs)
            const task = yield* call(caller, "interlink", {
              kind: "task",
              sessionID: holder.session.id,
              prompt: "work",
            })
            expect(sent(task)).toBe(true)
            const id = metadata(task).id
            expect(sent(yield* call(holder, "interlink", { kind: "return", task: id, prompt: "done" }))).toBe(true)
            // The task is closed, so a second return is a counted message to its caller (§2.3 Return).
            const again = yield* call(holder, "interlink", { kind: "return", task: id, prompt: "more" })
            expect(sent(again)).toBe(runsAs === "allowed")
          }),
        ),
    )

  enabled.live("the refusal for a session whose project resolves no default agent names it", () =>
    Effect.sync(() =>
      expect(InterlinkText.refusal.noDefaultAgent("ses_x")).toBe(
        "ses_x has no agent of its own, and its project resolves no default agent; contact with it is refused.",
      ),
    ),
  )
})
