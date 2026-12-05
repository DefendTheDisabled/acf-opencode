import type {
  CommitInput,
  ImportCommitInput,
  PreparedInput,
  ProjectInput,
  PreRenderFacts,
} from "../../../../plugin/src/promise/acf-context.js"
import type { SessionMessage } from "@opencode/schema/session-message"
import { SessionMessage as MessageSchema } from "@opencode/schema/session-message"
import { Schema } from "effect"
import * as shared from "../../../../plugin/src/effect/acf-context.js"
import * as promise from "../../../../plugin/src/promise/acf-context.js"
import { complement, contains, merge, omitted } from "../../../src/acf/context/intervals.js"
import { fromCounts, NUMBERED_TYPES, ordinals, plan, render } from "../../../src/acf/context/labels.js"
import { applies, lineage, present, stripPattern } from "../../../src/acf/context/present.js"
import { goals, keepOnly, live, validate } from "../../../src/acf/context/validate.js"
import { createFake as create, type Snapshot } from "./fake.js"
import { fakeAdapter } from "./fake-adapter.js"
import { scripted } from "./fake-owner.js"
import { window as native } from "./population.js"
import { materialize, marking } from "./handover.js"
import { runNoticeContracts } from "./notice-fixtures.js"
import { runTakeoverFixtures } from "./takeover-fixtures.js"
import { decodeRow, equal, facts, fixtureRows, match, runContracts, SESSION, template, tokens } from "./suite.js"

