// CP-ocp-103 2.13 config seam: `interlink` (top level since CP-ocp-117; `experimental.interlink` is its deprecated
// alias) and the per-agent `interlink_per_turn`, through the real normalizer and, for the per-agent limit, the real
// Location's agents and the real counted gate.
import { beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { Document, Info } from "@opencode/schema/config"
import { Agent } from "@opencode/core/agent"
import {
  call,
  configuration,
  execution,
  idle,
  location,
  party,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const top = (input: unknown) => {
  const result = ConfigNormalize.normalize({ interlink: input })
  if (result.type !== "normalized") throw new Error("rejected")
  return { interlink: result.encoded.interlink, diagnostics: result.diagnostics }
}

describe("interlink", () => {
  test("keeps its four keys (CP-104 B2 adds marker) and ignores others", () => {
    const result = top({ enabled: true, pair_limit: 3, per_turn: 5, boot_stage_ms: 0, marker: false })
    expect(result.interlink).toEqual({ enabled: true, pair_limit: 3, per_turn: 5, marker: false })
    expect(result.diagnostics).toEqual([])
    expect(top({ marker: "yes" }).interlink).toBeUndefined()
  })

  test("a block without enabled stays a block without enabled; nothing defaults it on", () => {
    expect(top({ pair_limit: 3 }).interlink).toEqual({ pair_limit: 3 })
    expect(top({}).interlink).toEqual({})
  })

  test("an invalid block is dropped with a diagnostic, never half-applied", () => {
    const result = top({ enabled: true, pair_limit: 0 })
    expect(result.interlink).toBeUndefined()
    expect(result.diagnostics.map((item) => item.path.join("."))).toEqual(["interlink"])
    expect(top({ enabled: "yes" }).interlink).toBeUndefined()
  })

  test("the experimental name is a deprecated alias with the same validation", () => {
    const alias = ConfigNormalize.normalize({ experimental: { interlink: { enabled: true, per_turn: 5 } } })
    expect(alias).toEqual({
      type: "normalized",
      encoded: { interlink: { enabled: true, per_turn: 5 } },
      diagnostics: [
        {
          kind: "deprecated",
          path: ["experimental", "interlink"],
          message: "deprecated setting: use top-level interlink",
        },
      ],
    })
    const invalid = ConfigNormalize.normalize({ experimental: { interlink: { enabled: true, pair_limit: 0 } } })
    expect(invalid.type === "normalized" ? invalid.encoded.interlink : "rejected").toBeUndefined()
    expect(invalid.type === "normalized" ? invalid.diagnostics.map((item) => item.kind) : []).toEqual([
      "deprecated",
      "invalid",
    ])
  })
})

const limited = withSettings({ perTurn: 5 })
const send = (from: Party, to: Party) => call(from, "interlink", { sessionID: to.session.id, prompt: "hello" })
const capped = {
  agents: {
    ...configuration.agents,
    principal: { ...configuration.agents.principal, interlink_per_turn: 2 },
  },
}

describe("interlink_per_turn", () => {
  limited.live(
    "set on an agent, it is that agent's per-turn limit; unset, the key is absent and the home's applies",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, capped)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const agents = yield* Agent.Service.pipe(Effect.provide(a.scoped))
          expect((yield* agents.get(Agent.ID.make("principal")))?.interlinkPerTurn).toBe(2)
          // ISC 179: unset stays absent from Agent.Info, as task_budget does.
          expect("interlinkPerTurn" in (yield* agents.get(Agent.ID.make("plain")))!).toBe(false)
          expect((yield* send(a, b)).status).toBe("completed")
          expect((yield* send(a, b)).status).toBe("completed")
          const third = yield* send(a, b)
          expect(third.status).toBe("error")
          expect(text(third)).toContain("You have sent 2 Interlink tasks and messages in this turn")
          yield* idle(a.session.id)
          expect((yield* send(a, b)).status).toBe("completed")
        }),
      ),
  )

  limited.live("without it the home's per_turn applies to the same agent (confusable control)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        for (let index = 0; index < 5; index++) expect((yield* send(a, b)).status).toBe("completed")
        const sixth = yield* send(a, b)
        expect(text(sixth)).toContain("You have sent 5 Interlink tasks and messages in this turn")
      }),
    ),
  )
})

describe("InterlinkConfig.read (per Location, per key)", () => {
  const doc = (interlink: unknown) => new Document({ type: "document", info: new Info({ interlink } as never) })
  test("off unless a document sets enabled: true; a later document's key wins, other keys are kept", () => {
    expect(InterlinkConfig.read([])).toEqual({ on: false, marker: false, userTasks: false })
    expect(InterlinkConfig.read([doc({ pair_limit: 3 })])).toEqual({
      on: false,
      pairLimit: 3,
      marker: false,
      userTasks: false,
    })
    // The home's document turns it on; a project's later document overrides only what it sets.
    expect(InterlinkConfig.read([doc({ enabled: true, per_turn: 9 }), doc({ pair_limit: 4 })])).toEqual({
      on: true,
      perTurn: 9,
      pairLimit: 4,
      marker: true,
      userTasks: false,
    })
    expect(InterlinkConfig.read([doc({ enabled: true }), doc({ enabled: false })])).toEqual({
      on: false,
      marker: false,
      userTasks: false,
    })
    // CP-ocp-104 2.2: the marker is its own key, layered the same way; on its own it turns nothing on (m-16).
    expect(InterlinkConfig.read([doc({ marker: true })])).toEqual({ on: false, marker: true, userTasks: false })
    expect(InterlinkConfig.read([doc({ enabled: true, marker: true }), doc({ marker: false })])).toEqual({
      on: true,
      marker: false,
      userTasks: false,
    })
  })

  // ACF: CP-ocp-117. An unset marker follows `enabled`: on wherever Interlink is on; an explicit false turns it off.
  test("an unset marker follows enabled", () => {
    expect(InterlinkConfig.read([doc({ enabled: true })])).toEqual({ on: true, marker: true, userTasks: false })
    expect(InterlinkConfig.read([doc({ enabled: true, marker: false })])).toEqual({
      on: true,
      marker: false,
      userTasks: false,
    })
    expect(InterlinkConfig.read([doc({ marker: false }), doc({ enabled: true })])).toEqual({
      on: true,
      marker: false,
      userTasks: false,
    })
    expect(InterlinkConfig.read([doc({ enabled: false })])).toEqual({ on: false, marker: false, userTasks: false })
  })
  // CP-ocp-121 C26: User Tasks, off unless set, and on only where Interlink is on; layered per key.
  test("user_tasks is off unless set, follows layering, and needs Interlink on", () => {
    expect(InterlinkConfig.read([doc({ enabled: true, user_tasks: true })]).userTasks).toBe(true)
    expect(InterlinkConfig.read([doc({ user_tasks: true })]).userTasks).toBe(false)
    expect(InterlinkConfig.read([doc({ enabled: true, user_tasks: true }), doc({ enabled: false })]).userTasks).toBe(
      false,
    )
    expect(InterlinkConfig.read([doc({ enabled: true, user_tasks: true }), doc({ pair_limit: 4 })]).userTasks).toBe(
      true,
    )
    expect(InterlinkConfig.read([doc({ enabled: true, user_tasks: true }), doc({ user_tasks: false })]).userTasks).toBe(
      false,
    )
    expect(InterlinkConfig.read([doc({ user_tasks: true }), doc({ enabled: true })]).userTasks).toBe(true)
  })
})
