// ACF: CP-ocp-113 slice 8 (2.21; K 2.8.10; CP-ocp-114 2.9). K-T-SEAMS' carrier part, the settings half: an
// instrumented server's only K input is the carrier's `kernel` part, so K's shortened constants travel in it. They
// replace `configured`'s own field by field: a field the carrier names is the carrier's, one it does not name keeps
// `configured`'s, and with no carrier K's defaults stand. A remote task's period, written from its one enqueue time,
// shows the value K acts on. Native's stage under the override is CP-ocp-115's S74. Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { defaults, type KTestControls } from "@opencode/core/acf/interlink/contract"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { call, location, nodeList, party, replacements, withDir } from "../harness"
import { A } from "./receive.fixtures"
import { REMOTE, doubles, linkedUp, outbox } from "./remote.fixtures"

const SHORT = 123_000
const SETTLEMENT = 77_000
const homeWith = (input: {
  readonly peer?: { readonly ordinaryPeriodMs?: number; readonly settlementPeriodMs?: number }
  readonly bootStageMs?: number
  readonly test?: KTestControls
}) =>
  testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({ enabled: true, network: doubles().network, ...input }),
    ]),
  )

/** A remote task's period as written: its expiry less its enqueue time, both from the one enqueue. */
const period = (dir: string) =>
  Effect.gen(function* () {
    expect(yield* linkedUp).toBe("linked")
    const a = yield* party(yield* location(dir), "principal")
    yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "period" })
    const [row] = yield* outbox
    return row!.expires_at - row!.time_created
  })

homeWith({
  peer: { ordinaryPeriodMs: 200_000, settlementPeriodMs: SETTLEMENT },
  bootStageMs: 5_000,
  test: { settings: { bootStageMs: 50, peer: { ordinaryPeriodMs: SHORT } } },
}).live(
  "K-T-SEAMS' carrier part (settings): the carrier's fields replace `configured`'s, and `configured`'s other fields stand",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const { settings } = yield* AcfInterlink.Service
        expect([settings.bootStageMs, settings.peer.ordinaryPeriodMs, settings.peer.settlementPeriodMs]).toEqual([
          50,
          SHORT,
          SETTLEMENT,
        ])
        expect(settings.peer.restartGraceMs).toBe(defaults.peer.restartGraceMs)
        expect(yield* period(dir)).toBe(SHORT)
      }),
    ),
)

homeWith({}).live("K-T-SEAMS' carrier part (settings), control: with no carrier, K's defaults", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const { settings } = yield* AcfInterlink.Service
      expect([settings.bootStageMs, settings.peer]).toEqual([defaults.bootStageMs, defaults.peer])
      expect(yield* period(dir)).toBe(defaults.peer.ordinaryPeriodMs)
    }),
  ),
)
