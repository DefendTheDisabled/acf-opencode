// ACF: CP-ocp-113 slice 8 (K-FI-NH1 (d); CP-ocp-115's H run). Row (d)'s two failing plans' boot cuts, run at the D
// level through the real service's `boot` and `afterRecovery`. The failed plan's cut is reached on both attempts, the
// branch's and peer resume's one rerun, and leaves K failed, never linked. The recovered plan's, the same `fail every`
// at `k.branch.after-storage`, is reached once and K links, because K is already `stored` there and the rerun starts
// past it; each is the other's confusable. Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import type { NetworkInput, PeerHandlers } from "@opencode/core/acf/interlink/contract"
import type { DispatchOpenResult } from "@opencode/core/acf/interlink/network/contract"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { nodeList, replacements } from "../harness"
import { plans, type Cut, type Step } from "./h/plans"
import { CONTEXT, OWN, partial, valid, validityDouble } from "./harness"

const active = {
  type: "active",
  own: {
    serviceID: OWN.serviceID,
    hostID: OWN.hostID,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as NetworkInput["fact"]

/** The cuts A's first boot carries in a plan. */
const bootCuts = (name: keyof typeof plans) =>
  plans[name].steps.find((step): step is Extract<Step, { step: "start" }> => step.step === "start" && step.home === "a")
    ?.boot?.cuts ?? []

/** An enrolled home whose N opens and stays open, with the given boot cuts carried out as the child would. */
const home = (cuts: readonly Cut[]) => {
  const fired = { count: 0 }
  const cut = (name: string) => {
    const planned = cuts.find((item) => item.cut === name)
    if (planned === undefined) return Effect.void
    fired.count++
    if (planned.fire === "once" && fired.count > 1) return Effect.void
    return planned.action === "fail" ? Effect.die(new Error("the plan's fail action (fixture)")) : Effect.void
  }
  const effect = testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({
        enabled: true,
        network: partial({
          fact: active,
          validity: validityDouble(() => valid).read,
          ownServiceID: () => OWN.serviceID,
          registerHandlers: (_handlers: PeerHandlers) => () => {},
          subscribe: () => () => {},
          openDispatch: (publish: () => Effect.Effect<void>) =>
            Effect.as(publish(), { type: "open" } satisfies DispatchOpenResult as DispatchOpenResult),
          dispatchState: () => ({ type: "open" }) as const,
        }),
        test: { cut },
      }),
    ]),
  )
  return { effect, fired }
}

const started = Effect.gen(function* () {
  const service = yield* AcfInterlink.Service
  yield* service.afterRecovery(yield* service.boot)
  return yield* service.peerState
})

const failed = bootCuts("K-FI-NH1 (d) failed")
const planned = home(failed)
planned.effect.live("K-FI-NH1 (d) failed's plan: its cut fails both attempts, and K stays failed, never linked", () =>
  Effect.gen(function* () {
    expect(failed.map((item) => [item.action, item.fire])).toEqual([["fail", "every"]])
    const state = yield* started
    expect(planned.fired.count).toBe(2)
    expect(state.readiness).toBe("stored")
    expect(state.failed?.step).toBe("classification")
  }),
)

const recovered = bootCuts("K-FI-NH1 (d) recovered")
const storage = home(recovered)
storage.effect.live(
  "K-FI-NH1 (d) recovered's plan, the failed plan's confusable: `fail every` after storage is reached once, and K links",
  () =>
    Effect.gen(function* () {
      expect(recovered.map((item) => [item.cut, item.action, item.fire])).toEqual([
        ["k.branch.after-storage", "fail", "every"],
      ])
      const state = yield* started
      expect(storage.fired.count).toBe(1)
      expect(state.readiness).toBe("linked")
      expect(state.failed).toBeUndefined()
    }),
)
