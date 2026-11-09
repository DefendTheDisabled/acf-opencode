// CP-ocp-103 2.13 config seam: `experimental.interlink` and the per-agent `interlink_per_turn`, through the real
// normalizer and, for the per-agent limit, the real Location's agents and the real counted gate.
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

const experimental = (input: unknown) => {
  const result = ConfigNormalize.normalize({ experimental: input })
  if (result.type !== "normalized") throw new Error("rejected")
  return { experimental: result.encoded.experimental, diagnostics: result.diagnostics }
}

describe("experimental.interlink", () => {
  test("keeps its four keys (CP-104 B2 adds marker) and ignores others", () => {
    const result = experimental({
      interlink: { enabled: true, pair_limit: 3, per_turn: 5, boot_stage_ms: 0, marker: false },
    })
    expect(result.experimental).toEqual({ interlink: { enabled: true, pair_limit: 3, per_turn: 5, marker: false } })
    expect(result.diagnostics).toEqual([])
    expect(experimental({ interlink: { marker: "yes" } }).experimental).toBeUndefined()
  })

  test("a block without enabled stays a block without enabled; nothing defaults it on", () => {
    expect(experimental({ interlink: { pair_limit: 3 } }).experimental).toEqual({ interlink: { pair_limit: 3 } })
    expect(experimental({ interlink: {} }).experimental).toEqual({ interlink: {} })
  })

  test("an invalid block is dropped with a diagnostic, never half-applied", () => {
    const result = experimental({ interlink: { enabled: true, pair_limit: 0 } })
    expect(result.experimental).toBeUndefined()
    expect(result.diagnostics.map((item) => item.path.join("."))).toEqual(["experimental.interlink"])
    expect(experimental({ interlink: { enabled: "yes" } }).experimental).toBeUndefined()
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
  const doc = (interlink: unknown) =>
    new Document({ type: "document", info: new Info({ experimental: { interlink } as never }) })
  test("off unless a document sets enabled: true; a later document's key wins, other keys are kept", () => {
    expect(InterlinkConfig.read([])).toEqual({ on: false, marker: false })
    expect(InterlinkConfig.read([doc({ pair_limit: 3 })])).toEqual({ on: false, pairLimit: 3, marker: false })
    // The home's document turns it on; a project's later document overrides only what it sets.
    expect(InterlinkConfig.read([doc({ enabled: true, per_turn: 9 }), doc({ pair_limit: 4 })])).toEqual({
      on: true,
      perTurn: 9,
      pairLimit: 4,
      marker: false,
    })
    expect(InterlinkConfig.read([doc({ enabled: true }), doc({ enabled: false })])).toEqual({
      on: false,
      marker: false,
    })
    // CP-ocp-104 2.2: the marker is its own key, layered the same way; on its own it turns nothing on (m-16).
    expect(InterlinkConfig.read([doc({ marker: true })])).toEqual({ on: false, marker: true })
    expect(InterlinkConfig.read([doc({ enabled: true, marker: true }), doc({ marker: false })])).toEqual({
      on: true,
      marker: false,
    })
  })
})
