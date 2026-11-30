// ACF: CP-ocp-113 (CP 2.8, 2.11; K 2.8.2a; CP-ocp-114's disable-startup recovery, for N-07). K's marker status
// consumer: with N's enrolment fact `absent`, N's memory-only `dispatchState()` reading `off` with cause `not-active`
// (the disabled-startup marker) puts N's observation, labelled as the link's diagnostic, on the links line of the own
// view and `peers`, in place of the generic cause, whether K's storage was never created or its footprint exists. With
// no marker the lines are the bytes this file captured before the consumer, `status-marker.base.json`. A present fact
// (`active`, `retired`, `unavailable`) keeps its rules. One discriminating pair per condition. Synthetic IDs only.
import { expect } from "bun:test"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import type { NetworkInput, SessionID } from "@opencode/core/acf/interlink/contract"
import type { DispatchState, EnrollmentFact, PeerSetupFailure } from "@opencode/core/acf/interlink/network/contract"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkPeerStatus } from "@opencode/core/acf/interlink/peer/status"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Database } from "@opencode/core/database/database"
import { call, enabled, location, party, text, withDir } from "../harness"
import { InterlinkPeerScope, parts, routes } from "./harness"
import { fact } from "./receive.fixtures"
import { home, outboxExists } from "./remote.fixtures"

const time = InterlinkText.localTime
const absent: EnrollmentFact = { type: "absent" }
/** N's disable-startup observation (CP-ocp-114 2.10's template), with synthetic values. */
const OBSERVATION =
  "cross-home links disabled at startup by the enrolment helper at 2026-01-02 03:04 +00:00 (target home-fixture); run the helper's enable-startup to restore, or retire"
/** N's marker time, K's links-off time and K's own readiness time fall in different rendered minutes. */
const DISABLED_AT = 2 * 60_000
const LINKS_OFF_AT = 10 * 60_000
const K_SINCE = 15 * 60_000
const off = (cause: PeerSetupFailure["cause"], observation: string): DispatchState => ({
  type: "off",
  failure: { cause, observation, since: DISABLED_AT },
})
const marker = () => off("not-active", OBSERVATION)
/** The one line the marker gives, below `stored` (never created) and at `links-off` (footprint). */
const disabledLine = (since?: number) =>
  `Links to other services: off${since === undefined ? "" : ` since ${time(since)}`} · the link's diagnostic: ${OBSERVATION}.`

// The no-marker bytes, captured by this file's "no marker" tests with ACF_CAPTURE_MARKER_STATUS=<absolute file> at
// the branch's HEAD before the consumer (`ff6239a246`), under K-T-T17's rules: a clean tree but this file, the HEAD
// recorded, only the capture run, the bytes committed with the test (the file's JSON whitespace then the formatter's;
// the strings are compared). K's links-off time and the machine's temporary root are masked; nothing else varies.
const capture = process.env.ACF_CAPTURE_MARKER_STATUS
const root = realpathSync(os.tmpdir())
const mask = (bytes: string, since?: number) =>
  [JSON.stringify(root).slice(1, -1), root, root.replaceAll("\\", "/")].reduce(
    (value, part) => value.split(part).join("<tmp>"),
    since === undefined ? bytes : bytes.split(time(since)).join("<since>"),
  )
const Lines = Schema.Struct({ own: Schema.String, peers: Schema.Array(Schema.String) })
const Base = Schema.Struct({ base: Schema.String, platform: Schema.String, neverCreated: Lines, footprint: Lines })
type Lines = typeof Lines.Type
const captured: { neverCreated?: Lines; footprint?: Lines } = {}
const record = (key: "neverCreated" | "footprint", lines: Lines) => {
  captured[key] = lines
  writeFileSync(
    capture!,
    JSON.stringify({ base: "ff6239a246", platform: process.platform, ...captured }, null, 2) + "\n",
    "utf8",
  )
}
const base =
  capture === undefined
    ? Schema.decodeUnknownSync(Schema.fromJsonString(Base))(
        readFileSync(path.join(import.meta.dir, "status-marker.base.json"), "utf8"),
      )
    : undefined

