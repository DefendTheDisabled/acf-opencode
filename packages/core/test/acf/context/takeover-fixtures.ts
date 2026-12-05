import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { HOOK_BUDGETS } from "../../../../plugin/src/promise/acf-context.js"
import type { CommitInput, RegisterInput, Registration, View } from "../../../../plugin/src/promise/acf-context.js"
import { createFake, type FakeOptions } from "./fake.js"
import { scripted } from "./fake-owner.js"
import { decodeRow, equal, facts, fixtureRows, match, SESSION, template } from "./suite.js"

type Host = ReturnType<typeof createFake>
const y = "fixture-y"
const z = "fixture-z"
const raw = { presented: false, bodies: true } as const
const retirement = (view: View, id: string) => view.records.find((record) => record.id === id)?.retired

/** Fixture driver calls, not a simulation of the native resolver, transaction or transfer codec. */
export async function runTakeoverFixtures() {
  const passed: string[] = []
  const pool = fixtureRows()
  const row = (id: string) => pool.find((row) => row.message.id === id)!
  const user = row("msg_user")
  const text = row("msg_text")
  const tail = row("msg_tail")
  const usage = row("msg_usage")
  const open = (options: Partial<FakeOptions> = {}) =>
    createFake([user, text, tail, usage], { sessionID: SESSION, now: () => 0, ...options })
  const view = (host: Host, sessionID = SESSION) => host.domain.view(sessionID, raw)
  const register = (host: Host, owner: string, input: Partial<Pick<RegisterInput, "owns" | "labels" | "hooks">> = {}) =>
    host.asOwner(owner).register({ ...scripted({ owner }).registration, labels: template, ...input })
  const enter = async (host: Host, owner: string) => {
    const registered = await register(host, owner)
    equal(await host.drive.enroll(facts()), true, `takeover setup: ${owner} enrolls`)
    return registered
  }
  const hand = async (host: Host, registered: Registration) => {
    const handover = await host.drive.handover()
    equal(handover !== undefined, true, "takeover setup: handover committed")
    await registered.dispose()
    return handover!
  }
  const replace = async (host: Host, registered: Registration, owner: string) => {
    await hand(host, registered)
    return enter(host, owner)
  }
  const commit = async (host: Host, owner: string, input: Omit<CommitInput, "base" | "author">) => {
    const result = await host.asOwner(owner).commit(SESSION, {
      ...input,
      base: (await view(host)).revision,
      author: { kind: "operator" },
    })
    match(result, { ok: true }, "takeover fixture: operator commit")
    return result as Extract<typeof result, { ok: true }>
  }
  const carrier = (id: string, anchor = text.message.id) => ({ kind: "carrier" as const, id, anchor, text: id })
  const omit = (id: string, at = text.seq) => ({ kind: "omit" as const, id, intervals: [{ lo: at, hi: at }] })

  // Create real reversible stamps before the takeover; keep their authors and targets on the old side of both cuts.
  const effects = { invalidations: 0 }
  const host = open({
    invalidate: async () => {
      effects.invalidations++
    },
  })
  const oldHooks = scripted({ owner: y, lifecycle: [{ kind: "throw" }] })
  const old = await register(host, y, { hooks: oldHooks.registration.hooks })
  equal(await host.drive.enroll(facts()), true, "takeover initial enrollment")
  equal(Object.hasOwn(await view(host), "tenureStart"), false, "first enrollment establishes no tenure boundary")
  const imported = await host.asOwner(y).commit(SESSION, {
    base: (await view(host)).revision,
    author: { kind: "import", anchor: text.message.id },
    records: [
      omit("old-omit", user.seq),
      carrier("old-closed", user.message.id),
      carrier("old-live"),
      carrier("old-fixed"),
    ],
    groups: [{ author: { messageID: text.message.id }, records: ["old-omit", "old-closed", "old-live", "old-fixed"] }],
    labelMap: [{ messageID: user.message.id, ordinal: 31 }],
    state: { version: 2, blob: "Y's private state" },
  })
  match(imported, { ok: true }, "takeover setup: old records, numbering and private state")
  await host.drive.retire(["old-fixed"])
  match(
    oldHooks.calls,
    [{ hook: "lifecycle", input: { type: "retired", ids: ["old-fixed"] } }],
    "Y's pending reconcile",
  )
  const retired = await commit(host, y, { records: [], retire: ["old-omit"] })
  equal(retired.closure, ["old-closed"], "takeover setup: reversible closure exists")
  const managed = host.drive.snapshot()
  const handover = await hand(host, old)
  const handed = host.drive.snapshot()
  const invalidated = effects.invalidations
  equal(Object.hasOwn(await view(host), "tenureStart"), false, "handover is not a takeover")
  const before = await view(host)
  equal(retirement(before, "old-omit"), { reason: "owner", rev: retired.revision }, "Y has a reversible owner stamp")
  equal(
    retirement(before, "old-closed"),
    { reason: "closure", rev: retired.revision },
    "Y has a reversible closure stamp",
  )
  equal(retirement(before, "old-live"), undefined, "Y has a live edit to seal")
  const readings = await host.domain.readings(SESSION, {})
  equal(
    readings.some((reading) => reading.seq === usage.seq && reading.tokens.input > 0),
    true,
    "Y has old usage",
  )

  const receiver = scripted({ owner: z })
  const labels = { ...template, prefix: "new" }
  const asked = { count: 0 }
  await register(host, z, { labels, hooks: receiver.registration.hooks, owns: () => ++asked.count > 0 })
  equal(await host.drive.enroll(facts()), true, "takeover succeeds on a fresh true for Y's completed handover")
  const taken = await view(host)
  const sequence = taken.revision
  match(
    taken,
    { owner: z, enrolledSeq: sequence, tenureStart: sequence, template: labels, state: "absent" },
    "takeover readback",
  )
  equal(sequence > handover.boundary.seq, true, "takeover enrollment follows the actual handover mark")
  equal(sequence, handed.clock + 1, "takeover advances the fake sequence once")
  equal(effects.invalidations, invalidated, "takeover adds no invalidation to the handover's")
  equal(host.drive.snapshot().handoverID, undefined, "takeover clears only the active handover pointer")
  for (const id of ["old-omit", "old-closed", "old-live"])
    equal(
      retirement(taken, id),
      { reason: "released", rev: sequence },
      `takeover seals live and reversible history: ${id}`,
    )
  equal(retirement(taken, "old-fixed"), retirement(before, "old-fixed"), "takeover preserves a content-changed stamp")
  equal(
    taken.records.map((record) => record.record),
    before.records.map((record) => record.record),
    "old bodies remain readable",
  )
  equal(taken.commits, before.commits, "takeover retains old commits")
  equal(taken.rows, before.rows, "takeover retains rows and frozen ordinal identities")
  equal(host.drive.snapshot().rows, handed.rows, "takeover retains handover bodies")
  equal(await host.domain.readings(SESSION, {}), readings, "takeover does not remove historical readings")
  equal(
    await host.domain.readings(SESSION, { since: sequence }),
    [],
    "historical readings are not current enrollment usage",
  )
  const shown = await host.domain.view(SESSION, { presented: true, boundary: "local" })
  match(shown, { tenureStart: sequence }, "presented view also reports tenure")
  equal(shown.rows[0]?.id, handover.boundary.id, "the receiving owner's presented population starts at the boundary")
  await host.drive.preRender(facts())
  equal(asked.count, 1, "takeover retains the accepted current answer for ordinary owned loads")
  equal(
    receiver.calls.map((call) => call.hook),
    ["preRender"],
    "Z does not inherit Y's pending reconcile",
  )
  const refused = await host.asOwner(y).commit(SESSION, { base: sequence, author: { kind: "operator" }, records: [] })
  equal(refused, { ok: false, rejected: [{ code: "not-owner" }] }, "previous owner cannot write after takeover")
  const reused = await host.asOwner(z).commit(SESSION, {
    base: sequence,
    author: { kind: "operator" },
    records: [carrier("old-live")],
  })
  equal(
    reused,
    { ok: false, rejected: [{ code: "duplicate-id", record: "old-live" }] },
    "history still reserves record IDs",
  )
  const sealed = host.drive.snapshot()
  for (const attempt of [
    { name: "retirement", records: [], retire: ["old-live"] },
    { name: "supersession", records: [carrier("z-new")], supersede: [{ by: "z-new", ids: ["old-live"] }] },
  ] as const) {
    const input = await host.asOwner(z).commit(SESSION, {
      base: sequence,
      author: { kind: "operator" },
      records: attempt.records,
      ...("retire" in attempt ? { retire: attempt.retire } : { supersede: attempt.supersede }),
    })
    equal(
      input,
      { ok: false, rejected: [{ code: "not-owner", record: "old-live" }] },
      `foreign history refuses ${attempt.name}`,
    )
    equal(host.drive.snapshot(), sealed, `foreign ${attempt.name} is atomic`)
  }
  passed.push(
    "takeover starts at Y's boundary, seals all reversible history, clears opaque state and selects Z's template",
  )

  const childID = "ses_takeover_child" as typeof SESSION
  const cut = { sessionID: childID, through: text.seq, eventID: "evt_takeover_before" }
  const confusable = open({ snapshot: handed }).drive.fork(cut)
  equal(confusable.snapshot.owner, y, "before takeover the same cut keeps Y")
  equal(confusable.snapshot.handoverID, undefined, "the old cut excludes the active handover")
  for (const id of ["old-omit", "old-closed"])
    equal(
      confusable.snapshot.entries.find((entry) => entry.record.id === id)?.retired,
      undefined,
      "old cut can undo reversible stamps before takeover",
    )
  await commit(host, z, {
    records: [
      {
        kind: "replace",
        id: "z-edit",
        field: "text",
        recoverable: true,
        target: { messageID: text.message.id, ordinal: 0 },
        value: "Z's current edit",
      },
    ],
  })
  const copy = host.drive.fork(cut)
  const child = open({ sessionID: childID, snapshot: copy.snapshot })
  const inherited = await view(child, childID)
  match(
    inherited,
    { owner: z, tenureStart: sequence, enrolledSeq: sequence, fork: { through: text.seq } },
    "old-cut fork retains the tenure",
  )
  equal(
    inherited.commits.some((entry) => entry.revision === retired.revision),
    false,
    "fork did not copy the retiring author",
  )
  equal(
    inherited.rows.some((row) => row.seq === handover.boundary.seq),
    false,
    "fork did not copy the handover",
  )
  equal(
    inherited.records.find((record) => record.id === "z-edit")!.createdSeq > sequence,
    true,
    "post-tenure edit targets an old copied row",
  )
  await child.drive.retire(["z-edit"])
  match(
    retirement(await view(child, childID), "z-edit"),
    { reason: "content-changed" },
    "content walk uses created seq, not target seq or fork cut",
  )
  await host.drive.revert(tail.seq)
  const rewound = await view(host)
  match(rewound, { owner: z, tenureStart: sequence, enrolledSeq: sequence }, "rewind retains Z's tenure")
  equal(
    rewound.commits.some((entry) => entry.revision === retired.revision),
    false,
    "rewind lost the retiring author",
  )
  equal(retirement(rewound, "z-edit"), undefined, "rewind keeps Z's target-lived edit of the surviving prefix")
  const prefix = await host.domain.view(SESSION, { presented: true, boundary: "local" })
  equal(
    prefix.rows.map((row) => row.id),
    [user.message.id, text.message.id],
    "without the boundary, old carriers and omits still do not affect the surviving prefix",
  )
  for (const [name, snapshot] of [
    ["fork", inherited],
    ["rewind", rewound],
  ] as const)
    for (const id of ["old-omit", "old-closed"])
      equal(retirement(snapshot, id), { reason: "released", rev: sequence }, `${name} cannot revive ${id}`)
  passed.push(
    "rewind and an old-cut fork remove the retiring author without reviving Y or losing the takeover boundary",
  )

  {
    const marked = handed.rows.find((row) => row.message.id === handed.handoverID)!
    const source = row("msg_native").message
    if (source.type !== "compaction" || source.status !== "completed" || source.native?.messages === undefined)
      throw new Error("takeover fixture requires the existing native checkpoint")
    const native = source.native
    const encoded = Schema.encodeSync(SessionMessage.Info)(marked.message)
    const variants = [
      { name: "copy", message: { ...encoded, metadata: { acf: { handover: { owner: y }, copyOf: text.message.id } } } },
      { name: "native checkpoint", message: { ...encoded, native } },
      { name: "different owner", message: { ...encoded, metadata: { acf: { handover: { owner: z } } } } },
    ]
    const wrong = variants.map((variant) => ({
      name: variant.name,
      snapshot: {
        ...handed,
        rows: handed.rows.map((row) => (row === marked ? { ...row, message: decodeRow(variant.message) } : row)),
      },
      mode: "native",
    }))
    for (const item of [{ name: "no handover", snapshot: managed, mode: "managed" }, ...wrong]) {
      const invalid = open({ snapshot: item.snapshot })
      const calls = { count: 0 }
      await register(invalid, z, { owns: () => ++calls.count > 0 })
      equal(await invalid.drive.enroll(facts()), false, `takeover rejects ${item.name}`)
      equal(calls.count, 0, `takeover does not ask against ${item.name}`)
      equal(invalid.drive.snapshot(), item.snapshot, `takeover refusal leaves durable state unchanged: ${item.name}`)
      match(invalid.drive.status(), { owner: y, mode: item.mode }, `takeover preserves mode: ${item.name}`)
    }
    const older = open({ snapshot: handed, cacheAnchor: false })
    await register(older, z)
    equal(older.domain.api.features, [], "historical fake mode still advertises neither feature")
    equal(await older.drive.enroll(facts()), false, "historical fake mode cannot take over a valid handover")
    equal(older.drive.snapshot(), handed, "old host with no optional feature keeps Y's handover")
    passed.push(
      "takeover requires a real pointed-to Y summary: no pointer, copy, native checkpoint and foreign mark controls",
    )
  }

  {
    const future = open({ snapshot: handed })
    const forked = future.drive.fork({ ...cut, through: handover.boundary.seq + 1, eventID: "evt_takeover_inside" })
    const ready = open({ sessionID: childID, snapshot: forked.snapshot })
    const called = { count: 0 }
    await register(ready, z, { labels: null, owns: () => ++called.count > 0 })
    equal(forked.snapshot.rows.length, handed.rows.length, "pre-takeover cut inside the unit copies it whole")
    equal(
      forked.snapshot.handoverID !== undefined && forked.snapshot.handoverID !== handed.handoverID,
      true,
      "fork remaps authority into the child",
    )
    equal(await ready.drive.enroll(facts(0, childID), { resuming: true }), false, "native retry defers takeover")
    equal(called.count, 0, "native retry never asks the foreign owner")
    equal(ready.drive.snapshot(), forked.snapshot, "deferred retry makes no durable change")
    equal(await ready.drive.enroll(facts(0, childID)), true, "fresh load takes over the child")
    const accepted = await view(ready, childID)
    match(
      accepted,
      { owner: z, template: null, tenureStart: accepted.enrolledSeq },
      "takeover honors an explicit null template",
    )
    equal(accepted.enrolledSeq! > forked.snapshot.rows.at(-1)!.seq, true, "child reserves copied sequence numbers")
    equal(future.drive.snapshot(), handed, "child takeover leaves parent native under Y")
    passed.push(
      "fork carries a remapped handover before takeover; only the fresh step takes it and may select a null template",
    )
  }

  for (const mode of ["first", "same", "foreign"] as const) {
    const clock = { value: 0, calls: 0 }
    const timed = open({ snapshot: mode === "first" ? undefined : handed, now: () => clock.value })
    await register(timed, mode === "foreign" ? z : y, {
      owns: () => {
        if (++clock.calls === 1) clock.value += HOOK_BUDGETS.owns + 1
        return true
      },
    })
    const original = timed.drive.snapshot()
    equal(await timed.drive.enroll(facts()), mode !== "foreign", `takeover Q-AR match: late true on ${mode} path`)
    equal(timed.drive.warnings(), [{ hook: "owns", budget: HOOK_BUDGETS.owns }], `takeover Q-AR ${mode} warning`)
    if (mode === "foreign") {
      equal(timed.drive.snapshot(), original, "late foreign true does not write")
      match(timed.drive.status(), { owner: y, mode: "native" }, "late foreign true leaves native mode")
    }
    if (mode === "same")
      match(
        await view(timed),
        { owner: y, state: before.state, template: before.template, tenureStart: "absent" },
        "late same-owner return preserves state and tenure",
      )
    equal(await timed.drive.enroll(facts()), mode === "foreign", `takeover Q-AR ${mode} next load`)
    equal(clock.calls, mode === "foreign" ? 2 : 1, `takeover Q-AR ${mode} settlement is cached only when used`)
  }
  passed.push("Q-AR three-path match: the same definite late true enrolls or returns Y, never takes over for Z")

  for (const outcome of ["decline", "throw", "timeout"] as const) {
    const undecided = open({ snapshot: handed, budgets: { owns: 5 } })
    const controls = { calls: 0, resolve: (_value: boolean) => {} }
    const pending = new Promise<boolean>((resolve) => (controls.resolve = resolve))
    await register(undecided, z, {
      owns: () => {
        if (++controls.calls > 1) return true
        if (outcome === "throw") throw new Error("fixture owns")
        return outcome === "timeout" ? pending : false
      },
    })
    equal(await undecided.drive.enroll(facts()), false, `takeover Z was asked and gave ${outcome}`)
    equal(controls.calls, 1, `takeover ${outcome} did invoke Z`)
    if (outcome === "timeout") {
      equal(
        undecided.drive.warnings(),
        [{ hook: "owns", budget: 5 }],
        "takeover timed out waiting for a real pending answer",
      )
      controls.resolve(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    equal(undecided.drive.snapshot(), handed, `takeover ${outcome} leaves every durable field untouched`)
    match(undecided.drive.status(), { owner: y, mode: "native" }, `takeover ${outcome} leaves Y native`)
    if (outcome === "decline") {
      equal(await undecided.drive.enroll(facts()), false, "takeover reuses a definite decline for the same inputs")
      equal(controls.calls, 1, "cached decline does not ask again")
    }
    const input =
      outcome === "decline" ? { ...facts(), agent: "other-agent" as ReturnType<typeof facts>["agent"] } : facts()
    equal(await undecided.drive.enroll(input), true, `takeover after ${outcome} can use a fresh eligible true`)
    equal(controls.calls, 2, "one new eligible call")
  }
  passed.push("foreign decline caches per inputs; throw and pending timeout stay native, write nothing and re-ask")

  for (const change of ["registration", "revision"] as const) {
    const stale = open({ snapshot: handed })
    const gate = { resolve: (_value: boolean) => {}, asked: () => {}, original: 0, replacement: 0 }
    const answer = new Promise<boolean>((resolve) => (gate.resolve = resolve))
    const asked = new Promise<void>((resolve) => (gate.asked = resolve))
    await register(stale, z, {
      owns: () => {
        gate.original++
        gate.asked()
        return answer
      },
    })
    const loading = stale.drive.enroll(facts())
    await asked
    if (change === "registration") await register(stale, z, { owns: () => ++gate.replacement > 0 })
    if (change === "revision") {
      const seq = handed.clock + 1
      stale.drive.append({
        seq,
        message: decodeRow({ id: "msg_native_suffix", type: "user", text: "reverted suffix", time: { created: seq } }),
      })
      await stale.drive.revert(seq)
      equal(stale.drive.snapshot().handoverID, handed.handoverID, "stale revision control keeps the exact handover")
      equal(stale.drive.snapshot().revision > handed.revision, true, "stale revision control changed the CAS base")
    }
    const actual = stale.drive.snapshot()
    gate.resolve(true)
    equal(await loading, false, `takeover aborts a true from before ${change} changed`)
    equal(stale.drive.snapshot(), actual, `stale ${change} answer did not alter the actual snapshot`)
    equal(await stale.drive.enroll(facts()), true, `fresh resolution takes over after stale ${change} answer`)
    equal(
      [gate.original, gate.replacement],
      change === "registration" ? [1, 1] : [2, 0],
      `fresh resolution actually asks owns after stale ${change} consent`,
    )
  }
  passed.push("registration replacement and revision change independently defeat in-flight takeover consent")

  for (const history of ["released", "content-changed", "same tenure"] as const) {
    const same = history === "same tenure"
    const cascade = open()
    const first = await enter(cascade, y)
    const owning = same ? await replace(cascade, first, z) : first
    await commit(cascade, same ? z : y, {
      records: [carrier("bridge"), { ...omit("bridge-unit", user.seq), unit: "bridge" }],
    })
    if (history !== "released") await cascade.drive.retire(["bridge"])
    await replace(cascade, owning, z)
    const permanent = retirement(await view(cascade), "bridge")
    match(permanent, { reason: same ? "content-changed" : history }, "content cascade bridge has the intended stamp")
    await commit(cascade, z, { records: [omit("root"), carrier("leaf", user.message.id)] })
    const current = await view(cascade)
    match(
      current.records.find((record) => record.id === "leaf"),
      { targets: [user.message.id], retired: "absent" },
      "content cascade has a live untouched leaf",
    )
    await cascade.drive.retire(["root"])
    const final = await view(cascade)
    match(retirement(final, "root"), { reason: "content-changed" }, "content cascade actually retires the root")
    equal(
      retirement(final, "leaf")?.reason,
      same ? "content-changed" : undefined,
      `content cascade ${history}: leaf only reachable through the bridge's unit`,
    )
    equal(retirement(final, "bridge"), permanent, "content cascade does not replace a permanent stamp")
    passed.push(`content-change retirement through a ${history} bridge with an untouched downstream target`)
  }

  for (const history of ["released", "content-changed", "same tenure"] as const) {
    const same = history === "same tenure"
    const explicit = open()
    const first = await enter(explicit, same ? z : y)
    const old = same ? await replace(explicit, first, y) : first
    await commit(explicit, y, { records: [carrier("bridge")] })
    if (history !== "released") await explicit.drive.retire(["bridge"])
    if (!same) {
      const middle = await replace(explicit, old, z)
      const first = await view(explicit)
      const released = retirement(first, "bridge")
      await replace(explicit, middle, y)
      const returned = await view(explicit)
      match(
        returned,
        { owner: y, tenureStart: returned.enrolledSeq },
        "Y→Z→Y is another takeover, not same-owner return",
      )
      equal(returned.tenureStart! > first.tenureStart!, true, "Y→Z→Y advances the latest tenure")
      equal(retirement(returned, "bridge"), released, "Y→Z→Y does not rewrite an existing permanent stamp")
    }
    if (same) {
      const tenure = (await view(explicit)).tenureStart
      await commit(explicit, y, { records: [], state: { version: 3, blob: "keep on return" } })
      const before = await view(explicit)
      await hand(explicit, old)
      await register(explicit, y, { labels: null })
      equal(await explicit.drive.enroll(facts()), true, "same owner returns after a takeover")
      const returned = await view(explicit)
      equal(returned.enrolledSeq! > before.enrolledSeq!, true, "same-owner return moves enrollment")
      match(
        returned,
        { tenureStart: tenure, state: before.state, template: before.template, records: before.records },
        "same-owner return keeps tenure, state, template and records",
      )
    }
    await commit(explicit, y, {
      records: [omit("root"), carrier("leaf", user.message.id)],
      supersede: [{ by: "leaf", ids: ["bridge"] }],
    })
    match(
      (await view(explicit)).records.find((record) => record.id === "leaf"),
      { targets: [user.message.id], retired: "absent" },
      "owner closure has a live untouched leaf",
    )
    const retired = await commit(explicit, y, {
      retire: ["root"],
      records: [carrier("newborn", usage.message.id)],
      supersede: [{ by: "newborn", ids: ["bridge"] }],
    })
    equal(
      retired.closure,
      same ? ["leaf", "newborn"] : [],
      `owner closure ${history}: leaf and new record only reachable through bridge`,
    )
    const final = await view(explicit)
    match(retirement(final, "root"), { reason: "owner" }, "owner closure actually retires its root")
    for (const id of ["leaf", "newborn"])
      equal(retirement(final, id)?.reason, same ? "closure" : undefined, `owner closure ${history}: ${id} retirement`)
    if (!same) {
      const direct = await commit(explicit, y, { retire: ["bridge"], records: [] })
      equal(direct.closure, [], `earlier ${history} record cannot be an explicit owner root`)
      await explicit.drive.retire(["bridge"])
      for (const id of ["leaf", "newborn"])
        equal(
          retirement(await view(explicit), id),
          undefined,
          `earlier ${history} record cannot be a content-change root: ${id}`,
        )
    }
    passed.push(`owner retirement and supersession through a ${history} bridge, including the Y→Z→Y fence`)
  }
  {
    // Old snapshots may contain a permanent release without a tenure. Seed the stamp, not a legacy release mutator.
    const built = open()
    await enter(built, y)
    await commit(built, y, { records: [carrier("bridge"), { ...omit("bridge-unit", user.seq), unit: "bridge" }] })
    await built.drive.retire(["bridge"])
    const original = built.drive.snapshot()
    const legacy = {
      ...original,
      entries: original.entries.map((entry) =>
        entry.retired ? { ...entry, retired: { ...entry.retired, reason: "released" as const } } : entry,
      ),
    }
    for (const mode of ["owner", "content"] as const) {
      const walk = open({ snapshot: legacy })
      await register(walk, y)
      equal(Object.hasOwn(await view(walk), "tenureStart"), false, "legacy released is not a takeover")
      await commit(walk, y, {
        records: [omit("root"), carrier("leaf", user.message.id)],
        ...(mode === "owner" ? { supersede: [{ by: "leaf", ids: ["bridge"] }] } : {}),
      })
      if (mode === "owner") await commit(walk, y, { records: [], retire: ["root"] })
      if (mode === "content") await walk.drive.retire(["root"])
      const closed = await view(walk)
      match(
        retirement(closed, "leaf"),
        { reason: mode === "owner" ? "closure" : "content-changed" },
        `legacy released still transits in the ${mode} walk`,
      )
      equal(
        retirement(closed, "bridge"),
        { reason: "released", rev: original.revision },
        "legacy permanent stamp stays unchanged",
      )
    }
    passed.push("legacy released history without a takeover is still a link in both retirement walks")
  }
  return passed
}
