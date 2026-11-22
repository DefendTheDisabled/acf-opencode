// ACF: CP-ocp-113 slice 8 (2.21; K 2.8.10; CP-ocp-114 2.9). K-T-SEAMS' carrier part, the settings half: an
// instrumented server's only K input is the carrier's `kernel` part, so K's shortened constants travel in it. A
// remote task's period is the carrier's when it gives one, over `configured`'s own settings; with none, K's
// default. Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { defaults, type KTestControls } from "@opencode/core/acf/interlink/contract"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { call, location, nodeList, party, replacements, withDir } from "../harness"
import { A } from "./receive.fixtures"
import { REMOTE, doubles, linkedUp, outbox } from "./remote.fixtures"

const SHORT = 123_000
const homeWith = (input: { readonly peer?: { readonly ordinaryPeriodMs: number }; readonly test?: KTestControls }) =>
  testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({ enabled: true, network: doubles().network, ...input }),
    ]),
  )

/** A remote task's period as written: its expiry less its enqueue time, bracketed by the clock around the call. */
const period = (dir: string) =>
  Effect.gen(function* () {
    expect(yield* linkedUp).toBe("linked")
    const a = yield* party(yield* location(dir), "principal")
    const before = Date.now()
    yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "period" })
    const after = Date.now()
    const [row] = yield* outbox
    return { low: row!.expires_at - after, high: row!.expires_at - before }
  })
const within = (value: number, bracket: { readonly low: number; readonly high: number }) =>
  bracket.low <= value && value <= bracket.high

homeWith({ peer: { ordinaryPeriodMs: 200_000 }, test: { settings: { peer: { ordinaryPeriodMs: SHORT } } } }).live(
  "K-T-SEAMS' carrier part (settings): the carrier's shortened period replaces `configured`'s own",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const bracket = yield* period(dir)
        expect(within(SHORT, bracket)).toBe(true)
        expect(within(200_000, bracket)).toBe(false)
      }),
    ),
)

homeWith({}).live("K-T-SEAMS' carrier part (settings), control: with no carrier, K's default period", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      expect(within(defaults.peer.ordinaryPeriodMs, yield* period(dir))).toBe(true)
    }),
  ),
)