const id = (value: string) => value as SessionMessage.ID
// Non-elapsed controls must not turn scheduler/GC pauses into an owns-overrun test.
const createFake: typeof create = (rows, options) => create(rows, { now: () => 0, ...options })
export async function runControls() {
  const passed: string[] = []
  // Keep the historical no-note control population unchanged; Q-AT has dedicated populations below.
  const rows = fixtureRows().filter((row) => row.seq <= 25 && !row.message.id.startsWith("msg_note_"))
  equal(shared.HOOK_BUDGETS.owns, 50, "the real owns wait budget is 50 ms")
  equal(promise.HOOK_BUDGETS === shared.HOOK_BUDGETS, true, "both SDK forms export the same budget object")
  equal(
    {
      contains: contains === shared.contains,
      lineage: lineage === shared.lineage,
      applies: applies === shared.applies,
      promiseContains: promise.contains === shared.contains,
      promiseLineage: promise.lineage === shared.lineage,
      promiseApplies: promise.applies === shared.applies,
    },
    {
      contains: true,
      lineage: true,
      applies: true,
      promiseContains: true,
      promiseLineage: true,
      promiseApplies: true,
    },
    "Core and both SDK forms use the same three function objects",
  )
  passed.push("Core and Promise exports are identical to the plugin runtime contains/lineage/applies functions")
  const binding = async (ids: readonly string[], id: string) =>
    runContracts(fakeAdapter(), undefined, [{ name: "binding-control", rows: ids, steps: [{ op: "bind", id }] }]).then(
      () => false,
      (error: unknown) => {
        if (error instanceof Error && error.message.includes("fixture defect: bind must equal R-C4")) return true
        throw error
      },
    )
  equal(await binding(["msg_text", "msg_tools_running"], "msg_text"), false, "native in-progress binding passes")
  equal(await binding(["msg_text", "msg_tools"], "msg_tools"), false, "native completed-tail binding passes")
  equal(await binding(["msg_text", "msg_tools"], "msg_text"), true, "old forced binding is a fixture defect")
  equal(
    await binding(["msg_text", "msg_tools_running"], "msg_tools_running"),
    true,
    "an in-progress assistant cannot be the binding",
  )
  await runContracts(fakeAdapter(), undefined, [
    {
      name: "binding-recomputed-after-append",
      rows: ["msg_text"],
      steps: [
        { op: "bind", id: "msg_text" },
        { op: "append", id: "msg_appended" },
        {
          op: "commit",
          input: {
            author: { kind: "operator" },
            records: [{ kind: "omit", id: "r", intervals: [{ lo: 100, hi: 100 }] }],
          },
          expect: { ok: true },
        },
      ],
    },
    {
      name: "operator-gap-control",
      rows: ["msg_text", "msg_tools_running"],
      steps: [
        { op: "bind", id: "msg_text" },
        {
          op: "commit",
          input: {
            author: { kind: "operator" },
            records: [{ kind: "omit", id: "r", intervals: [{ lo: 2, hi: 3 }] }],
          },
          expectCodes: ["after-author"],
        },
      ],
    },
  ])
  passed.push(
    "the real bind dispatcher accepts R-C4, rejects the old forced/in-progress forms, and a native gap extent isolates after-author",
  )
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
      ["msg_error", "tool", "bad"],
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

  for (const retired of [false, true]) {
    const input = fixtureRows().filter((row) =>
      ["msg_kept", "msg_between", "msg_lineage_start", "msg_unit_tools", "msg_appended"].includes(row.message.id),
    )
    const context = createFake(input, { sessionID: SESSION })
    await context.domain.register(scripted().registration)
    await context.drive.enroll(facts())
    const commit = async (batch: Omit<CommitInput, "base" | "author">) => {
      const view = await context.domain.view(SESSION, { presented: false })
      const result = await context.domain.commit(SESSION, {
        ...batch,
        base: view.revision,
        author: { kind: "operator" },
      })
      equal(result.ok, true, "lineage metadata control commits only validated records")
    }
    await commit({
      records: [
        { kind: "carrier", id: "p", anchor: id("msg_between"), text: "P at 60" },
        {
          kind: "replace",
          id: "pp",
          unit: "p",
          field: "tool.output",
          target: { messageID: id("msg_unit_tools"), callID: "c2" },
          value: "[pruned]",
        },
      ],
    })
    // Retire P BEFORE U is committed: retiring it afterwards would correctly close U as a consumer.
    if (retired) await commit({ records: [], retire: ["p"] })
    await commit({
      records: [
        { kind: "carrier", id: "m", anchor: id("msg_kept"), text: "masked middle at 35" },
        { kind: "carrier", id: "u", anchor: id("msg_lineage_start"), text: "top at 93" },
      ],
      supersede: [
        { by: "m", ids: ["p"] },
        { by: "u", ids: ["m"] },
      ],
    })
    const snapshot = context.drive.snapshot()
    const view = await context.domain.view(SESSION, { presented: false })
    const unretired = view.records.filter((entry) => !entry.retired)
    equal(
      unretired.some((entry) => entry.id === "p"),
      !retired,
      "retired carrier body/metadata is not required",
    )
    for (const lo of [90, 94]) {
      const population = { lo, hi: Number.MAX_SAFE_INTEGER }
      const resolved = lineage(unretired, population)
      equal(resolved.get("p"), lo === 90, "live consumer supplies the original carrier ID even when absent")
      const full = present(snapshot.rows, snapshot.entries, { population })
      const bodies = live(snapshot.entries).filter(
        (entry) =>
          applies(entry, population, resolved) &&
          (entry.record.kind !== "carrier" || (entry.anchorSeq !== undefined && entry.anchorSeq >= lo)),
      )
      const partial = present(snapshot.rows, bodies, { population, lineage: resolved })
      equal(partial, full, "in-force bodies plus metadata lineage equal complete-body presentation")
      if (lo === 90)
        equal(
          fail(() => equal(present(snapshot.rows, bodies, { population }), full, "missing metadata index")),
          true,
          "omitting the metadata index is a confusable wrong load, not a passing control",
        )
    }
  }
  passed.push(
    "unretired metadata lineage and in-force bodies agree, including a retired/masked carrier; missing-index control differs",
  )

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
  equal(host.drive.status().status, "absent", "dispose marks absent")
  equal(host.drive.status().mode, "managed", "an absent registration alone is not uninstall evidence")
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

  const refuse = async (action: () => unknown, expected: unknown, name: string) => {
    const error = await Promise.resolve()
      .then(action)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    match(error, expected, name)
  }
  const identity = createFake(rows, { sessionID: SESSION })
  equal(
    identity.domain.api,
    { major: 1, features: ["cache-anchor", "owner-takeover"] },
    "runtime major and advertised features",
  )
  await refuse(
    () => identity.domain.register({ ...owner.registration, owner: "other" }),
    { _tag: "ContextOwnerMismatch", caller: "icm", owner: "other" },
    "owner must equal plugin caller",
  )
  const claimed = await identity.domain.register(owner.registration)
  await refuse(
    () => identity.asOwner("other").register({ ...owner.registration, owner: "other" }),
    { _tag: "ContextOwnerConflict", owner: "other", current: "icm" },
    "the first registration owns the Location",
  )
  equal(
    identity.drive.diagnostics(),
    [{ _tag: "ContextOwnerConflict", owner: "other", current: "icm" }],
    "conflict is recorded in the fake diagnostic log",
  )
  await refuse(
    () => identity.domain.register({ ...owner.registration, api: 2 }),
    { _tag: "ContextApiIncompatible", core: 1, plugin: 2 },
    "another major is incompatible",
  )
  await refuse(
    () => identity.domain.register({ ...owner.registration, requires: ["future-attachment-policy"] }),
    { _tag: "ContextApiIncompatible", core: 1, plugin: 1, missing: ["future-attachment-policy"] },
    "a missing named feature is incompatible even at the same major",
  )
  const replacement = await identity.domain.register({ ...owner.registration, requires: [] })
  await claimed.dispose()
  equal(await identity.drive.enroll(facts()), true, "old-generation disposal cannot remove its replacement")
  equal(identity.drive.status(), { enrolled: true, owner: "icm", status: "active", mode: "managed" }, "first wins")
  await replacement.dispose()
  const repeated = createFake(rows, { sessionID: SESSION })
  const earlier = await repeated.domain.register(owner.registration)
  await repeated.domain.register(owner.registration)
  await earlier.dispose()
  equal(await repeated.drive.enroll(facts()), true, "even identical input objects create distinct registrations")
  passed.push("caller identity, Location conflict/logging, major/features and generation-safe re-registration")

  const monotone = createFake(rows, { sessionID: SESSION })
  await monotone.domain.register(owner.registration)
  await monotone.drive.enroll(facts())
  const checkpoint = monotone.drive.snapshot()
  const row = fixtureRows().find((row) => row.message.id === "msg_appended")!
  for (const seq of [checkpoint.clock - 1, checkpoint.clock]) {
    await refuse(
      () => monotone.drive.append({ ...row, seq }),
      { message: "An appended row must advance the session durable sequence" },
      "row seq must exceed the clock, not just the previous row",
    )
    equal(monotone.drive.snapshot(), checkpoint, "a refused append has no side effect")
  }
  monotone.drive.append({ ...row, seq: checkpoint.clock + 1 })
  equal(monotone.drive.snapshot().clock, checkpoint.clock + 1, "a strictly advancing row is accepted")
  equal(monotone.drive.snapshot().rows.at(-1)?.message.id, row.message.id, "the accepted row is stored")
  passed.push("F-1 monotone append includes the durable-clock equality boundary and rejection atomicity")

  const savedRecords = host.drive.snapshot()
  const unreadable = createFake([], {
    sessionID: SESSION,
    snapshot: {
      ...savedRecords,
      entries: savedRecords.entries.map((entry, index) =>
        index === 0
          ? { ...entry, record: { ...entry.record, kind: "future-record-kind" } as unknown as typeof entry.record }
          : entry,
      ),
    },
  })
  const corrupted = unreadable.drive.snapshot()
  equal(unreadable.drive.status().status, "incompatible", "an unrecognized stored record is incompatible")
  equal(unreadable.drive.status().mode, "managed", "decoding failure is not native fallback")
  await refuse(
    () => unreadable.domain.bodies(SESSION, undefined, { presented: true, boundary: "local" }),
    { message: "Stored context record is incompatible; presentation was refused" },
    "stored records cannot silently disappear from a presentation",
  )
  equal(unreadable.drive.snapshot(), corrupted, "the failed decode retains every stored record")
  passed.push("unknown stored record refuses presentation with incompatible status, without dropping data")

  const eligibility = createFake(rows, { sessionID: SESSION })
  const checks = { count: 0, declines: 0, throws: true }
  await eligibility.domain.register({
    ...owner.registration,
    labels: template,
    owns: async () => {
      checks.count++
      return true
    },
  })
  await eligibility.drive.enroll(facts())
  await eligibility.drive.enroll(facts())
  equal(checks.count, 1, "owns true is cached per registration and inputs")
  await eligibility.drive.enroll({ ...facts(), model: { id: "other", providerID: "test" } as PreRenderFacts["model"] })
  equal(checks.count, 2, "a different model is a different owns input")
  await eligibility.domain.register({
    ...owner.registration,
    owns: async () => {
      checks.count++
      if (checks.throws) throw new Error("owns failed")
      return true
    },
  })
  await eligibility.drive.enroll(facts())
  await eligibility.drive.enroll(facts())
  equal(checks.count, 4, "throws are retried rather than cached as false")
  equal(eligibility.drive.status().mode, "managed", "throws do not hand over")
  checks.throws = false
  await eligibility.drive.enroll(facts())
  equal(checks.count, 5, "a recovered predicate is consulted")
  await eligibility.domain.register({ ...owner.registration, owns: () => new Promise<boolean>(() => {}) })
  await eligibility.drive.enroll(facts())
  equal(eligibility.drive.status().status, "active", "owns wait overrun preserves the active status")
  equal(eligibility.drive.status().mode, "managed", "timeout is not decline")
  equal(eligibility.drive.warnings(), [{ hook: "owns", budget: 50 }], "owns overrun records a warning")
  await eligibility.domain.register({
    ...owner.registration,
    owns: async () => {
      checks.declines++
      return false
    },
  })
  await eligibility.drive.enroll(facts())
  const handed = eligibility.drive.snapshot()
  await eligibility.drive.enroll(facts())
  equal(eligibility.drive.snapshot().clock, handed.clock, "cached false does not hand over twice")
  equal(checks.declines, 1, "false itself is cached, independently of the already-handed-over guard")
  equal(eligibility.drive.status().mode, "native", "current false does hand over")
  equal((await eligibility.domain.view(SESSION, { presented: false })).template, template, "handover keeps template")
  const echo = decodeRow({
    id: "msg_native_echo",
    type: "synthetic",
    text: "native echo <icm-id>msg0007</icm-id>",
    time: { created: handed.clock + 1 },
  })
  eligibility.drive.append({ seq: handed.clock + 1, message: echo })
  equal(
    (await eligibility.domain.bodies(SESSION, [echo.id], { presented: true, boundary: "local" }))[0],
    echo,
    "native body is raw: neither records nor source stripping run",
  )
  const calls = owner.calls.length
  await eligibility.drive.preRender(facts())
  equal(owner.calls.length, calls, "native preparation does not call owner hooks")
  await eligibility.domain.register(owner.registration)
  equal(await eligibility.drive.enroll(facts()), true, "replacement accepting registration returns")
  equal(eligibility.drive.snapshot().enrolledSeq! > handed.enrolledSeq!, true, "return starts a new enrollment")
  equal((await eligibility.domain.view(SESSION, { presented: false })).template, template, "return keeps template")
  match(
    (await eligibility.domain.bodies(SESSION, [echo.id], { presented: true, boundary: "local" }))[0],
    { text: "native echo " },
    "stored template resumes stripping after return",
  )
  passed.push("owns input/generation caching, throw/real-budget timeout distinction, one handover and return")

  for (const enrolled of [false, true]) {
    for (const outcome of [false, "throw", "timeout"] as const) {
      const subject = createFake(rows, { sessionID: SESSION })
      await subject.domain.register(owner.registration)
      if (enrolled) await subject.drive.enroll(facts())
      const action: { value: boolean | "throw" | "timeout"; count: number; finish: ((value: boolean) => void)[] } = {
        value: outcome,
        count: 0,
        finish: [],
      }
      await subject.domain.register({
        ...owner.registration,
        owns: async () => {
          action.count++
          if (action.value === "throw") throw new Error("owns failed")
          if (action.value === "timeout") return new Promise<boolean>((resolve) => action.finish.push(resolve))
          return action.value
        },
      })
      const before = subject.drive.snapshot()
      const status = subject.drive.status().status
      equal(await subject.drive.enroll(facts()), false, "a decline or failed predicate does not enroll")
      if (outcome === false) {
        equal(subject.drive.status().mode, "native", "explicit false selects native with or without a context row")
        equal(subject.drive.status().enrolled, enrolled, "decline does not create or remove the durable owner")
        const declined = subject.drive.snapshot()
        await subject.drive.enroll(facts())
        equal(action.count, 1, "false is cached in both enrollment states")
        equal(subject.drive.snapshot(), declined, "a cached decline has no new side effect")
        continue
      }
      equal(subject.drive.snapshot(), before, "owns failure changes no durable field, row, revision or clock")
      equal(subject.drive.status().enrolled, enrolled, "failed owns does not enroll an empty context")
      equal(subject.drive.status().mode, "managed", "owns failure blocks native compaction in both enrollment states")
      equal(subject.drive.status().status, outcome === "throw" ? "failing" : status, "throw and overrun differ")
      await subject.drive.enroll(facts())
      equal(action.count, 2, "neither throw nor timeout is cached")
      equal(subject.drive.snapshot(), before, "retrying a failure still changes no durable state")
      equal(
        subject.drive.warnings(),
        outcome === "timeout"
          ? [
              { hook: "owns", budget: 50 },
              { hook: "owns", budget: 50 },
            ]
          : [],
        "each owns overrun warns at the real budget",
      )
      for (const finish of action.finish) finish(false)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      equal(subject.drive.status().mode, "managed", "late false after a timeout is discarded, not a decline")
      equal(subject.drive.snapshot(), before, "late owns results cannot publish a handover")
      action.value = true
      equal(
        await subject.drive.enroll(facts()),
        !enrolled,
        "a later true enrolls only the previously unenrolled session",
      )
      equal(action.count, 3, "recovery is asked of the same registration after either failure")
      equal(subject.drive.status(), { enrolled: true, owner: "icm", status: "active", mode: "managed" }, "recovery")
    }
  }
  passed.push(
    "real owns50ms false/throw/timeout matrix, no durable failure effects, late discard and same-generation recovery",
  )

  const inputs = createFake(rows, { sessionID: SESSION })
  const counts = { declined: 0, failed: 0, timeout: false }
  const previous = await inputs.domain.register(owner.registration)
  await inputs.domain.register({
    ...owner.registration,
    owns: async (_session, _agent, model) => {
      if (model.id === "declined") {
        counts.declined++
        return false
      }
      counts.failed++
      if (counts.timeout) return new Promise<boolean>(() => {})
      throw new Error("model-specific owns failure")
    },
  })
  const declined = { ...facts(), model: { id: "declined", providerID: "test" } as PreRenderFacts["model"] }
  await inputs.drive.enroll(declined)
  equal(inputs.drive.status().mode, "native", "declined input selects native")
  await inputs.drive.enroll(facts())
  equal(inputs.drive.status().mode, "managed", "another input's false cannot leak into a failed resolution")
  await previous.dispose()
  equal(inputs.drive.status().mode, "managed", "a stale disposer cannot clear the replacement's failed-resolution gate")
  await inputs.drive.enroll(declined)
  equal(inputs.drive.status().mode, "native", "a cached false resets a previous failed-resolution gate")
  equal(counts.declined, 1, "a stale disposer does not clear the replacement's cached false")
  await inputs.drive.enroll(facts())
  equal(counts.failed, 2, "the failing input is asked again")
  counts.timeout = true
  await inputs.drive.enroll(facts())
  equal(inputs.drive.status().status, "failing", "owns timeout also preserves an already-failing status")
  equal(inputs.drive.status().mode, "managed", "timeout retains the no-row managed gate")
  passed.push("owns gate is the latest input's resolution, cache hits reset it and stale disposal cannot clear it")

  const reload = createFake(rows, { sessionID: SESSION, budgets: { owns: 5000 } })
  await reload.domain.register(owner.registration)
  await reload.drive.enroll(facts())
  const signal = { start: () => {}, finish: (_value: boolean) => {} }
  const started = new Promise<void>((resolve) => {
    signal.start = resolve
  })
  const answer = new Promise<boolean>((resolve) => {
    signal.finish = resolve
  })
  await reload.domain.register({
    ...owner.registration,
    owns: () => {
      signal.start()
      return answer
    },
  })
  const resolving = reload.drive.enroll(facts())
  await started
  await reload.domain.register(owner.registration)
  signal.finish(false)
  await resolving
  equal(reload.drive.status().mode, "managed", "a stale generation's false is not a decline")
  equal(reload.drive.snapshot().rows.length, rows.length, "stale owns result writes no handover")
  passed.push("registration replacement invalidates a pending old-generation decline")

  const obsolete = createFake(rows, { sessionID: SESSION, budgets: { owns: 5000 } })
  await obsolete.domain.register(owner.registration)
  await obsolete.drive.enroll(facts())
  const signals = { old: () => {}, fail: (_error: Error) => {}, current: () => {}, finish: (_value: boolean) => {} }
  const old = new Promise<void>((resolve) => {
    signals.old = resolve
  })
  const current = new Promise<void>((resolve) => {
    signals.current = resolve
  })
  await obsolete.domain.register({
    ...owner.registration,
    owns: () => {
      signals.old()
      return new Promise<boolean>((_resolve, reject) => {
        signals.fail = reject
      })
    },
  })
  const resolvingOld = obsolete.drive.enroll(facts())
  await old
  await obsolete.domain.register({
    ...owner.registration,
    owns: () => {
      signals.current()
      return new Promise<boolean>((resolve) => {
        signals.finish = resolve
      })
    },
  })
  signals.fail(new Error("obsolete owns throw"))
  await current
  equal(obsolete.drive.status().status, "active", "stale throw cannot mark the replacement failing while it decides")
  signals.finish(true)
  equal(await resolvingOld, false, "the replacement was asked and the existing enrollment is retained")
  passed.push("stale owns failure is discarded before status settlement, not merely before caching or decline")

  const disposed = createFake(rows, { sessionID: SESSION, budgets: { owns: 5000 } })
  const disposing = { count: 0, start: () => {}, fail: (_error: Error) => {} }
  const waiting = new Promise<void>((resolve) => {
    disposing.start = resolve
  })
  const disposable = await disposed.domain.register({
    ...owner.registration,
    owns: () => {
      disposing.count++
      if (disposing.count === 1) throw new Error("initial owns failure")
      disposing.start()
      return new Promise<boolean>((_resolve, reject) => {
        disposing.fail = reject
      })
    },
  })
  const unchanged = disposed.drive.snapshot()
  await disposed.drive.enroll(facts())
  equal(disposed.drive.status().mode, "managed", "failed no-row resolution sets the transient gate")
  const interrupted = disposed.drive.enroll(facts())
  await waiting
  await disposable.dispose()
  disposing.fail(new Error("disposed owns failure"))
  await interrupted
  equal(disposing.count, 2, "the disposed predicate was genuinely pending after an uncached failure")
  equal(
    disposed.drive.status(),
    { enrolled: false, status: "failing", mode: "native" },
    "current disposal clears the gate; a stale result cannot set it again without a registration",
  )
  equal(disposed.drive.snapshot(), unchanged, "dispose and its late result change no durable state")
  passed.push("current disposal clears a no-row gate before a stale pending failure, leaving no-owner native")

  // These are decoded presentation facts, not extra stored JSON fixture rows. The head recent text is the
  // upstream withRecentText output; materialization must preserve it without rebuilding it from keepID.
  const checkpointRow = fixtureRows().find((row) => row.message.id === "msg_summary")!
  const checkpointMessage = checkpointRow.message
  const head = {
    ...checkpointRow,
    message: { ...checkpointMessage, metadata: { ...checkpointMessage.metadata, recent: "frozen kept text" } },
  }
  const sourceTool = fixtureRows().find((row) => row.message.id === "msg_tools")!
  const signed = fixtureRows().find(
    (row) => row.message.type === "assistant" && row.message.content.some((part) => part.native !== undefined),
  )!
  const errored = fixtureRows().find((row) => row.message.type === "assistant" && row.message.error !== undefined)!
  const spent = fixtureRows().find((row) => row.message.type === "compaction" && row.message.status === "failed")!
  const failed = decodeRow({ ...Schema.encodeSync(MessageSchema.Info)(spent.message), tokens: tokens(500), cost: 2 })
  const tool = decodeRow({
    ...Schema.encodeSync(MessageSchema.Info)(sourceTool.message),
    tokens: tokens(400),
    cost: 1,
    native: { test: { replay: "step-proof" } },
    snapshot: { start: "0123456789abcdef0123456789abcdef01234567", files: ["changed.txt"] },
  })
  const system = (id: string, seq: number, metadata: Record<string, unknown>) => ({
    seq,
    message: decodeRow({ id, type: "system", text: id, metadata, time: { created: seq } }),
  })
  const insertion = {
    seq: 40,
    message: {
      type: "synthetic" as const,
      id: "ctx_prehead" as const,
      text: "before head",
      time: { created: checkpointRow.message.time.created },
    },
  }
  const material = [
    insertion,
    head,
    system("msg_instruction_update", 41, { notice: "instructions", instructionSources: ["agent/default"] }),
    system("msg_instruction_date", 42, { notice: "instructions", instructionSources: ["core/date"] }),
    system("msg_instruction_legacy", 43, {}),
    system("msg_instruction_mixed", 44, { notice: "instructions", instructionSources: ["core/date", "agent/old"] }),
    system("msg_instruction_rebased", 45, {
      notice: "instructions",
      instructionSources: ["agent/old"],
      instructionsRebaselined: { by: SESSION, seq: 100 },
    }),
    { ...sourceTool, seq: 46, message: tool },
    { ...signed, seq: 47 },
    { ...errored, seq: 48 },
    { ...spent, seq: 49, message: failed },
  ]
  const copy = materialize(material, {
    owner: "icm",
    seq: 200,
    eventID: "evt_projected",
    model: { id: "different", providerID: "different" } as PreRenderFacts["model"],
  })
  equal(
    copy.boundary.message.type === "compaction" && copy.boundary.message.status === "completed",
    true,
    "summary boundary",
  )
  equal(
    copy.boundary.message.type === "compaction" && copy.boundary.message.status === "completed"
      ? copy.boundary.message.summary
      : undefined,
    checkpointMessage.type === "compaction" && checkpointMessage.status === "completed"
      ? checkpointMessage.summary
      : undefined,
    "head summary preserved",
  )
  equal(copy.boundary.message.metadata?.recent, "frozen kept text", "presented recent text preserved")
  equal(copy.boundary.message.metadata?.keepID, undefined, "handover never retains keepID")
  equal(
    copy.copies.map((row) => marking(row.message)?.copyOf),
    [
      "ctx_prehead",
      "msg_instruction_date",
      "msg_instruction_legacy",
      "msg_instruction_mixed",
      "msg_instruction_rebased",
      "msg_tools",
      signed.message.id,
      errored.message.id,
      spent.message.id,
    ],
    "full presentation, no head/update; dates, mixed legacy and rebaselined rows remain",
  )
  const assistant = copy.copies.find((row) => marking(row.message)?.copyOf === "msg_tools")!.message
  if (assistant.type !== "assistant") throw new Error("handover control requires an assistant copy")
  equal(
    assistant.content,
    tool.type === "assistant" ? tool.content : undefined,
    "call IDs and presented content preserved",
  )
  equal(assistant.time, tool.time, "native replay time preserved")
  equal(assistant.tokens, tokens(0), "copied usage is zero")
  equal(assistant.cost, 0, "copied cost is zero")
  equal(assistant.snapshot, undefined, "copies have no filesystem or coverage authority")
  const checkpointCopy = copy.copies.find((row) => marking(row.message)?.copyOf === spent.message.id)!.message
  if (checkpointCopy.type !== "compaction" || checkpointCopy.status !== "failed")
    throw new Error("handover control requires a failed compaction copy")
  equal(checkpointCopy.tokens, tokens(0), "copied compaction usage is zero too")
  equal(checkpointCopy.cost, 0, "copied compaction cost is zero too")
  equal(
    checkpointCopy.error,
    failed.type === "compaction" && failed.status === "failed" ? failed.error : undefined,
    "the failed checkpoint's error is still preserved",
  )
  for (const row of copy.copies) {
    if (row.message.type !== "assistant") continue
    const original = material.find((entry) => entry.message.id === marking(row.message)?.copyOf)!.message
    if (original.type !== "assistant") throw new Error("assistant provenance must name an assistant")
    equal(row.message.model, original.model, "copy keeps producer model rather than the materialization model")
    equal(row.message.error, original.error, "copy keeps producer error")
    equal(row.message.native, original.native, "copy keeps step-level native data")
    equal(row.message.content, original.content, "copy keeps all content and provider native parts")
    equal(row.message.time, original.time, "copy keeps producer replay times")
  }
  passed.push(
    "handover head/recent fidelity, pre-head insertion, instruction discrimination, zero usage and no snapshot",
  )

  const nativeSource = createFake(
    fixtureRows().filter((row) => [35, 40, 60, 90, 98, 100].includes(row.seq)),
    { sessionID: SESSION },
  )
  await nativeSource.domain.register(owner.registration)
  await nativeSource.drive.enroll(facts())
  const neutral = await nativeSource.drive.handover(
    { eventID: "evt_local" },
    { ...facts(), model: { id: "a", providerID: "test" } as PreRenderFacts["model"] },
  )
  equal(
    (await nativeSource.domain.bodies(SESSION, neutral!.copies, { presented: false })).map(
      (message) => marking(message as SessionMessage.Info)?.copyOf,
    ),
    ["msg_between", "msg_unit_after", "msg_appended"],
    "local handover re-expands a native checkpoint instead of copying its provider window",
  )
  passed.push("handover uses local summary population, never a model-specific native checkpoint")

  const history = createFake(
    rows.filter((row) => row.seq <= 2),
    { sessionID: SESSION },
  )
  await history.domain.register(owner.registration)
  await history.drive.enroll(facts())
  const historical = await history.domain.commit(SESSION, {
    base: history.drive.snapshot().revision,
    author: { kind: "operator" },
    records: [{ kind: "carrier", id: "legacy", anchor: id("msg_user"), text: "old released insertion" }],
  })
  equal(historical.ok, true, "legacy seed is a valid author-lifetime record before the later row")
  history.drive.append(rows.find((row) => row.seq === 24)!)
  const historicalSnapshot = history.drive.snapshot()
  const legacy = createFake([], {
    sessionID: SESSION,
    snapshot: {
      ...historicalSnapshot,
      revision: 25,
      clock: 25,
      released: true,
      // The old release was event 25, not a management CommitView. Do not invent a retirement commit.
      entries: historicalSnapshot.entries.map((entry) => ({
        ...entry,
        retired: { reason: "released" as const, rev: 25 },
      })),
    } as Snapshot,
  })
  await legacy.domain.register(owner.registration)
  equal(legacy.drive.status().mode, "managed", "an old released marker is ignored, not a native switch")
  const legacyView = await legacy.domain.view(SESSION, { presented: false, bodies: true })
  equal(Object.hasOwn(legacyView, "released"), false, "removed public release flag")
  equal(
    legacyView.records.every((record) => record.retired?.reason === "released"),
    true,
    "legacy retirement reason decodes",
  )
  await legacy.drive.retire(legacyView.records.map((record) => record.id))
  equal(
    (await legacy.domain.view(SESSION, { presented: false })).records.every(
      (record) => record.retired?.reason === "released",
    ),
    true,
    "legacy retirement is permanent",
  )
  await legacy.drive.revert(24)
  const revertedLegacy = await legacy.domain.view(SESSION, { presented: false })
  equal(
    revertedLegacy.records.length,
    1,
    "the pre-boundary legacy record survives, so the stamp assertion is not vacuous",
  )
  equal(revertedLegacy.records[0].retired, { reason: "released", rev: 25 }, "revert cannot undo a legacy release event")
  passed.push("legacy released retirement stays decodable/permanent without a release API or status")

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
  equal(slow.drive.status().status, "active", "one preRender throw is transient")
  await slow.drive.preRender(facts())
  equal(slow.drive.status().status, "active", "preRender timeout leaves the one-failure count/status unchanged")
  await slow.drive.lifecycle({
    type: "revert",
    sessionID: SESSION,
    boundary: 8,
    deletedAssistantIDs: [],
    droppedSyntheticIDs: [],
  })
  await slow.drive.preRender(facts())
  equal(
    slowOwner.calls.some(
      (entry) => entry.hook === "lifecycle" && (entry.input as { type: string }).type === "reconcile",
    ),
    true,
    "lifecycle reconciles at preRender",
  )
  equal(slow.drive.status().status, "active", "these transient failures never reached the standing threshold")
  match(
    slowOwner.calls.at(-1),
    { hook: "preRender", input: { capacity: { auto: false } } },
    "managed preRender facts say native automatic and overflow compaction cannot run",
  )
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
  {
    // The fake forwards Projection; it has no maxTokens fitting model or Projection decoder.
    const separate: promise.Projection = { figure: 1024, overTrigger: false, outputBudget: "separate" }
    const ordinary: promise.Projection = { figure: 1024, overTrigger: false }
    const projection = createFake(rows, { sessionID: SESSION })
    const owner = scripted({
      project: [
        { kind: "return", value: separate },
        { kind: "return", value: ordinary },
      ],
    })
    await projection.domain.register(owner.registration)
    await projection.drive.enroll(facts())
    for (const expected of [separate, ordinary]) {
      const returned = await projection.drive.project(project)
      equal(returned, expected, "Q-AX project answer passes through with an optional separate output budget")
      equal(JSON.parse(JSON.stringify(returned)), expected, "Q-AX answer survives a JSON round trip")
    }
    passed.push("Q-AX separate output budget passes through project and JSON; the absent-field answer is unchanged")
  }
  {
    const stored = { role: "user" as const, content: [{ type: "text" as const, text: "stored source" }] }
    const carrier = { role: "user" as const, content: [{ type: "text" as const, text: "carrier source" }] }
    const sources: ProjectInput["sources"] = new Map([
      [stored, { row: id("msg_user") }],
      [carrier, { row: "ctx_cache_anchor" }],
    ])
    const sent = { ...project, request: { ...request, messages: [stored, carrier] }, sources }
    const first: promise.Projection = {
      figure: 120,
      overTrigger: false,
      cacheAnchor: { row: sources.get(stored)!.row },
    }
    const second: promise.Projection = {
      figure: 80,
      overTrigger: false,
      cacheAnchor: { row: sources.get(carrier)!.row },
    }
    const plain: promise.Projection = { figure: 60, overTrigger: false }
    const prepares = (input: ProjectInput, revision = input.revision) => ({
      sessionID: input.sessionID,
      assistantMessageID: input.assistantMessageID,
      attempt: input.attempt,
      revision,
      request: input.request,
      boundary: "local" as const,
    })

    const attached = createFake(rows, { sessionID: SESSION })
    const owner = scripted({ project: [{ kind: "return", value: first }] })
    await attached.domain.register(owner.registration)
    await attached.drive.enroll(facts())
    equal(promise.CONTEXT_API_FEATURES === shared.CONTEXT_API_FEATURES, true, "CP-126 same SDK feature list object")
    equal(attached.domain.api.features.includes("cache-anchor"), true, "CP-126 host advertises the optional feature")
    const snapshot = attached.drive.snapshot()
    equal(await attached.drive.project(sent), first, "CP-126 project returns the owner's answer")
    equal(attached.drive.snapshot(), snapshot, "CP-126 an answer is not durable")
    const observed = await attached.drive.prepared(prepares(sent))
    equal(observed?.cacheAnchor, first.cacheAnchor, "CP-126 prepared attempt carries cacheAnchor")
    equal(observed?.projection === first, true, "CP-126 prepared attempt records the exact governing answer")
    const callback = owner.calls.find((entry) => entry.hook === "prepared")?.input as PreparedInput
    equal(callback?.request === sent.request, true, "CP-126 prepared hook sees only the original request")
    for (const key of ["cacheAnchor", "projection"]) {
      equal(Object.hasOwn(callback, key), false, `CP-126 fake-only ${key} is not a prepared hook field`)
      equal(Object.hasOwn(callback.request, key), false, `CP-126 fake-only ${key} is not a request field`)
    }
    const duplicate = await attached.drive.prepared(prepares(sent))
    equal(Object.hasOwn(duplicate!, "projection"), false, "CP-126 a prepared call consumes its observation")
    passed.push("CP-126 feature advertisement and attempt-local cacheAnchor carry, private to the fake's readback")

    const over: promise.Projection = { ...first, overTrigger: true }
    const floor = await fakeAdapter({
      project: [
        { kind: "return", value: over },
        { kind: "return", value: second },
      ],
    }).create(rows, true)
    await floor.drive.preRender(facts())
    const base = floor.drive.snapshot().revision
    equal(await floor.drive.project({ ...sent, revision: base }), over, "CP-126 first floor render proposes one anchor")
    const omitted = rows.find((row) => row.message.id === "msg_text")!.seq
    floor.scriptFloor({
      commit: { base, records: [{ id: "floor-anchor", kind: "omit", intervals: [{ lo: omitted, hi: omitted }] }] },
    })
    const tail = rows.findLast((row) => row.message.type !== "assistant" || row.message.time.completed !== undefined)!
    const accepted = await floor.drive.floor({
      mode: "prepare",
      sessionID: SESSION,
      revision: base,
      tailSeq: tail.seq,
      projected: over.figure,
    })
    equal(accepted.floor.accepted, "commit", "CP-126 an accepted floor batch triggers the re-render fixture")
    // Like the runner, discard the first render; prepare only the re-render at the same attempt identity.
    await floor.drive.preRender(facts())
    const rendered = {
      ...sent,
      revision: floor.drive.snapshot().revision,
      request: { ...sent.request, messages: [carrier] },
      sources: new Map([[carrier, { row: "ctx_cache_anchor" as const }]]),
    }
    equal(await floor.drive.project(rendered), second, "CP-126 re-render completes with a different answer")
    const final = await floor.drive.prepared(prepares(rendered))
    equal(final?.projection === second, true, "CP-126 floor re-render records the second project answer, not the first")
    equal(final?.cacheAnchor, second.cacheAnchor, "CP-126 floor re-render carries only its governing anchor")
    equal(final?.floor?.accepted, "commit", "CP-126 the prepared attempt saw the accepted floor")
    equal(floor.invalidations(), 1, "CP-126 only the fake's record-changing floor commit invalidates")
    passed.push("CP-126 two renders with one accepted floor: the second project answer governs the prepared attempt")

    const accumulating = await fakeAdapter({
      project: [
        ...[first, second, plain, first, first].map((value) => ({ kind: "return" as const, value })),
        { kind: "throw" },
      ],
    }).create(rows, true)
    for (const [index, answer] of [first, second, plain].entries()) {
      const retry = { ...sent, attempt: index + 1 }
      await accumulating.drive.project(retry)
      const record = await accumulating.drive.prepared(prepares(retry))
      equal(record?.projection === answer, true, `CP-126 successive attempt ${retry.attempt} records its own answer`)
      equal(
        record?.cacheAnchor,
        answer.cacheAnchor,
        `CP-126 successive attempt ${retry.attempt} uses its own anchor only`,
      )
      equal(
        Object.hasOwn(record!, "cacheAnchor"),
        answer !== plain,
        `CP-126 successive attempt ${retry.attempt} anchor key`,
      )
    }
    const waiting = { ...sent, attempt: 4 }
    equal(await accumulating.drive.project(waiting), first, "CP-126 abandoned render had a real answer")
    const unrelated = await accumulating.drive.prepared(prepares({ ...waiting, attempt: 5 }))
    equal(Object.hasOwn(unrelated!, "projection"), false, "CP-126 cannot bind an answer to a different attempt")
    equal(await accumulating.drive.project(waiting), first, "CP-126 first render again had an answer")
    equal(
      await accumulating.drive.project(waiting),
      undefined,
      "CP-126 current render provides no answer after a throw",
    )
    const unanswered = await accumulating.drive.prepared(prepares(waiting))
    equal(Object.hasOwn(unanswered!, "projection"), false, "CP-126 no-answer render cannot carry its predecessor")
    equal(Object.hasOwn(unanswered!, "cacheAnchor"), false, "CP-126 no-answer render has no anchor key")
    passed.push("CP-126 successive attempts: different anchors, then none; wrong-attempt and no-answer controls")

    const older = fakeAdapter({ cacheAnchor: false, project: [{ kind: "return", value: plain }] })
    const old = await older.create(rows, true).catch((error: unknown) => {
      if (error && typeof error === "object" && "_tag" in error && error._tag === "ContextApiIncompatible")
        return undefined
      throw error
    })
    equal(old !== undefined, true, "CP-126 older host accepts an owner that does not require the feature")
    equal(old!.domain.api, { major: 1, features: [] }, "CP-126 older host really lacks the feature")
    equal(
      old!.drive.status(),
      { enrolled: true, owner: "icm", mode: "managed", status: "active" },
      "CP-126 owner works on the older host",
    )
    await old!.drive.project(sent)
    const unmarked = await old!.drive.prepared(prepares(sent))
    equal(unmarked?.projection, plain, "CP-126 ordinary answer still governs on the older host")
    equal(Object.hasOwn(unmarked!, "cacheAnchor"), false, "CP-126 an ordinary answer stays unmarked on the older host")
    equal(
      await old!.drive.configure({ requires: ["cache-anchor"] }).then(
        () => undefined,
        (error: unknown) => error,
      ),
      { _tag: "ContextApiIncompatible", core: 1, plugin: 1, missing: ["cache-anchor"] },
      "CP-126 a feature explicitly required by mistake is missing on the older host",
    )
    passed.push("CP-126 older host omits the optional feature and still admits a working owner with no requires")

    const malformed = [null, false, "msg_user", [], {}, { row: 42 }, { row: "msg_unknown" }]
    const raw = await fakeAdapter({
      project: malformed.map((cacheAnchor) => ({
        kind: "return",
        value: { ...plain, cacheAnchor } as unknown as promise.Projection,
      })),
    }).create(rows, true)
    for (const [index, shape] of malformed.entries()) {
      const attempt = { ...sent, attempt: index + 1 }
      const answer = await raw.drive.project(attempt)
      const record = await raw.drive.prepared(prepares(attempt))
      equal(Object.hasOwn(record!, "cacheAnchor"), true, `CP-126 raw anchor ${index} remains present`)
      equal(record?.cacheAnchor === shape, true, `CP-126 raw anchor ${index} passes through without native validation`)
      equal(record?.projection === answer, true, `CP-126 raw answer ${index} still governs the attempt`)
    }
    passed.push("CP-126 malformed and unresolved anchor values are carried unchanged for native validation")
  }
  {
    equal(shared.HOOK_BUDGETS.prepared, 25, "the real prepared wait budget is 25 ms")
    const observation = createFake(rows, { sessionID: SESSION })
    const owner = scripted({
      prepared: [
        { kind: "timeout" },
        { kind: "throw" },
        { kind: "throw" },
        { kind: "timeout" },
        { kind: "return", value: undefined },
      ],
    })
    await observation.domain.register(owner.registration)
    await observation.drive.enroll(facts())
    const input: Omit<PreparedInput, "population" | "intervals"> = {
      sessionID: SESSION,
      assistantMessageID: id("msg_prepared_observation"),
      attempt: 0,
      revision: (await observation.domain.view(SESSION, { presented: false })).revision,
      boundary: "local",
      request,
    }
    for (const [attempt, expected] of [
      { status: "active", warnings: 1 },
      { status: "active", warnings: 1 },
      { status: "failing", warnings: 1 },
      { status: "failing", warnings: 2 },
      { status: "active", warnings: 2 },
    ].entries()) {
      await observation.drive.prepared({ ...input, attempt })
      equal(observation.drive.status().status, expected.status, "prepared timeout is neutral; two throws stand failed")
      equal(observation.drive.warnings().length, expected.warnings, "only the two prepared timeouts warn")
    }
    equal(
      observation.drive.warnings(),
      [
        { hook: "prepared", budget: 25 },
        { hook: "prepared", budget: 25 },
      ],
      "prepared observes the final request before transport and warns at its real budget",
    )
    equal(
      owner.calls.map((entry) => entry.hook),
      ["prepared", "prepared", "prepared", "prepared", "prepared"],
      "prepared fixtures ran",
    )
    passed.push("prepared25ms timeouts are neutral; two throws stand failed and prepared success resets the count")
  }
  for (const hook of ["project", "floor", "lifecycle"] as const) {
    const protection = createFake(rows, { sessionID: SESSION, budgets: { [hook]: 2 } })
    const unavailable = scripted({ [hook]: [{ kind: "timeout" }, { kind: "timeout" }] })
    await protection.domain.register(unavailable.registration)
    await protection.drive.enroll(facts())
    // A floor timeout is a missed wait, not an owner failure: it warns and never stands failed.
    for (const status of hook === "floor" ? ["active", "active"] : ["active", "failing"]) {
      if (hook === "project") await protection.drive.project(project)
      if (hook === "floor")
        await protection.drive.floor({ mode: "prepare", sessionID: SESSION, revision: 0, projected: 0, tailSeq: 24 })
      if (hook === "lifecycle") await protection.drive.lifecycle({ type: "reconcile", sessionID: SESSION })
      equal(
        protection.drive.status().status,
        status,
        hook === "floor" ? "floor: two timeouts stay active" : `${hook}: only the second timeout stands failed`,
      )
    }
    equal(
      protection.drive.warnings(),
      [
        { hook, budget: 2 },
        { hook, budget: 2 },
      ],
      "both hook timeouts warn",
    )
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

  {
    // These scripted fake fixtures use existing drivers; they add no session API, stored row or fixture DSL.
    const inputs = { count: 0 }
    const invoke = async (host: ReturnType<typeof createFake>, hook: keyof promise.OwnerHooks | "owns") => {
      if (hook === "owns") {
        await host.drive.enroll({
          ...facts(),
          model: { id: `other-${++inputs.count}`, providerID: "test" } as PreRenderFacts["model"],
        })
        return
      }
      if (hook === "preRender") return host.drive.preRender(facts())
      if (hook === "project") return host.drive.project(project)
      if (hook === "floor")
        return host.drive.floor({
          mode: "prepare",
          sessionID: SESSION,
          revision: host.drive.snapshot().revision,
          projected: 0,
          tailSeq: 24,
        })
      if (hook === "prepared") return host.drive.prepared({ ...prepared, revision: host.drive.snapshot().revision })
      return host.drive.lifecycle({ type: "import", sessionID: SESSION, revision: host.drive.snapshot().revision })
    }
    const cases: readonly {
      readonly name: string
      readonly owner: Parameters<typeof scripted>[0]
      readonly steps: readonly (readonly [keyof promise.OwnerHooks | "owns", "active" | "failing"])[]
      readonly reconcile?: true
      readonly floorCalls?: number
      readonly projection?: promise.Projection
    }[] = [
      {
        name: "Q-AW single project timeout stays active",
        owner: { project: [{ kind: "timeout" }] },
        steps: [["project", "active"]],
      },
      {
        name: "Q-AW two consecutive project timeouts stand failed",
        owner: { project: [{ kind: "timeout" }, { kind: "timeout" }] },
        steps: [
          ["project", "active"],
          ["project", "failing"],
        ],
      },
      {
        name: "Q-AW prepared and owns successes cannot clear project's count or standing failure",
        owner: { project: [{ kind: "timeout" }, { kind: "timeout" }] },
        steps: [
          ["project", "active"],
          ["preRender", "active"],
          ["prepared", "active"],
          ["owns", "active"],
          ["project", "failing"],
          ["preRender", "failing"],
          ["prepared", "failing"],
          ["owns", "failing"],
        ],
      },
      {
        name: "Q-AW project success resets both a transient count and a standing failure",
        owner: {
          project: [
            { kind: "timeout" },
            { kind: "return", value: { figure: 0, overTrigger: false } },
            { kind: "timeout" },
            { kind: "timeout" },
            { kind: "return", value: { figure: 0, overTrigger: false } },
            { kind: "timeout" },
          ],
        },
        steps: [
          ["project", "active"],
          ["project", "active"],
          ["project", "active"],
          ["project", "failing"],
          ["project", "active"],
          ["project", "active"],
        ],
      },
      {
        name: "C2 a floor timeout between throws neither counts nor clears a failure",
        owner: {
          floor: [{ kind: "throw" }, { kind: "timeout" }, { kind: "throw" }],
          project: [
            { kind: "return", value: { figure: 1, overTrigger: true } },
            { kind: "return", value: { figure: 1, overTrigger: true } },
          ],
        },
        steps: [
          ["floor", "active"],
          ["project", "active"],
          ["floor", "active"],
          ["floor", "failing"],
          ["project", "failing"],
        ],
        floorCalls: 3,
      },
      {
        name: "Q-AW preRender throw then preRender success never shows failing",
        owner: { preRender: [{ kind: "throw" }, { kind: "return", value: undefined }, { kind: "throw" }] },
        steps: [
          ["preRender", "active"],
          ["preRender", "active"],
          ["preRender", "active"],
        ],
      },
      {
        name: "Q-AW reconcile is lifecycle success and clears lifecycle's standing failure",
        owner: {
          lifecycle: [{ kind: "throw" }, { kind: "throw" }, { kind: "return", value: undefined }, { kind: "throw" }],
          project: [
            { kind: "return", value: { figure: 0, overTrigger: false } },
            { kind: "timeout" },
            { kind: "timeout" },
          ],
        },
        steps: [
          ["lifecycle", "active"],
          ["lifecycle", "failing"],
          ["project", "failing"],
          ["project", "failing"],
          ["project", "failing"],
          ["preRender", "failing"],
          ["project", "active"],
          ["lifecycle", "active"],
        ],
        reconcile: true,
      },
      {
        name: "F1 under-trigger project resets a standing floor count without invoking floor",
        owner: {
          floor: [{ kind: "throw" }, { kind: "throw" }],
          project: [{ kind: "return", value: { figure: 1, overTrigger: false } }],
        },
        steps: [
          ["floor", "active"],
          ["floor", "failing"],
          ["project", "active"],
        ],
        floorCalls: 2,
      },
      {
        name: "F1 over-trigger project preserves two consecutive floor throws",
        owner: {
          floor: [{ kind: "throw" }, { kind: "throw" }],
          project: [
            { kind: "return", value: { figure: 1, overTrigger: true } },
            { kind: "return", value: { figure: 1, overTrigger: true } },
          ],
        },
        steps: [
          ["floor", "active"],
          ["project", "active"],
          ["floor", "failing"],
          ["project", "failing"],
        ],
        floorCalls: 2,
      },
      {
        name: "F1 one floor throw per over-trigger stretch never stands failed",
        owner: { floor: [{ kind: "throw" }, { kind: "throw" }, { kind: "throw" }] },
        steps: [
          ["floor", "active"],
          ["project", "active"],
          ["floor", "active"],
          ["project", "active"],
          ["floor", "active"],
        ],
        floorCalls: 3,
      },
      ...(["throw", "timeout"] as const).map((kind) => ({
        name: `F1 project ${kind} gives no answer and cannot reset floor`,
        owner: {
          floor: [{ kind: "throw" as const }, { kind: "throw" as const }],
          project: [{ kind }, { kind: "return" as const, value: { figure: 1, overTrigger: true } }],
        },
        steps: [
          ["floor", "active"],
          ["floor", "failing"],
          ["project", "failing"],
          ["project", "failing"],
        ] as const,
        floorCalls: 2,
      })),
      {
        name: "F1 over-trigger answer without another floor call leaves the floor count",
        owner: {
          floor: [{ kind: "throw" }, { kind: "throw" }],
          project: [{ kind: "return", value: { figure: 1, overTrigger: true } }],
        },
        // The result condition used by a floor-disabled re-render; the fake has no render-loop/enable flag.
        // Native Core must additionally test the actual re-render with floor disabled.
        steps: [
          ["floor", "active"],
          ["floor", "failing"],
          ["project", "failing"],
        ],
        floorCalls: 2,
      },
      {
        name: "F1 under-trigger clears floor alone while lifecycle stays failed",
        owner: {
          lifecycle: [{ kind: "throw" }, { kind: "throw" }, { kind: "return", value: undefined }],
          floor: [{ kind: "throw" }, { kind: "throw" }],
        },
        steps: [
          ["lifecycle", "active"],
          ["lifecycle", "failing"],
          ["floor", "failing"],
          ["floor", "failing"],
          ["project", "failing"],
          ["lifecycle", "active"],
        ],
        floorCalls: 2,
      },
      ...(["preRender", "prepared"] as const).map((hook) => ({
        name: `F1 under-trigger project preserves ${hook}'s standing throws until its own success`,
        owner: {
          [hook]: [
            { kind: "throw" as const },
            { kind: "throw" as const },
            { kind: "return" as const, value: undefined },
          ],
          project: [{ kind: "return" as const, value: { figure: 1, overTrigger: false } }],
        },
        steps: [
          [hook, "active"],
          [hook, "failing"],
          ["project", "failing"],
          [hook, "active"],
        ] as const,
        floorCalls: 0,
        projection: { figure: 1, overTrigger: false },
      })),
    ]
    for (const fixture of cases) {
      const host = createFake(rows, { sessionID: SESSION, budgets: { project: 2, floor: 2, lifecycle: 2 } })
      const owner = scripted(fixture.owner)
      const observed = { owns: 0 }
      await host.domain.register({
        ...owner.registration,
        owns: (session, agent, model, input) => {
          observed.owns++
          return owner.registration.owns(session, agent, model, input)
        },
      })
      await host.drive.enroll(facts())
      const before = await host.domain.view(SESSION, { presented: false, bodies: true })
      for (const [hook, status] of fixture.steps) {
        const answer = await invoke(host, hook)
        if (hook === "project" && fixture.projection)
          equal(answer, fixture.projection, `${fixture.name}: explicit under-trigger answer`)
        equal(host.drive.status().status, status, `${fixture.name}: ${hook}`)
        equal(host.drive.status().mode, "managed", `${fixture.name}: failure never hands over`)
      }
      if (fixture.reconcile)
        equal(
          owner.calls
            .filter((entry) => entry.hook === "lifecycle")
            .map((entry) => (entry.input as promise.LifecycleEvent).type),
          ["import", "import", "reconcile", "import"],
          "the recovery really used a reconcile delivery",
        )
      if (fixture.floorCalls !== undefined)
        equal(
          owner.calls.filter((entry) => entry.hook === "floor").length,
          fixture.floorCalls,
          `${fixture.name}: no invented floor success`,
        )
      equal(
        observed.owns,
        1 + fixture.steps.filter((step) => step[0] === "owns").length,
        `${fixture.name}: explicit fresh owns inputs really query; preRender uses the cached answer`,
      )
      equal(
        await host.domain.view(SESSION, { presented: false, bodies: true }),
        before,
        `${fixture.name}: status has no durable effect`,
      )
      passed.push(fixture.name)
    }
    for (const hook of ["preRender", "project", "floor", "prepared", "lifecycle"] as const) {
      // Functional guard against extending owns' expiry/discard rule to the five hooks; not native elapsed/warning proof.
      const clock = { value: 0 }
      const state = { calls: 0 }
      const host = createFake(rows, { sessionID: SESSION, now: () => clock.value })
      const owner = scripted()
      const run = () => {
        if (++state.calls <= 2) throw new Error(`scripted ${hook}`)
        clock.value += shared.HOOK_BUDGETS[hook] + 1
      }
      await host.domain.register({
        ...owner.registration,
        hooks: {
          ...owner.registration.hooks,
          [hook]: () => {
            run()
            return hook === "project" ? { figure: 0, overTrigger: false } : hook === "floor" ? {} : undefined
          },
        },
      })
      await host.drive.enroll(facts())
      for (const status of ["active", "failing", "active"]) {
        await invoke(host, hook)
        equal(
          host.drive.status().status,
          status,
          `${hook}: two throws fail, a returned success after clock advance resets`,
        )
      }
      equal(state.calls, 3, `${hook}: all three returns/throws were actually invoked`)
      equal(clock.value, shared.HOOK_BUDGETS[hook] + 1, `${hook}: the return actually advances past the mock budget`)
    }
    for (const hook of ["preRender", "prepared", "floor"] as const) {
      const host = createFake(rows, { sessionID: SESSION, budgets: { [hook]: 2 } })
      await host.domain.register(
        scripted({
          [hook]: [
            { kind: "throw" },
            { kind: "timeout" },
            { kind: "throw" },
            { kind: "timeout" },
            { kind: "return", value: hook === "floor" ? {} : undefined },
          ],
        }).registration,
      )
      await host.drive.enroll(facts())
      for (const status of ["active", "active", "failing", "failing", "active"]) {
        await invoke(host, hook)
        equal(host.drive.status().status, status, `${hook}: warn-only timeouts neither increment nor reset its count`)
      }
    }
    {
      const finishes: ((value: promise.Projection) => void)[] = []
      const observed = { calls: 0 }
      const host = createFake(rows, { sessionID: SESSION, budgets: { project: 2 } })
      const owner = scripted()
      await host.domain.register({
        ...owner.registration,
        hooks: {
          ...owner.registration.hooks,
          project: () => {
            if (++observed.calls > 2) return { figure: 0, overTrigger: false }
            return new Promise<promise.Projection>((resolve) => finishes.push(resolve))
          },
        },
      })
      await host.drive.enroll(facts())
      await invoke(host, "project")
      equal(host.drive.status().status, "active", "first asynchronous project timeout is transient")
      finishes[0]({ figure: 0, overTrigger: false })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await invoke(host, "project")
      equal(host.drive.status().status, "failing", "a late value after the first timeout did not reset its count")
      finishes[1]({ figure: 0, overTrigger: false })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      equal(host.drive.status().status, "failing", "late success cannot clear the already-counted second timeout")
      await invoke(host, "project")
      equal(host.drive.status().status, "active", "only a new completed project call resets the count")
      equal(observed.calls, 3, "both timed-out calls and the actual recovery ran")
    }
    passed.push(
      "Q-AW throws and returned successes keep their policy; warn-only timeouts and late async values are neutral",
    )

    const host = createFake(rows, { sessionID: SESSION, budgets: { project: 2 } })
    const owner = scripted({ project: [{ kind: "timeout" }, { kind: "timeout" }] })
    const previous = await host.domain.register(owner.registration)
    await host.drive.enroll(facts())
    const before = host.drive.snapshot()
    await invoke(host, "project")
    await invoke(host, "project")
    equal(host.drive.status().status, "failing", "registration lifetime control has a standing failure")
    equal(host.drive.snapshot(), before, "no failure count is serialized in the snapshot")
    const neighbor = createFake(rows, { sessionID: "ses_status_neighbor" as typeof SESSION })
    await neighbor.domain.register(scripted().registration)
    await neighbor.drive.enroll(facts(0, "ses_status_neighbor" as typeof SESSION))
    equal(neighbor.drive.status().status, "active", "one session's failed hook cannot contaminate another")
    await host.domain.register(scripted({ project: [{ kind: "timeout" }, { kind: "timeout" }] }).registration)
    equal(host.drive.status().status, "active", "successful replacement clears counts, like the old failure-set clear")
    await invoke(host, "project")
    equal(host.drive.status().status, "active", "replacement starts a fresh count")
    await invoke(host, "project")
    await previous.dispose()
    equal(host.drive.status().status, "failing", "a stale disposer cannot clear the current registration's counts")
    const legacy = createFake(rows, { sessionID: SESSION })
    const observed = { owns: 0 }
    const normal = scripted()
    await legacy.domain.register({
      ...normal.registration,
      owns: (_session, _agent, model) => {
        observed.owns++
        if (model.id === "failure") throw new Error("scripted owns failure")
        return true
      },
    })
    await legacy.drive.enroll(facts())
    await legacy.drive.enroll({ ...facts(), model: { id: "failure", providerID: "test" } as PreRenderFacts["model"] })
    equal(legacy.drive.status().status, "failing", "owns still fails immediately, outside the two-strike counts")
    await legacy.drive.preRender(facts())
    equal(observed.owns, 2, "the recovery used cached owns, not a successful new owns resolution")
    equal(legacy.drive.status().status, "active", "a successful OwnerHooks call still clears the legacy owns failure")
    passed.push(
      "Q-AW counts are session/runtime/registration-scoped; owns retains immediate failure and next-success recovery",
    )
  }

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
  equal(delayed.drive.status().status, "active", "preRender overrun from active does not announce inactivity")
  equal(delayed.drive.warnings(), [{ hook: "preRender", budget: 2 }], "preRender overrun warns")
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
  const summary = createFake(
    fixtureRows().filter((row) => ["msg_kept", "msg_summary", "msg_appended"].includes(row.message.id)),
    { sessionID: SESSION },
  )
  await summary.domain.register({ ...scripted().registration, labels: template })
  await summary.drive.enroll(facts())
  const initial = await summary.domain.view(SESSION, { presented: false })
  equal(
    (
      await summary.domain.commit(SESSION, {
        base: initial.revision,
        author: { kind: "operator" },
        records: [
          { kind: "carrier", id: "summary", anchor: id("msg_summary"), text: "summary carrier" },
          {
            kind: "replace",
            id: "summary-text",
            unit: "summary",
            field: "text",
            target: { messageID: id("msg_summary") },
            value: "persisted summary replacement",
          },
        ],
      })
    ).ok,
    true,
    "summary export control commits only a valid unit",
  )
  const view = await summary.domain.view(SESSION, { presented: false, bodies: true })
  const exported = JSON.parse(JSON.stringify(view.records)) as typeof view.records
  equal(exported, view.records, "public record metadata and bodies survive JSON export")
  const snapshot = summary.drive.snapshot()
  const imported = createFake([], {
    sessionID: SESSION,
    snapshot: {
      ...snapshot,
      entries: snapshot.entries.map((entry) => {
        const record = exported.find((item) => item.id === entry.record.id)!.record!
        return { ...entry, record, effective: record }
      }),
    },
  })
  equal(
    await imported.domain.bodies(SESSION, undefined, { presented: true, boundary: "local" }),
    await summary.domain.bodies(SESSION, undefined, { presented: true, boundary: "local" }),
    "JSON-roundtripped summary unit bodies restore the same cold fake presentation",
  )
  passed.push("summary unit public record JSON roundtrip and cold fake read; native SessionTransfer is outside C0")
  const enrolled = createFake(
    fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tail"].includes(row.message.id)),
    { sessionID: SESSION },
  )
  await enrolled.domain.register(scripted().registration)
  await enrolled.drive.enroll(facts())
  enrolled.drive.append(fixtureRows().find((row) => row.message.id === "msg_usage")!)
  const enrollment = await enrolled.domain.view(SESSION, { presented: false })
  equal(JSON.parse(JSON.stringify(enrollment)), enrollment, "enrollment public view JSON roundtrip")
  const saved = enrolled.drive.snapshot()
  equal(saved.entries, [], "wire enrollment fixture has no context-record codec requirement")
  // This roundtrip encodes real stored rows; it is a fake fixture, not a native SessionTransfer codec.
  const wire = JSON.stringify({
    ...saved,
    rows: saved.rows.map((row) => ({ seq: row.seq, message: Schema.encodeSync(MessageSchema.Info)(row.message) })),
  })
  const decoded = JSON.parse(wire) as Omit<Snapshot, "rows"> & {
    readonly rows: readonly { readonly seq: number; readonly message: unknown }[]
  }
  const target = "ses_enrollment_transfer" as typeof SESSION
  const transferred = createFake([], {
    sessionID: target,
    snapshot: { ...decoded, rows: decoded.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) })) },
  })
  const restored = await transferred.domain.view(target, { presented: true, boundary: "local" })
  equal(restored.owner, enrollment.owner, "fake transfer preserves owner")
  equal(restored.enrolledSeq, enrollment.enrolledSeq, "fake transfer preserves durable enrollment seq")
  equal(await transferred.domain.readings(target, {}), await enrolled.domain.readings(SESSION, {}), "copied usage")
  const unowned = createFake([], { sessionID: SESSION })
  for (const settings of [{ presented: false }, { presented: true, boundary: "local" }] as const)
    equal(
      Object.hasOwn(await unowned.domain.view(SESSION, settings), "enrolledSeq"),
      false,
      "unowned raw/presented view omits the enrollment key",
    )
  passed.push("enrollment public/snapshot JSON roundtrip, cold fake transfer copy and absent-owner field omission")
  {
    const selected = fixtureRows().filter((row) => ["msg_user", "msg_tools"].includes(row.message.id))
    const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
    const batch = (name: string, anchor = id("msg_user")): Omit<CommitInput, "base"> => ({
      author: { kind: "operator" },
      records: [{ kind: "carrier", id: name, anchor, text: name }],
    })
    const write = async (host: ReturnType<typeof createFake>, input: Omit<CommitInput, "base">, session = SESSION) =>
      host.asOwner("icm").commit(session, {
        ...input,
        base: (await host.domain.view(session, { presented: false })).revision,
      })
    const signal = { entered: () => {}, release: () => {}, calls: 0 }
    const entered = new Promise<void>((resolve) => {
      signal.entered = resolve
    })
    const suspended = new Promise<void>((resolve) => {
      signal.release = resolve
    })
    const host = createFake(selected, {
      sessionID: SESSION,
      budgets: { floor: 5000, prepared: 5000 },
      invalidate: async () => {
        if (++signal.calls !== 1) return
        signal.entered()
        await suspended
      },
    })
    const observed: {
      before?: promise.CommitResult
      preRender?: promise.CommitResult
      prepared?: promise.CommitResult
    } = {}
    const owner = scripted()
    await host.domain.register({
      ...owner.registration,
      hooks: {
        ...owner.registration.hooks,
        floor: async (input) => {
          observed.before = await write(host, { ...batch("during-floor"), author: { kind: "preparation" } })
          return { commit: { base: input.revision, records: batch("floor").records } }
        },
        preRender: async () => {
          observed.preRender = await write(host, batch("rerender"))
        },
        prepared: async () => {
          observed.prepared = await write(host, batch("during-prepared"))
          throw new Error("scripted prepared failure")
        },
      },
    })
    await host.drive.enroll(facts())
    const preparation = host.drive.floor({
      mode: "prepare",
      sessionID: SESSION,
      revision: host.drive.snapshot().revision,
      projected: 100,
      tailSeq: 3,
    })
    const reached = await Promise.race([entered.then(() => true), preparation.then(() => false)])
    equal(reached, true, "a floor batch is accepted before its awaited invalidation finishes")
    const before = host.drive.snapshot()
    const background = await write(host, batch("background"))
    equal(host.drive.snapshot(), before, "background refusal has no durable effect during floor publication")
    host.drive.append(fixtureRows().find((row) => row.message.id === "msg_appended")!)
    const state = await write(host, { author: { kind: "operator" }, records: [], state: { version: 1, blob: "memo" } })
    const other = "ses_floor_other" as typeof SESSION
    const neighbor = createFake(
      selected.map((row) => ({
        seq: row.seq,
        message: decodeRow({ ...Schema.encodeSync(MessageSchema.Info)(row.message), id: `msg_other_${row.seq}` }),
      })),
      { sessionID: other },
    )
    await neighbor.domain.register(owner.registration)
    await neighbor.drive.enroll(facts(0, other))
    const unrelated = await write(neighbor, batch("other-session", id("msg_other_1")), other)
    signal.release()
    const outcome = await preparation
    match(observed.before, { ok: false, rejected: [{ code: "floor-window" }] }, "window opens before owner floor")
    match(
      background,
      { ok: false, rejected: [{ code: "floor-window" }] },
      "no public exemption while internal floor commit awaits",
    )
    equal(state.ok, true, "state-only commit is allowed during the publication wait")
    equal(
      host.drive.snapshot().commits.at(-1)?.authorSeq,
      100,
      "the floor's old tail binding cannot leak to a concurrent state-only commit",
    )
    equal(unrelated.ok, true, "a different session in this process can change presentation during the window")
    equal(outcome.accepted, 1, "the internal floor batch is exempt")
    await neighbor.drive.prepared({
      sessionID: other,
      assistantMessageID: id("msg_other_3"),
      revision: neighbor.drive.snapshot().revision,
      attempt: 1,
      boundary: "local",
      request,
    })
    await host.drive.preRender(facts())
    match(
      observed.preRender,
      { ok: false, rejected: [{ code: "floor-window" }] },
      "re-render preRender cannot change presentation; another session's prepared cannot close this window",
    )
    await host.drive.prepared({
      sessionID: SESSION,
      assistantMessageID: id("msg_tools"),
      revision: host.drive.snapshot().revision,
      attempt: 1,
      boundary: "local",
      request,
    })
    match(
      observed.prepared,
      { ok: false, rejected: [{ code: "floor-window" }] },
      "window lasts through the prepared callback",
    )
    equal(host.drive.status().status, "active", "the observed prepared failure is transient; its write proves it ran")
    equal((await write(host, batch("after-prepared"))).ok, true, "failed prepared still ends the window")
    passed.push(
      "floor window covers computation, suspended publication and re-render, exempts only internal batches, and is session-scoped",
    )

    for (const failure of ["empty", "rejected", "throw", "timeout", "tail", "publication", "memo"] as const) {
      const invalidations = { calls: 0 }
      const failed = createFake(selected, {
        sessionID: SESSION,
        budgets: { floor: 2 },
        invalidate: async () => {
          if (++invalidations.calls === 1 && failure === "publication") throw new Error("scripted publication failure")
        },
      })
      await failed.domain.register({
        ...owner.registration,
        hooks: {
          ...owner.registration.hooks,
          floor: async (input) => {
            if (failure === "throw") throw new Error("scripted floor failure")
            if (failure === "timeout") return new Promise<promise.FloorResult>(() => {})
            if (failure === "empty") return {}
            if (failure === "memo") {
              const memo = await write(failed, {
                author: { kind: "operator" },
                records: [],
                state: { version: 1, blob: "background memo" },
              })
              equal(memo.ok, true, "state-only writes remain allowed while the floor computes")
              return {
                commit: { base: input.revision, records: batch("primary").records },
                fallback: { base: input.revision, records: batch("fallback").records },
              }
            }
            return { commit: { base: failure === "rejected" ? -1 : input.revision, records: batch("floor").records } }
          },
        },
      })
      await failed.drive.enroll(facts())
      const result = await failed.drive
        .floor({
          mode: "prepare",
          sessionID: SESSION,
          revision: failed.drive.snapshot().revision,
          projected: 100,
          tailSeq: failure === "tail" ? 999 : 3,
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      if (failure === "publication") {
        equal(result.ok, false, "the modeled publication failure escapes the floor driver")
        if (!result.ok)
          equal(
            result.error instanceof Error && result.error.message,
            "scripted publication failure",
            "expected failure",
          )
      }
      if (failure !== "publication") {
        if (!result.ok) throw result.error
        equal(result.value.accepted, 0, `${failure}: no floor accepted`)
        if (failure === "memo")
          equal(
            result.value.results.map((entry) => (entry.ok ? [] : entry.rejected.map((rejection) => rejection.code))),
            [["stale-base"], ["stale-base"]],
            "a state-only write can still stale both floor batches without changing presentation",
          )
      }
      equal(
        (await write(failed, batch("after-failure"))).ok,
        true,
        `${failure}: failure/no acceptance closes before the send`,
      )
    }
    passed.push(
      "no-acceptance/failure paths release the window; an allowed state-only write can still stale both floor batches",
    )
    for (const answer of [false, true])
      for (const failing of [false, true]) {
        const clock = { value: 0, calls: 0 }
        const timed = createFake(selected, { sessionID: SESSION, now: () => clock.value })
        await timed.domain.register(owner.registration)
        await timed.drive.enroll(facts())
        await timed.domain.register({
          ...owner.registration,
          owns: () => {
            clock.calls++
            if (failing && clock.calls === 1) return Promise.reject(new Error("earlier owns failure"))
            if (clock.calls === (failing ? 2 : 1)) {
              clock.value += shared.HOOK_BUDGETS.owns + 1
              return answer
            }
            return true
          },
          hooks: {
            ...owner.registration.hooks,
            project: async () => {
              clock.value += shared.HOOK_BUDGETS.project + 1
              return { figure: 123, overTrigger: false }
            },
          },
        })
        if (failing) equal(await timed.drive.enroll(facts()), false, "seed a current-generation failing status")
        const before = timed.drive.snapshot()
        const status = timed.drive.status().status
        equal(await timed.drive.enroll(facts()), false, "synchronously late owns in an enrolled session is no answer")
        equal(
          timed.drive.snapshot(),
          before,
          "late false/true neither enrolls nor hands over nor mutates durable state",
        )
        match(
          timed.drive.status(),
          { enrolled: true, mode: "managed", status },
          "overrun preserves the exact earlier status",
        )
        equal(timed.drive.warnings(), [{ hook: "owns", budget: 50 }], "mock-clock overrun warns at the real budget")
        equal(
          await timed.drive.enroll(facts()),
          false,
          "the same registration's next in-budget true retains enrollment",
        )
        equal(clock.calls, failing ? 3 : 2, "the late answer was not cached")
        const projected = await timed.drive.project({
          ...facts(),
          assistantMessageID: id("msg_next"),
          attempt: 1,
          request,
          sources: new Map(),
        })
        equal(
          projected,
          { figure: 123, overTrigger: false },
          "other hooks retain their existing returned-answer policy",
        )
      }
    for (const handed of [false, true])
      for (const answer of [false, true])
        for (const failing of [false, true]) {
          const clock = { value: 0, calls: 0 }
          const subject = createFake(selected, { sessionID: SESSION, now: () => clock.value })
          await subject.domain.register(owner.registration)
          if (handed) {
            await subject.drive.enroll(facts())
            await subject.drive.handover()
          }
          await subject.domain.register({
            ...owner.registration,
            owns: () => {
              clock.calls++
              if (failing && clock.calls === 1) throw new Error("earlier owns failure")
              if (clock.calls === (failing ? 2 : 1)) clock.value += shared.HOOK_BUDGETS.owns + 1
              return clock.calls === (failing ? 2 : 1) ? answer : !answer
            },
          })
          if (failing) equal(await subject.drive.enroll(facts()), false, "seed the enrollment path's failing status")
          const before = subject.drive.snapshot()
          equal(await subject.drive.enroll(facts()), answer, "a late synchronous enrollment answer is used")
          match(
            subject.drive.status(),
            { enrolled: handed || answer, mode: answer ? "managed" : "native", status: "active" },
            "an enrollment-path answer has ordinary boolean success semantics",
          )
          if (answer) {
            equal(subject.drive.snapshot().handoverID, undefined, "late true returns a handed-over session")
            equal(
              subject.drive.snapshot().enrolledSeq! > (before.enrolledSeq ?? 0),
              true,
              "late true establishes the new enrollment",
            )
          }
          if (!answer) equal(subject.drive.snapshot(), before, "late false leaves the native session unchanged")
          const accepted = subject.drive.snapshot()
          await subject.drive.preRender(facts())
          equal(clock.calls, failing ? 2 : 1, "the late enrollment answer is cached, including a decline")
          equal(subject.drive.snapshot(), accepted, "the cached answer does not enroll or hand over again")
          equal(subject.drive.warnings(), [{ hook: "owns", budget: 50 }], "a used late answer still warns once")
        }
    for (const elapsed of [0, shared.HOOK_BUDGETS.owns])
      for (const enrolled of [false, true]) {
        const clock = { value: 0, calls: 0 }
        const fast = createFake(selected, { sessionID: SESSION, now: () => clock.value })
        await fast.domain.register(owner.registration)
        if (enrolled) await fast.drive.enroll(facts())
        await fast.domain.register({
          ...owner.registration,
          owns: async () => {
            clock.calls++
            clock.value += elapsed
            return false
          },
        })
        await fast.drive.enroll(facts())
        await fast.drive.enroll(facts())
        equal(clock.calls, 1, "an in-budget or exactly-at-budget false is a cached decline")
        match(
          fast.drive.status(),
          { enrolled, mode: "native", status: "active" },
          "an answer at the budget still declines",
        )
        equal(fast.drive.warnings(), [], "the confusable answer has no overrun warning")
      }
    passed.push(
      "late synchronous owns enrolls/declines and caches on the enrollment path, but is discarded while enrolled; exact-budget and other-hook controls remain",
    )
  }
  // Keep one registration: replacement would clear the negative cache and hide XR-1.
  for (const action of [
    { accepted: true, reconcile: true },
    { accepted: true, reconcile: false },
    { accepted: false, reconcile: false },
  ]) {
    const imported = createFake(rows, { sessionID: SESSION })
    const owner = scripted(action.reconcile ? { lifecycle: [{ kind: "throw" }] } : {})
    const decision = { answer: false, calls: 0 }
    await imported.domain.register({
      ...owner.registration,
      owns: async () => {
        decision.calls++
        return decision.answer
      },
    })
    const alternate: PreRenderFacts = {
      ...facts(),
      model: { id: "alternate", providerID: "test" } as PreRenderFacts["model"],
    }
    await imported.drive.enroll(facts())
    await imported.drive.enroll(alternate)
    await imported.drive.enroll(facts())
    equal(decision.calls, 2, "two session input keys are cached negative before import")
    equal(owner.calls, [], "a declined unenrolled session calls no owner hooks")
    const input: ImportCommitInput = {
      base: 0,
      author: { kind: "import", anchor: id("msg_tail") },
      records: [{ kind: "carrier", id: "xr1", anchor: id("msg_user"), text: "imported summary" }],
      groups: [{ author: { legacy: "own-row" }, records: ["xr1"] }],
      state: { version: 1, blob: { imported: true } },
    }
    match(
      await imported.domain.commit(SESSION, { ...input, base: 1 }),
      { ok: false, rejected: [{ code: "stale-base" }] },
      "refused import",
    )
    const before = imported.drive.snapshot()
    match(
      await imported.domain.commit(SESSION, { ...input, dryRun: true }),
      { ok: true, revision: 0 },
      "dry-run import",
    )
    equal(imported.drive.snapshot(), before, "dry-run import has no durable effects")
    await imported.drive.enroll(facts())
    equal(decision.calls, 2, "refused and dry-run imports do not discard the negative answer")
    decision.answer = action.accepted
    match(await imported.domain.commit(SESSION, input), { ok: true }, "import enrolls the declined session")
    const view = await imported.domain.view(SESSION, { presented: false })
    match(view, { owner: "icm", enrolledSeq: view.revision }, "the import itself performs enrollment")
    equal(owner.calls, [], "an owner's import commit has no lifecycle callback")
    if (action.reconcile) {
      // As in native XR-1, a failed lifecycle delivery, not the import, makes reconciliation pending.
      await imported.drive.retire(["xr1"])
      equal(
        imported.drive.status().status,
        "active",
        "one lifecycle failure schedules reconcile without standing failed",
      )
    }
    const ready = await imported.domain.view(SESSION, { presented: false })
    await imported.drive.preRender(facts())
    equal(decision.calls, 3, "import enrollment discards the cached negative without re-registering")
    if (!action.accepted) {
      match(imported.drive.status(), { enrolled: true, mode: "native" }, "a fresh false still hands the session over")
      equal(imported.drive.snapshot().handoverID !== undefined, true, "decline after import writes a handover")
      equal(owner.calls, [], "the still-declined import runs neither preRender nor reconcile")
      continue
    }
    match(
      owner.calls,
      [
        ...(action.reconcile
          ? [
              {
                hook: "lifecycle",
                input: { type: "retired", sessionID: SESSION, ids: ["xr1"], reason: "content-changed" },
              },
              { hook: "lifecycle", input: { type: "reconcile", sessionID: SESSION } },
            ]
          : []),
        { hook: "preRender", input: { sessionID: SESSION, revision: ready.revision } },
      ],
      action.reconcile
        ? "a fresh true retries the failed lifecycle delivery before preRender"
        : "an import without a lifecycle failure calls only preRender, never reconcile",
    )
    await imported.drive.preRender(alternate)
    equal(decision.calls, 4, "the import discards every cached input key for this session")
    match(imported.drive.status(), { enrolled: true, mode: "managed" }, "imported session stays managed")
    equal(
      imported.drive.snapshot().enrolledSeq,
      view.enrolledSeq,
      "preRender does not enroll the imported session again",
    )
    match(
      await imported.domain.commit(SESSION, {
        base: ready.revision,
        author: { kind: "operator" },
        records: [],
        state: { version: 1, blob: { imported: true, updated: true } },
      }),
      { ok: true },
      "ordinary state commit after import",
    )
    await imported.drive.preRender(facts())
    equal(decision.calls, 4, "ordinary commits retain the successful owns cache")
    equal(
      owner.calls.filter(
        (entry) => entry.hook === "lifecycle" && (entry.input as { type: string }).type === "reconcile",
      ).length,
      action.reconcile ? 1 : 0,
      "only the failed lifecycle callback is reconciled, once",
    )
  }
  {
    // A second import in the loop would be refused by import-not-empty (there are prior commits).
    // Start from normal enrollment, then make its first import: this import must keep the existing cache and stamp.
    const existing = createFake(rows, { sessionID: SESSION })
    const owner = scripted()
    const calls = { owns: 0 }
    await existing.domain.register({
      ...owner.registration,
      owns: async () => {
        calls.owns++
        return true
      },
    })
    await existing.drive.enroll(facts())
    const before = await existing.domain.view(SESSION, { presented: false })
    match(
      await existing.domain.commit(SESSION, {
        base: before.revision,
        author: { kind: "import", anchor: id("msg_tail") },
        records: [{ kind: "carrier", id: "xr1-owned", anchor: id("msg_user"), text: "already enrolled import" }],
        groups: [{ author: { legacy: "own-row" }, records: ["xr1-owned"] }],
      }),
      { ok: true },
      "an already-enrolled owner may import before it has context commits",
    )
    equal(existing.drive.snapshot().enrolledSeq, before.enrolledSeq, "an already-enrolled import keeps its enrollment")
    equal(owner.calls, [], "an already-enrolled import has no lifecycle callback")
    const imported = await existing.domain.view(SESSION, { presented: false })
    await existing.drive.preRender(facts())
    equal(calls.owns, 1, "an already-enrolled import keeps the successful owns cache")
    match(
      owner.calls,
      [{ hook: "preRender", input: { sessionID: SESSION, revision: imported.revision } }],
      "an already-enrolled import schedules no reconcile",
    )
  }
  passed.push(
    "XR-1 import enrollment discards input caches; true admits hooks, false hands over, and only failed lifecycle delivery reconciles",
  )
  {
    const owner = scripted()
    for (const handed of [false, true]) {
      const response = { resolve: (_value: boolean) => {} }
      const pending = new Promise<boolean>((resolve) => (response.resolve = resolve))
      const calls = { owns: 0 }
      const subject = createFake(rows, { sessionID: SESSION })
      await subject.domain.register(owner.registration)
      if (handed) {
        await subject.drive.enroll(facts())
        await subject.drive.handover()
      }
      await subject.domain.register({
        ...owner.registration,
        owns: () => (++calls.owns === 1 ? pending : true),
      })
      const before = subject.drive.snapshot()
      const expected = { enrolled: handed, mode: handed ? "native" : "managed", status: "active" }
      equal(await subject.drive.enroll(facts()), false, "a pending async owns has no answer at its real budget")
      match(subject.drive.status(), expected, "a fresh timeout gates; an existing handover stays native until true")
      equal(subject.drive.snapshot(), before, "the timeout does not enroll or mutate durable state")
      equal(subject.drive.warnings(), [{ hook: "owns", budget: 50 }], "the pending async deadline warns")
      response.resolve(false)
      await new Promise((resolve) => setTimeout(resolve, 0))
      equal(subject.drive.snapshot(), before, "settling after the deadline cannot retroactively enroll or decline")
      match(subject.drive.status(), expected, "late async settlement does not change the gate or mode")
      equal(await subject.drive.enroll(facts()), true, "the same registration is asked again at the next load")
      equal(calls.owns, 2, "a timed-out async answer is not cached")
      match(subject.drive.status(), { enrolled: true, mode: "managed" }, "a later true enrolls or returns the session")
    }
    const signal = { resolve: (_value: boolean) => {}, started: () => {} }
    const answer = new Promise<boolean>((resolve) => (signal.resolve = resolve))
    const started = new Promise<void>((resolve) => (signal.started = resolve))
    const clock = { value: 0, calls: 0 }
    const importing = createFake(rows, { sessionID: SESSION, now: () => clock.value })
    await importing.domain.register({
      ...owner.registration,
      owns: () => {
        if (++clock.calls > 1) return true
        signal.started()
        return answer
      },
    })
    const loading = importing.drive.enroll(facts())
    await started
    match(
      await importing.domain.commit(SESSION, {
        base: 0,
        author: { kind: "import", anchor: id("msg_tail") },
        records: [{ kind: "carrier", id: "qar-import", anchor: id("msg_user"), text: "imported" }],
        groups: [{ author: { legacy: "own-row" }, records: ["qar-import"] }],
      }),
      { ok: true },
      "an import can enroll while the old owns call is pending",
    )
    const imported = importing.drive.snapshot()
    clock.value += shared.HOOK_BUDGETS.owns + 1
    signal.resolve(false)
    await loading
    equal(importing.drive.snapshot(), imported, "a stale late decline cannot hand over the new import enrollment")
    equal(clock.calls, 2, "the fake resolves the changed enrollment again in this load")
    equal(importing.drive.warnings(), [], "stale enrollment work is discarded before status or warning settlement")
    passed.push(
      "pending async owns stays gated and retries; late enrollment answers require the current registration and enrollment",
    )
  }
  {
    const owner = scripted()
    for (const subagent of [false, true]) {
      const observed: promise.OwnsFacts[] = []
      const session = subagent ? ("ses_qar_child" as typeof SESSION) : SESSION
      const subject = createFake(rows, { sessionID: session, ...(subagent ? { parentID: SESSION } : {}) })
      await subject.domain.register({
        ...owner.registration,
        owns: (_session, _agent, _model, input) => {
          equal(Object.hasOwn(input, "parentID"), true, "owns receives the required parentID fact even when undefined")
          observed.push(input)
          return input.parentID === undefined
        },
      })
      equal(
        await subject.drive.enroll(facts(0, session)),
        !subagent,
        "an owner can distinguish top-level and subagent sessions",
      )
      equal(observed, [{ parentID: subagent ? SESSION : undefined }], "owns receives immutable host parent facts")
      await subject.drive.enroll(facts(0, session))
      equal(observed.length, 1, "the repeated session/agent/model input reuses its cached parent-based answer")
      match(
        subject.drive.status(),
        { mode: subagent ? "native" : "managed" },
        "parent-based acceptance controls the mode",
      )
    }
    const session = "ses_qar_legacy" as typeof SESSION
    const legacy = createFake(rows, { sessionID: session, parentID: SESSION })
    const owns: promise.RegisterInput["owns"] = (session, agent, model) => {
      equal(
        [session, agent, model],
        ["ses_qar_legacy", facts().agent, facts().model],
        "a three-parameter owner keeps its inputs",
      )
      return true
    }
    await legacy.domain.register({ ...owner.registration, owns })
    equal(owns.length, 3, "the legacy owner declares only three parameters")
    equal(await legacy.drive.enroll(facts(0, session)), true, "a three-parameter synchronous owner still works")
    passed.push("OwnsFacts parentID permits cached subagent policy; three-parameter owners still work")
  }
  {
    equal(promise.userOnly === shared.userOnly, true, "both SDK forms export the one classifier object")
    const all = fixtureRows()
    equal(
      [new Set(all.map((row) => row.seq)).size, new Set(all.map((row) => row.message.id)).size],
      [all.length, all.length],
      "the exported pool itself is session-shaped, before any case selection",
    )
    const encoded = all.map((row) => ({ seq: row.seq, message: Schema.encodeSync(MessageSchema.Info)(row.message) }))
    const previous = new Map<string, number>([
      ["msg_note_prefix", 5],
      ["msg_note_plain", 6],
      ["msg_note_numeric", 7],
      ["msg_note_string", 8],
      ["msg_note_marked_user", 9],
      ["msg_note_gap", 15],
      ["msg_note_between", 36],
      ["msg_note_step", 130],
      ["msg_note_tail", 132],
    ])
    const duplicate = encoded.map((row) => {
      const seq = previous.get(row.message.id)
      return seq === undefined ? row : { seq, message: { ...row.message, time: { ...row.message.time, created: seq } } }
    })
    equal(new Set(duplicate.map((row) => row.seq)).size, all.length - 9, "reconstruct all nine e492 pool collisions")
    const refuses = (input: NonNullable<Parameters<typeof fixtureRows>[0]>) =>
      Promise.resolve()
        .then(() => fixtureRows(input))
        .then(
          () => false,
          (error: unknown) => {
            if (error instanceof Error && error.message.startsWith("fixture pool requires unique seqs and IDs"))
              return true
            throw error
          },
        )
    equal(await refuses(duplicate), true, "the exported factory refuses e492's duplicate-producing pool")
    equal(
      await refuses([...encoded, { ...encoded[0], seq: Math.max(...encoded.map((row) => row.seq)) + 1 }]),
      true,
      "unique seqs do not excuse a duplicate stored message ID",
    )
    for (const [acf, expected] of [
      [undefined, false],
      [null, false],
      [false, false],
      [1, false],
      ["true", false],
      [[], false],
      [{}, false],
      [{ userOnly: false }, false],
      [{ userOnly: "true" }, false],
      [{ userOnly: 1 }, false],
      [{ other: true }, false],
      [{ userOnly: true }, true],
      [{ other: "kept", userOnly: true }, true],
      [Object.assign(Object.create(null), { userOnly: true }), true],
      [Object.assign([], { userOnly: true }), false],
      [Object.assign(new Date(0), { userOnly: true }), false],
      [Object.create({ userOnly: true }), false],
    ] as const)
      equal(
        shared.userOnly({ type: "synthetic", metadata: { acf } }),
        expected,
        "only a plain-object literal boolean mark classifies",
      )
    equal(shared.userOnly({ type: "synthetic" }), false, "absent metadata is ordinary")
    for (const type of ["user", "assistant", "compaction", "system"])
      equal(
        shared.userOnly({ type, metadata: { acf: { userOnly: true } } }),
        false,
        "the synthetic type condition is mandatory",
      )
    passed.push("Q-AT exact predicate/SDK identity and F-1 globally unique shared fixture pool")
  }
  {
    const all = fixtureRows()
    const row = (name: string) => all.find((row) => row.message.id === name)!
    const selected = [
      row("msg_user"),
      row("msg_text"),
      row("msg_note_import_before"),
      row("msg_unit_after"),
      row("msg_appended"),
      row("msg_note_import_after"),
      row("msg_note_following"),
    ]
    const native = fromCounts(selected, 0, [])
    equal(
      selected.map((row) => native.get(row.message.id)),
      [0, 1, undefined, 2, 3, undefined, 4],
      "notes never increment shown-key/native counts",
    )
    const imported = [
      { messageID: id("msg_user"), ordinal: 10 },
      { messageID: id("msg_note_import_before"), ordinal: 90 },
      { messageID: id("msg_unit_after"), ordinal: 20 },
    ]
    const resolved = ordinals(selected, imported)
    equal(
      selected.map((row) => resolved.get(row.message.id)),
      [10, undefined, undefined, 20, 91, undefined, 92],
      "numberedThrough and continuation share note-free counts; frozen maximum stays intact",
    )
    const lastNoteMap = [
      { messageID: id("msg_user"), ordinal: 10 },
      { messageID: id("msg_note_import_after"), ordinal: 90 },
    ]
    const lastNote = ordinals(selected, lastNoteMap)
    equal(
      [
        lastNote.get(id("msg_appended")),
        lastNote.get(id("msg_note_import_after")),
        lastNote.get(id("msg_note_following")),
      ],
      [undefined, undefined, 91],
      "suppressing a mapped note never rebuilds its frozen maximum or seq cut",
    )
    const partial = fromCounts([row("msg_appended"), row("msg_note_following")], 3, [0, 0])
    equal([...partial.values()], [3, 4], "partial-body prefix/gap counts must already subtract notes")
    equal(
      [...fromCounts([row("msg_note_import_before"), row("msg_note_following")], 3, [2, 0]).values()],
      [undefined, 5],
      "a note adds no count but must not swallow a preceding ordinary-row gap",
    )
    equal(
      plan([row("msg_note_import_before")], new Map([[id("msg_note_import_before"), 90]]), template),
      [],
      "even an explicit imported ordinal cannot create a note label or label-only plan",
    )
    equal(present([row("msg_note_import_before")], []), [], "a note alone has no presentation slot")
    passed.push(
      "Q-AT eligible prefix/gap/import-cut counts preserve every frozen number while suppressing note assignments",
    )
  }
  {
    const all = fixtureRows()
    const initial = all.filter((row) => ["msg_user", "msg_text"].includes(row.message.id))
    const note = all.find((row) => row.message.id === "msg_note_prefix")!
    const counter = { invalidations: 0 }
    const subject = createFake(initial, {
      sessionID: SESSION,
      invalidate: async () => {
        counter.invalidations++
      },
    })
    await subject.domain.register(scripted().registration)
    await subject.drive.enroll(facts())
    const before = subject.drive.snapshot()
    subject.drive.append(note)
    const raw = await subject.domain.view(SESSION, { presented: false })
    equal(raw.revision, before.revision, "appending a note is not a context commit")
    equal(subject.drive.snapshot().clock, note.seq, "the raw durable clock still includes the note")
    equal(counter.invalidations, 0, "a note insertion does not invalidate the model cache hold")
    const key = raw.rows.find((row) => row.id === note.message.id)!
    equal(
      Object.keys(key).sort(),
      ["id", "keepOnly", "seq", "type", "userOnly"],
      "lean keys expose only the true classification bit, never note metadata/body/ordinal",
    )
    equal(
      raw.rows.filter((row) => row.id !== note.message.id).some((row) => Object.hasOwn(row, "userOnly")),
      false,
      "ordinary lean keys omit the bit entirely",
    )
    equal(
      await subject.domain.bodies(SESSION, [note.message.id], { presented: false }),
      [note.message],
      "raw bodies retain the full receipt",
    )
    const completed = createFake(
      all.filter((row) => ["msg_user", "msg_note_step", "msg_note_tail"].includes(row.message.id)),
      { sessionID: SESSION },
    )
    const owner = scripted()
    await completed.domain.register({
      ...owner.registration,
      hooks: {
        ...owner.registration.hooks,
        floor: () => {
          completed.drive.complete(id("msg_note_step"))
          return {
            commit: {
              base: completed.drive.snapshot().revision,
              records: [{ kind: "carrier", id: "saved-tail", anchor: id("msg_user"), text: "saved" }],
            },
          }
        },
      },
    })
    await completed.drive.enroll(facts())
    match(
      await completed.drive.floor({
        mode: "prepare",
        sessionID: SESSION,
        revision: completed.drive.snapshot().revision,
        projected: 0,
        tailSeq: 1,
      }),
      { accepted: 1 },
      "a completion during floor computation cannot replace the saved eligible tail",
    )
    equal(
      (await completed.domain.view(SESSION, { presented: false })).commits.at(-1)?.authorSeq,
      1,
      "the floor pins U even after A completes",
    )
    const invalid = createFake(
      all.filter((row) => ["msg_user", "msg_note_step", "msg_note_tail"].includes(row.message.id)),
      { sessionID: SESSION },
    )
    await invalid.domain.register({
      ...owner.registration,
      hooks: {
        ...owner.registration.hooks,
        floor: () => ({
          commit: {
            base: invalid.drive.snapshot().revision,
            records: [{ kind: "carrier", id: "bad-tail", anchor: id("msg_user"), text: "must refuse" }],
          },
        }),
      },
    })
    await invalid.drive.enroll(facts())
    for (const tail of ["msg_note_step", "msg_note_tail"]) {
      const tailSeq = all.find((row) => row.message.id === tail)!.seq
      const before = invalid.drive.snapshot()
      const result = await invalid.drive.floor({
        mode: "prepare",
        sessionID: SESSION,
        revision: before.revision,
        projected: 0,
        tailSeq,
      })
      match(
        result,
        {
          accepted: 0,
          results: [
            { ok: false, rejected: [{ code: "unknown-author" }, { code: "unknown-author", record: "bad-tail" }] },
          ],
        },
        "an explicitly ineligible saved tail is refused, never normalized into another author",
      )
      equal(invalid.drive.snapshot(), before, "an unfinished assistant or note cannot author a floor commit")
    }
    passed.push(
      "Q-AT note insertion advances only raw state; lean keys are bit-only and the floor preserves its saved author",
    )
  }
  {
    const selected = fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_note_prefix"].includes(row.message.id))
    const result = materialize(selected, { owner: "icm", seq: 200, eventID: "evt_qat_direct", model: facts().model })
    equal(
      result.copies.map((row) => marking(row.message)?.copyOf),
      [id("msg_user"), id("msg_text")],
      "the pure handover copy boundary excludes notes even without a presenting loader",
    )
    equal(
      selected.some((row) => shared.userOnly(row.message)),
      true,
      "copy exclusion leaves original raw note input intact",
    )
    const reverting = createFake(
      fixtureRows().filter((row) =>
        ["msg_user", "msg_text", "msg_note_prefix", "msg_note_gap", "msg_between"].includes(row.message.id),
      ),
      { sessionID: SESSION },
    )
    await reverting.drive.revert(reverting.drive.snapshot().rows.find((row) => row.message.id === "msg_note_gap")!.seq)
    equal(
      reverting.drive.snapshot().rows.map((row) => row.message.id),
      [id("msg_user"), id("msg_text"), id("msg_note_prefix")],
      "the inclusive revert deletes later notes but retains earlier receipts",
    )
    equal(
      reverting.drive.snapshot().rows.filter((row) => shared.userOnly(row.message)).length,
      1,
      "the surviving earlier note retains its mark",
    )
    const all = fixtureRows()
    const kickoff = all.find((row) => row.message.id === "msg_goal_first")!
    const newest = all.find((row) => row.message.id === "msg_goal_new")!
    const original = all.find((row) => row.message.id === "msg_note_import_before")!
    const note = {
      ...original,
      message: {
        ...original.message,
        metadata: { ...original.message.metadata, source: "goal", goalID: kickoff.message.metadata?.goalID },
      },
    }
    const target = [kickoff, newest, note]
    const expected = [kickoff.message.id, newest.message.id].sort()
    equal(
      goals(target)
        .map((row) => row.id)
        .sort(),
      expected,
      "notes are excluded before goal extrema selection",
    )
    equal([...keepOnly(target)].sort(), expected, "a marked synthetic does not acquire a keep-only goal role")
    equal(
      [
        ...keepOnly(target, [
          ...goals(target),
          { id: note.message.id, seq: note.seq, goalID: String(kickoff.message.metadata?.goalID) },
        ]),
      ].sort(),
      expected,
      "known decoded notes cannot enter an otherwise correct provided goal projection",
    )
    passed.push("Q-AT pure handover materialization excludes receipts while raw lifecycle storage retains them")
  }
  passed.push(...(await runNoticeContracts(fakeAdapter())))
  passed.push(...(await runTakeoverFixtures()))
  {
    const selected = {
      seq: 1,
      message: decodeRow({ id: "msg_cp124_time", type: "user", text: "input", time: { created: 10000 } }),
    }
    const host = createFake([selected], { sessionID: SESSION })
    const receipt = await host.asPlugin().synthetic({
      sessionID: SESSION,
      text: "notice",
      metadata: { stored_notice: { producer: "fixture", key: "time", kind: "event" } },
    })
    equal(receipt.time.created > 10000, true, "CP124 admission follows the fixture's existing tail time, not its seq")
    host.drive.deliverStepBoundary()
    const stored = host.drive.snapshot().rows.at(-1)!
    equal(stored.message.id, receipt.id, "CP124 timestamp sample was delivered")
    equal(
      Schema.encodeSync(MessageSchema.Info)(stored.message).time.created > receipt.time.created,
      true,
      "CP124 delivery uses a later encoded time without changing the caller's receipt",
    )
    passed.push("CP124 fake time follows scaled fixture rows and admission")
  }
  {
    const host = createFake(rows, { sessionID: SESSION })
    const written = await host.asPlugin({ pluginID: "fixture", source: "fixture-install" }).synthetic({
      sessionID: SESSION,
      text: "parent only",
      metadata: { stored_notice: { producer: "fixture", key: "fork", kind: "event" } },
    })
    host.drive.stageRevert(rows.at(-1)!.seq)
    const child = host.drive.fork({
      sessionID: "ses_notice_fork" as typeof SESSION,
      eventID: "evt_notice_fork",
      through: rows.at(-1)!.seq,
    })
    equal(child.snapshot.noticeInbox, undefined, "CP124 fork copies no inbox, writer or staged undo")
    equal(
      host.drive.pendingSynthetics().map((item) => item.id),
      [written.id],
      "CP124 fork preserves its parent's waiting receipt",
    )
    passed.push("CP124 fork excludes waiting synthetics and writer state")
  }
  return passed
}
