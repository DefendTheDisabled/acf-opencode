import type { CommitInput, PreparedInput, ProjectInput } from "../../../../plugin/src/promise/acf-context.js"
import type { SessionMessage } from "@opencode/schema/session-message"
import { SessionMessage as MessageSchema } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { complement, merge, omitted } from "../../../src/acf/context/intervals.js"
import { fromCounts, NUMBERED_TYPES, ordinals, plan, render } from "../../../src/acf/context/labels.js"
import { present, stripPattern } from "../../../src/acf/context/present.js"
import { goals, keepOnly, validate } from "../../../src/acf/context/validate.js"
import { createFake } from "./fake.js"
import { scripted } from "./fake-owner.js"
import { window as native } from "./population.js"
import { decodeRow, equal, facts, fixtureRows, SESSION, template, tokens } from "./suite.js"

const id = (value: string) => value as SessionMessage.ID
export async function runControls() {
  const passed: string[] = []
  const rows = fixtureRows().filter((row) => row.seq <= 25)
  const malformed = {
    id: "msg_bad",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "c",
        name: "read",
        state: { status: "completed", input: {}, output: "invented" },
        time: { created: 0 },
      },
    ],
    agent: "build",
    model: { id: "model", providerID: "test" },
    time: { created: 0 },
  }
  const fail = (fn: () => unknown) => {
    const result = { failed: false }
    try {
      fn()
    } catch {
      result.failed = true
    }
    return result.failed
  }
  equal(
    fail(() => decodeRow(malformed)),
    true,
    "malformed stored row must fail",
  )
  const encoded = Schema.encodeSync(MessageSchema.Info)(rows[1].message)
  equal(decodeRow(encoded), rows[1].message, "positive case through the same fidelity path")
  equal(
    fail(() => decodeRow({ ...encoded, invented: true })),
    true,
    "excess fields must not vanish silently",
  )
  passed.push("real-schema rejects missing tool content and invented excess fields")
  const window = [{ role: "assistant", content: [{ type: "text", text: "checkpoint" }] }]
  equal(native(window), true, "fixture structural native predicate accepts the producer array")
  equal(native(JSON.stringify(window)), false, "confusable stringified window is not the stored native shape")
  equal(native([{ role: "invented", content: [] }]), false, "malformed array is not a fixture window")
  passed.push(
    "small fixture-native predicate accepts producer arrays and rejects stringified or malformed arrays; real codec checked by the outer instrument",
  )

  equal(
    merge([
      { lo: 3, hi: 5 },
      { lo: 1, hi: 2 },
      { lo: 4, hi: 8 },
    ]),
    [{ lo: 1, hi: 8 }],
    "merge",
  )
  equal(
    complement(
      [
        { lo: 2, hi: 3 },
        { lo: 7, hi: 9 },
      ],
      0,
      7,
    ),
    [
      { lo: 0, hi: 1 },
      { lo: 4, hi: 6 },
    ],
    "complement",
  )
  equal(
    omitted([
      { intervals: [{ lo: 1, hi: 5 }], keep: [3] },
      { intervals: [{ lo: 3, hi: 3 }], keep: [] },
    ]),
    [{ lo: 1, hi: 5 }],
    "a keep does not override another omit",
  )
  passed.push("interval merge/complement and per-omit keep lists")

  equal(
    NUMBERED_TYPES,
    ["user", "synthetic", "skill", "shell", "location-switched", "assistant", "compaction"],
    "versioned numbered set",
  )
  const labels = plan(rows, ordinals(rows), template)
  equal(
    labels.map((label) => [label.messageID, label.kind, label.kind === "tool" ? label.callID : undefined]),
    [
      ["msg_user", "trailing", undefined],
      ["msg_text", "trailing", undefined],
      ["msg_tools", "tool", "c2"],
      ["msg_notice", "trailing", undefined],
      ["msg_skill", "trailing", undefined],
      ["msg_location", "trailing", undefined],
      ["msg_compaction", "trailing", undefined],
      ["msg_reasoning", "trailing", undefined],
      ["msg_hosted", "trailing", undefined],
      ["msg_mixed", "tool", "local"],
      ["msg_goal_first", "trailing", undefined],
      ["msg_goal_old", "trailing", undefined],
      ["msg_goal_new", "trailing", undefined],
      ["msg_tail", "trailing", undefined],
    ],
    "all label placement classes",
  )
  equal(
    labels.find((label) => label.messageID === "msg_reasoning")?.text,
    "\n" + template.open + "msg0010" + template.close,
    "invisible numbered rows still count",
  )
  equal(plan(rows, ordinals(rows), null), [], "null template")
  equal(render(10000, template), "\n" + template.open + "msg10000" + template.close, "ordinal widens")
  equal([...fromCounts([rows[1], rows[2]], 40, [0, 10]).values()], [40, 51], "prefix and omitted-gap counts")
  passed.push("numbered set; all four placement rules; hosted fallbacks; null template; widening and batched counts")

  const literal = { ...template, separator: ".", open: "[", close: "]", prefix: "m+", blockPrefix: "b?" }
  equal(".[m+10000] [b?1] [mx1]".replace(stripPattern(literal), ""), ".  [mx1]", "escaped template literals")
  const text = rows.find((row) => row.message.id === "msg_text")!
  equal(
    present([text], [], { template, reasoningAsText: new Set([text.message.id]) })[0].message,
    text.message,
    "reasoning-as-text exception",
  )
  passed.push("escaped strip literals and reasoning-as-text exception")

  const protecteds = keepOnly(rows)
  equal(
    ["msg_system", "msg_location", "msg_compaction", "msg_agent", "msg_model", "msg_goal_first", "msg_goal_new"].every(
      (value) => protecteds.has(id(value)),
    ),
    true,
    "keep-only classes",
  )
  equal(protecteds.has(id("msg_goal_old")), false, "old continuation manageable")
  const invalid = validate(
    {
      base: 0,
      author: { kind: "operator" },
      records: [
        { kind: "carrier", id: "a", anchor: id("msg_missing"), text: "" },
        { kind: "replace", id: "b", target: { messageID: id("msg_system") }, field: "text", value: "x" },
      ],
    },
    {
      rows,
      owner: "icm",
      entries: [],
      newest: 25,
      bound: rows.find((row) => row.message.id === "msg_tail"),
      goals: goals(rows),
      commits: 0,
    },
  )
  equal(
    [...new Set(invalid.rejected.map((entry) => entry.code))].sort(),
    ["anchor-absent", "empty-carrier", "keep-only-target"],
    "all rejections collected",
  )
  passed.push("all keep-only row classes and rejection aggregation")

  const anchored = validate(
    {
      base: 0,
      author: { kind: "operator" },
      records: [{ kind: "carrier", id: "hidden-anchor", anchor: id("msg_user"), text: "product" }],
    },
    {
      rows,
      owner: "icm",
      entries: [],
      newest: 25,
      bound: rows.find((row) => row.message.id === "msg_tail"),
      goals: goals(rows),
      commits: 0,
    },
  )
  equal(anchored.rejected, [], "raw anchor validates")
  equal(
    present([], anchored.records, { population: { lo: 1, hi: 5 } }).map((row) => row.message.id),
    ["ctx_hidden-anchor"],
    "carrier survives even with NO shown source bodies",
  )
  equal(
    present([], anchored.records, { population: { lo: 1, hi: 5 } })[0]!.message.time.created,
    rows.find((row) => row.message.id === "msg_user")!.message.time.created,
    "carrier keeps the committed anchor creation time without its body",
  )
  passed.push("carrier applies without a loaded anchor body or any shown source body")

  const tail = rows.find((row) => row.message.id === "msg_tail")!
  const subset = rows.filter((row) => row.message.id === "msg_goal_old")
  const scoped = validate(
    {
      base: 0,
      author: { kind: "operator" },
      records: [{ kind: "omit", id: "old-goal", intervals: [{ lo: 22, hi: 22 }] }],
    },
    { rows: subset, entries: [], owner: "icm", newest: 25, bound: tail, goals: goals(rows), commits: 0 },
  )
  equal(scoped.rejected, [], "Core-bound author can be supplied outside decoded targets")
  equal(scoped.normalized, [], "global goal metadata prevents protecting a stale target-subset goal")
  const bounded = validate(
    {
      base: 0,
      author: { kind: "import", anchor: tail.message.id },
      records: [
        { kind: "carrier", id: "c", anchor: id("msg_user"), text: "summary" },
        { kind: "omit", id: "o", intervals: [{ lo: 1, hi: 50 }] },
      ],
      groups: [{ author: { legacy: "own-row" }, records: ["c", "o"] }],
    },
    {
      rows: rows.filter((row) => ["msg_user", "msg_text", "msg_tail"].includes(row.message.id)),
      entries: [],
      owner: "icm",
      newest: 100,
      bound: tail,
      goals: [],
      commits: 0,
    },
  )
  equal(bounded.rejected, [], "explicit newest seq need not have a decoded unrelated body")
  passed.push(
    "validation uses explicit newest, bound author and session-wide goal metadata with only decoded target bodies",
  )

  const host = createFake(rows, { sessionID: SESSION })
  const owner = scripted()
  const registration = await host.domain.register({ ...owner.registration, labels: template })
  await host.drive.enroll(facts())
  const batch = async (extra: Partial<CommitInput> = {}) => ({
    base: (await host.domain.view(SESSION, { presented: false })).revision,
    author: { kind: "operator" } as const,
    records: [],
    state: { version: 1, blob: {} },
    ...extra,
  })
  const first = await host.domain.commit(
    SESSION,
    await batch({
      records: [
        {
          kind: "replace",
          id: "a",
          target: { messageID: id("msg_tools"), callID: "c1" },
          field: "tool.output",
          value: "a",
        },
      ],
    }),
  )
  equal(first.ok, true, "first sibling")
  const second = await host.domain.commit(
    SESSION,
    await batch({
      records: [
        {
          kind: "replace",
          id: "b",
          target: { messageID: id("msg_tools"), callID: "c1" },
          field: "tool.output",
          value: "b",
        },
      ],
      supersede: [{ by: "b", ids: ["a"] }],
    }),
  )
  equal(second.ok, true, "superseding sibling accepted")
  equal(
    await host.domain.bodies(SESSION, undefined, { presented: false }),
    rows.map((row) => row.message),
    "raw bodies remain exact after presentation changes",
  )
  await registration.dispose()
  equal(host.drive.status(), "absent", "dispose marks absent")
  equal(
    host.drive.present().rows.find((row) => row.message.id === "msg_tools")?.message.type,
    "assistant",
    "absent owner retains presentation",
  )
  passed.push("sibling supersession and owner absence retaining presentation")

  const raw = createFake(rows, { sessionID: SESSION })
  const incompatible = await raw.domain.register({ ...owner.registration, api: -1 }).then(
    () => false,
    (error: unknown) => (error as { _tag?: string })._tag === "ContextApiIncompatible",
  )
  equal(incompatible, true, "registration API mismatch")
  passed.push("API mismatch is a typed failure")

  const floor = createFake(
    rows.filter((row) => row.seq < 25),
    { sessionID: SESSION },
  )
  const floorOwner = scripted({
    floor: [
      {
        kind: "return",
        value: {
          commit: { base: -1, records: [] },
          fallback: { base: 26, records: [], state: { version: 1, blob: "fallback" } },
        },
      },
    ],
  })
  const behavior = { floor: floorOwner.registration.hooks.floor }
  await floor.domain.register({
    ...floorOwner.registration,
    hooks: { ...floorOwner.registration.hooks, floor: (input) => behavior.floor(input) },
  })
  await floor.drive.enroll(facts())
  const rev = (await floor.domain.view(SESSION, { presented: false })).revision
  // The fixture's newest row seq is 24, so enrollment is 25. Bind the scripted fallback to its real base.
  behavior.floor = async () => ({
    commit: { base: -1, records: [] },
    fallback: { base: rev, records: [], state: { version: 1, blob: "fallback" } },
  })
  const result = await floor.drive.floor({
    mode: "prepare",
    sessionID: SESSION,
    revision: rev,
    projected: 100,
    tailSeq: 24,
  })
  equal(
    result.results.map((item) => item.ok),
    [false, true],
    "floor rejection then fallback",
  )
  equal(result.accepted, 1, "one accepted floor batch")
  const rev2 = (await floor.domain.view(SESSION, { presented: false })).revision
  behavior.floor = async () => ({ commit: { base: rev2, records: [] }, fallback: { base: rev2, records: [] } })
  equal(
    (await floor.drive.floor({ mode: "prepare", sessionID: SESSION, revision: rev2, projected: 100, tailSeq: 24 }))
      .results.length,
    1,
    "fallback never tried after success",
  )
  passed.push("floor fallback on rejection, never on success; at most one accepted batch")

  const slow = createFake(rows, { sessionID: SESSION, budgets: { preRender: 2, lifecycle: 2 } })
  const slowOwner = scripted({ preRender: [{ kind: "throw" }, { kind: "timeout" }], lifecycle: [{ kind: "timeout" }] })
  await slow.domain.register(slowOwner.registration)
  await slow.drive.preRender(facts())
  equal(slow.drive.status(), "failing", "throw degrades status")
  await slow.drive.preRender(facts())
  equal(slow.drive.status(), "failing", "timeout degrades status")
  await slow.drive.lifecycle({ type: "compaction", sessionID: SESSION, boundary: 8 })
  await slow.drive.preRender(facts())
  equal(
    slowOwner.calls.some(
      (entry) => entry.hook === "lifecycle" && (entry.input as { type: string }).type === "reconcile",
    ),
    true,
    "lifecycle reconciles at preRender",
  )
  equal(slow.drive.status(), "active", "success restores active")
  passed.push("throw/timeout recovery and deferred lifecycle reconciliation")

  // An opaque request sentinel tests reference identity only, not request construction or provider serving.
  const request = { system: [], messages: [], tools: [] } as unknown as ProjectInput["request"]
  const project: ProjectInput = {
    ...facts(),
    assistantMessageID: id("msg_next"),
    attempt: 1,
    request,
    sources: new Map(),
  }
  await slow.drive.project(project)
  equal(
    (slowOwner.calls.find((entry) => entry.hook === "project")?.input as ProjectInput).request === request,
    true,
    "project by-reference request",
  )
  const prepared: PreparedInput = {
    sessionID: SESSION,
    assistantMessageID: id("msg_next"),
    attempt: 1,
    revision: 50,
    boundary: "latest",
    population: { boundary: 8, skipped: [] },
    intervals: [{ lo: 1, hi: 24 }],
    request,
  }
  await slow.drive.prepared(prepared)
  await slow.drive.prepared({ ...prepared, attempt: 2, revision: 51 })
  equal(await slow.domain.readings(SESSION, {}), [], "prepared is not accepted usage")
  slow.drive.append({
    seq: 102,
    message: decodeRow({
      id: "msg_next",
      type: "assistant",
      agent: "build",
      model: { id: "model", providerID: "test" },
      content: [{ type: "text", text: "accepted" }],
      time: { created: 102, completed: 103 },
    }),
  })
  slow.drive.reading({ assistantMessageID: id("msg_next"), tokens: tokens(100) })
  const readings = await slow.domain.readings(SESSION, {})
  equal(
    readings.map((reading) => [reading.assistantMessageID, reading.revision, reading.attempt, reading.seq]),
    [["msg_next", 51, 2, 102]],
    "attempt reading overwritten before assistant exists",
  )
  passed.push("project/prepared drivers, request identity and attempt-bound reading overwrite")
  equal(await slow.domain.readings(SESSION, { since: 102 }), [], "since excludes an equal assistant seq")
  equal((await slow.domain.readings(SESSION, { since: 101 })).length, 1, "since includes a greater assistant seq")

  const carrier = { role: "user" as const, content: [{ type: "text" as const, text: "carrier text" }] }
  const sourced: ProjectInput = {
    ...project,
    sources: new Map([[carrier, { row: "ctx_hidden-anchor" as const }]]),
  }
  await slow.drive.project(sourced)
  const projected = slowOwner.calls.findLast((entry) => entry.hook === "project")!.input as ProjectInput
  equal(projected.sources.get(carrier), { row: "ctx_hidden-anchor" }, "carrier source is its own ID, with no item")
  equal(projected.sources === sourced.sources, true, "source map identity survives project driver")
  passed.push("carrier self-source in project; reading seq and since are assistant-row based")

  const delayed = createFake(rows, { sessionID: SESSION, budgets: { preRender: 2 } })
  const gate = { resolve: () => {} }
  const pending = new Promise<void>((resolve) => {
    gate.resolve = resolve
  })
  const late: { result?: Awaited<ReturnType<typeof delayed.domain.commit>> } = {}
  const delayedOwner = scripted()
  const preRender = async () => {
    const base = (await delayed.domain.view(SESSION, { presented: false })).revision
    await pending
    late.result = await delayed.domain.commit(SESSION, {
      base,
      author: { kind: "tool-call", messageID: id("msg_author"), callID: "execute" },
      records: [],
      state: { version: 1, blob: "late" },
    })
  }
  await delayed.domain.register({
    ...delayedOwner.registration,
    hooks: { ...delayedOwner.registration.hooks, preRender },
  })
  await delayed.drive.preRender(facts())
  const before = await delayed.domain.view(SESSION, { presented: false })
  await delayed.domain.commit(SESSION, {
    base: before.revision,
    author: { kind: "operator" },
    records: [],
    state: { version: 1, blob: "newer" },
  })
  gate.resolve()
  await pending
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  equal(late.result, { ok: false, rejected: [{ code: "stale-base" }] }, "late commit uses CAS")
  passed.push("late hook commit refused after base moves")

  const ordered: string[] = []
  const invalidates = createFake(rows, {
    sessionID: SESSION,
    invalidate: async () => {
      ordered.push("invalidate")
    },
  })
  await invalidates.domain.register(owner.registration)
  await invalidates.drive.enroll(facts())
  const stateOnly = await invalidates.domain.view(SESSION, { presented: false })
  await invalidates.domain.commit(SESSION, {
    base: stateOnly.revision,
    author: { kind: "operator" },
    records: [],
    state: { version: 1, blob: {} },
  })
  equal(ordered, [], "state-only commit keeps hold")
  const changing = await invalidates.domain.view(SESSION, { presented: false })
  await invalidates.domain.commit(SESSION, {
    base: changing.revision,
    author: { kind: "operator" },
    records: [],
    labels: null,
  })
  ordered.push("return")
  equal(ordered, ["invalidate", "return"], "invalidation awaited before return")
  passed.push("state-only no invalidation; changed template invalidates before return")
  return passed
}