/** The own view through the real `session_status` tool, and `peers` from K's part (absent declares no `peers` mode). */
const views = (dir: string) =>
  Effect.gen(function* () {
    const a = yield* party(yield* location(dir), "principal")
    const own = text(yield* call(a, "session_status", {}))
    const service = yield* AcfInterlink.Service
    const peers = yield* service.remotePeers
    return { own, peers: [...peers] }
  })

/** A database copied from a home that once joined: native's table from a local message, then K's tables beside it. */
const footprint = (earlier: string) =>
  Effect.gen(function* () {
    const first = yield* location(earlier)
    const x = yield* party(first, "principal")
    const y = yield* party(first, "principal")
    yield* call(x, "interlink", { kind: "message", sessionID: y.session.id, prompt: "make the table" })
    const db = (yield* Database.Service).db
    yield* InterlinkPeerTables.baseStep(db)
    yield* InterlinkPeerTables.peerTables(db)
  })

const booted = Effect.gen(function* () {
  const service = yield* AcfInterlink.Service
  yield* service.afterRecovery(yield* service.boot)
  return yield* service.peerState
})

home({ fact: absent, dispatchState: marker }).live(
  "never created, the marker: N's diagnostic, labelled, on the own view and `peers`; K stays `off`, no table, no read",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const state = yield* booted
        expect(state).toEqual({ readiness: "off" })
        expect(yield* outboxExists).toBe(false)
        const seen = yield* views(dir)
        expect(seen.own.split("\n")).toContain(disabledLine())
        expect(seen.peers).toEqual([disabledLine(), "Cross-service records here: none."])
      }),
    ),
)

enabled.live("never created, no marker: the own view and `peers` are the captured never-joined bytes", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      yield* booted
      const seen = yield* views(dir)
      const got = { own: mask(seen.own), peers: seen.peers.map((line) => mask(line)) }
      if (capture !== undefined) return record("neverCreated", got)
      expect(got).toEqual({ own: base!.neverCreated.own, peers: [...base!.neverCreated.peers] })
      // The confusable side: the marker's line is not among them.
      expect(got.own).not.toContain("the link's diagnostic")
    }),
  ),
)

home({ fact: absent, dispatchState: () => off("listener", "listener lost (fixture)") }).live(
  "never created, no marker: N's `off` with another cause is not the marker; the captured never-joined bytes",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        if (capture !== undefined) return
        yield* booted
        const seen = yield* views(dir)
        expect({ own: mask(seen.own), peers: seen.peers }).toEqual({
          own: base!.neverCreated.own,
          peers: [...base!.neverCreated.peers],
        })
      }),
    ),
)

home({ fact: absent, dispatchState: marker }).live(
  "footprint, the marker: links off with N's diagnostic in place of the generic cause; readiness and K's cause unchanged",
  () =>
    withDir((earlier) =>
      withDir((dir) =>
        Effect.gen(function* () {
          yield* footprint(earlier)
          const state = yield* booted
          // Store, readiness and K's own cause are as with no marker: only the line's text differs.
          expect(state.readiness).toBe("links-off")
          expect(state.unavailable?.observation).toBe(
            "this service holds cross-service records but has no current enrolment",
          )
          const since = state.unavailable!.since
          const seen = yield* views(dir)
          expect(seen.own.split("\n")).toContain(disabledLine(since))
          expect(seen.own).not.toContain("has no current enrolment")
          expect(seen.peers[0]).toBe(disabledLine(since))
          // Rendering wrote nothing to K's state.
          const service = yield* AcfInterlink.Service
          expect(yield* service.peerState).toEqual(state)
        }),
      ),
    ),
)

enabled.live("footprint, no marker: the own view and `peers` are the captured bytes, the generic cause kept", () =>
  withDir((earlier) =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* footprint(earlier)
        const state = yield* booted
        expect(state.readiness).toBe("links-off")
        const since = state.unavailable!.since
        const seen = yield* views(dir)
        const got = { own: mask(seen.own, since), peers: seen.peers.map((line) => mask(line, since)) }
        if (capture !== undefined) return record("footprint", got)
        expect(got).toEqual({ own: base!.footprint.own, peers: [...base!.footprint.peers] })
        expect(got.own).toContain("this service holds cross-service records but has no current enrolment")
      }),
    ),
  ),
)

