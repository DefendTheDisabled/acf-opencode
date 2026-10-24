import { expect } from "bun:test"
import { Effect } from "effect"
import { Snapshot } from "../src/snapshot.js"
import { SessionSnapshot } from "../src/session/snapshot-coverage.js"
import { it } from "./lib/effect"

const fixture = () => {
  const state = { enabled: true, error: true }
  const snapshots = Snapshot.Service.of({
    scopeKey: crypto.randomUUID(),
    isEnabled: () => state.enabled,
    capture: () =>
      !state.enabled
        ? Effect.undefined
        : state.error
          ? Effect.fail(
              new Snapshot.Error({
                operation: "capture",
                code: "prepare",
                message: "private stderr and /private/path",
              }),
            )
          : Effect.succeed(Snapshot.ID.make("healthy")),
    files: () => Effect.succeed([]),
    diff: () => Effect.succeed([]),
    restore: () => Effect.void,
    transform: () => Effect.succeed({ dispose: Effect.void }),
    reload: () => Effect.void,
  })
  const publish = (outcome: SessionSnapshot.Capture, previous?: Snapshot.Presentation) =>
    SessionSnapshot.publish(
      snapshots.scopeKey,
      outcome,
      { status: outcome.unavailable ? "unavailable" : outcome.error ? "uncovered" : "covered" },
      previous,
      (fields) => Effect.succeed(fields),
    )
  return { state, snapshots, publish }
}

it.effect("first/change/N6 counts registered assistants once and commits no cadence on failed publication", () =>
  Effect.gen(function* () {
    const f = fixture()
    const first = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
    expect(first.notice).toMatchObject({ ordinal: 1, notice: "first", acknowledge: true })
    expect(first.notice?.text).toContain("Snapshot capture failed — capture (prepare).")
    expect(first.notice?.text).not.toContain("private")
    const tail = SessionSnapshot.tail(f.snapshots)
    expect(tail[0]).toMatchObject({ role: "user", requestOnly: true })
    const retry = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots), first.notice)
    expect(retry.notice).toMatchObject({ ordinal: 1, notice: "first" })
    const notices: Array<Snapshot.Presentation | undefined> = []
    for (const ordinal of [2, 3, 4, 5, 6, 7]) {
      const next = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
      expect(next.notice?.ordinal).toBe(ordinal)
      notices.push(next.notice)
    }
    expect(notices.map((notice) => notice?.notice)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "cadence",
      undefined,
    ])
    expect(notices[4]?.text).toContain("5 more assistant messages affected since the last notice; 6 in total.")
    expect(SessionSnapshot.tail(f.snapshots)).toEqual(tail)
    const changed = { error: new Snapshot.Error({ operation: "capture", code: "refresh", message: "private" }) }
    yield* SessionSnapshot.publish(f.snapshots.scopeKey, changed, { status: "uncovered" }, undefined, () =>
      Effect.fail("publication failed"),
    ).pipe(Effect.flip)
    const next = yield* f.publish(changed)
    expect(next.notice).toMatchObject({ ordinal: 8, notice: "changed", fingerprint: "capture:refresh" })
    f.state.error = false
    yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
  }),
)

it.effect("stale success cannot close a newer failure; genuine recovery can leave the interval uncovered", () =>
  Effect.gen(function* () {
    const f = fixture()
    const first = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
    f.state.error = false
    const stale = yield* SessionSnapshot.capture(f.snapshots)
    f.state.error = true
    yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
    const ignored = yield* f.publish(stale)
    expect(ignored.notice?.resumed).not.toBe(true)
    expect(SessionSnapshot.tail(f.snapshots)).toHaveLength(1)
    f.state.error = false
    const success = yield* SessionSnapshot.capture(f.snapshots)
    const recovered = yield* SessionSnapshot.publish(
      f.snapshots.scopeKey,
      success,
      { status: "uncovered" },
      first.notice,
      (fields) => Effect.succeed(fields),
    )
    expect(recovered.value.snapshotCoverage).toEqual({ status: "uncovered" })
    expect(recovered.notice).toMatchObject({ resumed: true, notice: "first", acknowledge: true })
    expect(SessionSnapshot.tail(f.snapshots)).toEqual([])
  }),
)

it.effect("healthy capture does not repair a files comparison failure until a complete covered comparison", () =>
  Effect.gen(function* () {
    const f = fixture()
    f.state.error = false
    const first = yield* SessionSnapshot.publish(
      f.snapshots.scopeKey,
      {
        error: new Snapshot.Error({ operation: "files", message: "changed-path comparison failed" }),
      },
      { status: "uncovered" },
      undefined,
      (fields) => Effect.succeed(fields),
    )
    expect(first.notice).toMatchObject({ fingerprint: "files:files", notice: "first" })
    const tail = SessionSnapshot.tail(f.snapshots)
    expect(tail).toHaveLength(1)
    // Started has no coverage certificate; an uncovered end also cannot certify comparison repair.
    for (const coverage of [undefined, { status: "uncovered" }] as const) {
      const captured = yield* SessionSnapshot.capture(f.snapshots)
      const partial = yield* SessionSnapshot.publish(f.snapshots.scopeKey, captured, coverage, undefined, (fields) =>
        Effect.succeed(fields),
      )
      expect(partial.value.snapshotCoverage).toEqual(coverage)
      expect(partial.notice?.resumed).not.toBe(true)
      expect(SessionSnapshot.tail(f.snapshots)).toEqual(tail)
    }
    const compared = yield* SessionSnapshot.capture(f.snapshots)
    const recovered = yield* SessionSnapshot.publish(
      f.snapshots.scopeKey,
      compared,
      { status: "covered" },
      undefined,
      (fields) => Effect.succeed(fields),
    )
    expect(recovered.notice).toMatchObject({
      episode: first.notice?.episode,
      fingerprint: "files:files",
      resumed: true,
    })
    expect(SessionSnapshot.tail(f.snapshots)).toEqual([])
    // Current-condition repair never retroactively certifies the earlier incomplete interval.
    expect(first.value.snapshotCoverage).toEqual({ status: "uncovered" })
  }),
)

it.effect("intentional unavailability suppresses stale tail/ack without closing the failure as recovered", () =>
  Effect.gen(function* () {
    const f = fixture()
    const first = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
    f.state.enabled = false
    const off = yield* f.publish(yield* SessionSnapshot.capture(f.snapshots), first.notice)
    expect(off.notice).toMatchObject({ acknowledge: false })
    expect(off.notice?.resumed).not.toBe(true)
    expect(SessionSnapshot.tail(f.snapshots)).toEqual([])
    f.state.enabled = true
    expect(SessionSnapshot.tail(f.snapshots)).toHaveLength(1)
    f.state.error = false
    yield* f.publish(yield* SessionSnapshot.capture(f.snapshots))
    expect(SessionSnapshot.tail(f.snapshots)).toEqual([])
  }),
)