// K's part, by state and fact: the marker is read only with the fact `absent`; any other `dispatchState` value, or a
// present fact, gives the lines K gives with no `dispatchState` at all.
const CALLER = "ses_fixture_marker_caller" as SessionID
const retired = {
  type: "retired",
  own: fact.own,
  endRecordID: "record-fixture",
  revokedAt: 0,
} as unknown as EnrollmentFact
const unavailable: EnrollmentFact = {
  type: "unavailable",
  failure: { cause: "vault", observation: "the host store could not be read (fixture)", since: 2_000 },
}
const partLines = (
  readiness: InterlinkPeerScope.Readiness,
  value: EnrollmentFact,
  dispatchState: NetworkInput["dispatchState"],
  down?: PeerSetupFailure,
  failed?: InterlinkPeerScope.Peer["failed"],
) =>
  Effect.gen(function* () {
    const made = yield* parts(readiness, {
      fact: value,
      ...(dispatchState === undefined ? {} : { surface: { dispatchState } }),
    })
    // Pinned, so two builds render the same `starting (since ...)`.
    made.base.peer.since = K_SINCE
    if (down !== undefined) made.base.peer.unavailable = down
    if (failed !== undefined) made.base.peer.failed = failed
    const status = yield* InterlinkPeerStatus.make(made.base, made.sendPart.outbox)
    return { own: [...(yield* status.own(CALLER))], peers: [...(yield* status.peers())] }
  })

routes.live(
  "the fact `absent`, K's part: only `off` with cause `not-active` is the marker; `closed`, `open` and another cause are not",
  () =>
    Effect.gen(function* () {
      const generic: PeerSetupFailure = {
        cause: "not-active",
        observation: "this service holds cross-service records but has no current enrolment",
        since: LINKS_OFF_AT,
      }
      for (const [readiness, down] of [
        ["off", undefined],
        ["links-off", generic],
      ] as const) {
        const plain = yield* partLines(readiness, absent, undefined, down)
        for (const state of [
          () => ({ type: "closed" }) as const,
          () => ({ type: "open" }) as const,
          () => off("listener", "listener lost (fixture)"),
        ])
          expect(yield* partLines(readiness, absent, state, down)).toEqual(plain)
        // Below `stored` the generic line is omitted, so the marker's is added; at `links-off` it replaces the generic.
        const shown = yield* partLines(readiness, absent, marker, down)
        const line = disabledLine(down?.since)
        expect(shown.own).toEqual([line])
        expect(shown.peers).toEqual([line, ...plain.peers.slice(readiness === "off" ? 0 : 1)])
      }
      // K's own lines stand with the marker: links still starting (storage, then repair), and a setup step that failed.
      const step = { step: "storage", cause: "disk full (fixture)", since: 5_000 }
      for (const [readiness, failed] of [
        ["storing", undefined],
        ["classified", undefined],
        ["off", step],
      ] as const) {
        const plain = yield* partLines(readiness, absent, undefined, undefined, failed)
        expect(plain.own[0]).toMatch(failed === undefined ? /: starting \(since / : /: did not start: disk full/)
        expect(yield* partLines(readiness, absent, marker, undefined, failed)).toEqual(plain)
      }
    }),
)

routes.live(
  "a present fact keeps its rules: `active` links off, `retired` and `unavailable` show no marker, whatever N's `dispatchState` reads",
  () =>
    Effect.gen(function* () {
      const listener: PeerSetupFailure = { cause: "listener", observation: "listener lost (fixture)", since: 4_000 }
      for (const [readiness, value, down] of [
        ["links-off", fact as EnrollmentFact, listener],
        ["linked", fact as EnrollmentFact, undefined],
        ["retired", retired, undefined],
        ["off", unavailable, (unavailable as Extract<EnrollmentFact, { type: "unavailable" }>).failure],
      ] as const) {
        const plain = yield* partLines(readiness, value, undefined, down)
        let reads = 0
        const read = yield* partLines(
          readiness,
          value,
          () => {
            reads++
            return marker()
          },
          down,
        )
        expect(read).toEqual(plain)
        expect([...read.own, ...read.peers].join("\n")).not.toContain(OBSERVATION)
        // A present fact never reads N's dispatch state for status.
        expect(reads).toBe(0)
      }
    }),
)
