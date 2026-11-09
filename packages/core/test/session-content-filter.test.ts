import { describe, expect, test } from "bun:test"
import { SessionContentFilter as CF } from "../src/session/content-filter"
import { SessionRecentText } from "../src/session/recent-text"
import type { SessionMessage } from "../src/session/message"

// CP-ocp-053 §3.5: the fold, the count and the texts, as pure functions over projected rows.

const M = { providerID: "anthropic", id: "opus-5-5" }
const F = { providerID: "anthropic", id: "opus-5" }
const plan = { fallback: F, repeat: 4, windowMs: 600_000 }
const retryOnly = { repeat: 4, windowMs: 600_000 }

let seq = 0
const row = (fields: Partial<CF.Row> & { type: string }): CF.Row => ({
  seq: ++seq,
  id: `r${seq}`,
  created: 0,
  ...fields,
})
const user = (metadata?: Record<string, unknown>) => row({ type: "user", metadata })
const blocked = (at: number, model = M) =>
  row({ type: "assistant", model, finish: "content-filter", created: at, completed: at })
const through = (at: number, model = M) => row({ type: "assistant", model, finish: "stop", created: at, completed: at })
const record = (action: "retry" | "switch", basis: number | null = null) =>
  row({
    type: "synthetic",
    metadata: {
      content_filter: { action, selected: M, basis },
      stored_notice: { producer: "opencode", key: `content-filter:${seq}`, kind: "event" },
    },
  })
const selected = (model: { providerID: string; id: string }, previous?: { providerID: string; id: string }) =>
  row({ type: "model-switched", model, previous })

const fold = (rows: CF.Row[], child = false) => CF.episode({ rows, child, selected: M, apiID: "claude-opus-5-5" })
const decide = (rows: CF.Row[], options: { child?: boolean; now?: number; plan?: CF.Configured } = {}) =>
  CF.decide({
    rows,
    child: options.child ?? false,
    selected: M,
    apiID: "claude-opus-5-5",
    plan: options.plan ?? plan,
    now: options.now ?? 0,
  })

test("Q-AT imported ignored-only switch metadata remains authoritative under the user-only mark", () => {
  const legacy: CF.Legacy = {
    version: 1,
    model: M,
    ordinary: false,
    returnable: false,
    selection: false,
    taskSelection: false,
    action: "switch",
  }
  const marked = row({ type: "synthetic", metadata: { acf: { userOnly: true }, [CF.LEGACY_KEY]: legacy } })
  const plain = { ...marked, metadata: { [CF.LEGACY_KEY]: legacy } }
  expect(fold([marked])).toMatchObject({ switches: 1, phase: "first", serving: true })
  expect(fold([marked])).toMatchObject(fold([plain]))
  expect(legacy.returnable).toBe(false)
  const receipt = row({ type: "synthetic", metadata: { acf: { userOnly: true } } })
  expect(fold([receipt])).toMatchObject({ switches: 0, phase: "none" })
  expect(fold([marked, receipt])).toMatchObject({ switches: 1, phase: "first", serving: true })
  expect(fold([marked, row({ type: "synthetic", metadata: { source: "subagent" } })])).toMatchObject({
    phase: "returned",
  })
})

describe("content-filter configuration", () => {
  test("pairs, retry-only entries and defaults", () => {
    const setting = { models: { "anthropic/opus-5-5": "anthropic/opus-5" }, retry_only: ["anthropic/sonnet-5-5"] }
    expect(CF.configured(setting, M)).toEqual({ fallback: F, repeat: 4, windowMs: 600_000 })
    expect(CF.configured(setting, { providerID: "anthropic", id: "sonnet-5-5" })).toEqual(retryOnly)
    expect(CF.configured(setting, { providerID: "openai", id: "gpt" })).toBeUndefined()
    expect(CF.configured(undefined, M)).toBeUndefined()
    expect(CF.configured({ models: { "anthropic/opus-5-5": "no-slash" } }, M)).toBeUndefined()
    expect(CF.configured({ ...setting, repeat: 1, window_seconds: 5 }, M)).toEqual({
      fallback: F,
      repeat: 1,
      windowMs: 5_000,
    })
  })
})

describe("content-filter fold (CP-049 C-1)", () => {
  test("R-1: three retries, the fourth counted refusal switches", () => {
    const rows = [user(), blocked(1), record("retry"), blocked(2), record("retry"), blocked(3), record("retry")]
    expect(decide(rows.slice(0, 1))).toMatchObject({ action: "retry", count: 1, repeat: 4 })
    expect(decide(rows)).toMatchObject({ action: "switch", count: 4, stays: false })
    expect(decide([user(), blocked(1), record("retry")], { plan: { ...plan, repeat: 1 } })).toMatchObject({
      action: "switch",
      count: 2,
    })
  })

  test("R-2: after a first switch and a real prompt, two retries then a sticky switch", () => {
    const rows = [user(), record("switch"), user()]
    expect(fold(rows)).toMatchObject({ phase: "returned", serving: false, switches: 1 })
    expect(decide(rows)).toMatchObject({ action: "retry", count: 1, repeat: 3 })
    const later = [...rows, blocked(1), record("retry"), blocked(2), record("retry")]
    expect(decide(later)).toMatchObject({ action: "switch", count: 3, stays: true })
    const sticky = [...later, record("switch"), user(), user()]
    expect(fold(sticky)).toMatchObject({ phase: "sticky", serving: true })
  })

  test("R-2 negative: a first switch serves until the next real prompt", () => {
    expect(fold([user(), record("switch")])).toMatchObject({ phase: "first", serving: true })
    // Host synthetics and notices do not return it (R-20).
    const notice = row({
      type: "synthetic",
      metadata: { stored_notice: { producer: "sams", key: "start:1", kind: "context" } },
    })
    const plan_ = row({ type: "synthetic", metadata: {} })
    expect(fold([user(), record("switch"), notice, plan_])).toMatchObject({ phase: "first", serving: true })
  })

  test("R-20: returnable rows", () => {
    const sources = ["subagent", "shell", "background"].map((source) =>
      fold([user(), record("switch"), row({ type: "synthetic", metadata: { source } })]),
    )
    expect(sources.map((item) => item.phase)).toEqual(["returned", "returned", "returned"])
    expect(fold([user(), record("switch"), row({ type: "skill" })]).phase).toBe("returned")
    expect(fold([user(), record("switch"), row({ type: "shell" })]).phase).toBe("returned")
    expect(fold([user(), record("switch"), row({ type: "shell", metadata: { background: true } })]).phase).toBe("first")
    expect(fold([user(), record("switch"), row({ type: "system" })]).phase).toBe("first")
  })

  test("R-3: the window and the through rule", () => {
    // Two refusals more than 600 s apart, with no success between, still count.
    expect(decide([user(), blocked(0), record("retry")], { now: 700_000 })).toMatchObject({ count: 2 })
    // A primary success between them, and more than 600 s: the earlier refusal no longer counts.
    expect(decide([user(), blocked(0), record("retry"), through(1)], { now: 700_000 })).toMatchObject({ count: 1 })
    // Exactly 600 s still counts.
    expect(decide([user(), blocked(0), record("retry"), through(1)], { now: 600_000 })).toMatchObject({ count: 2 })
  })

  test("R-4: a root's same-model selection ends a sticky phase; another model's or a variant's does not", () => {
    const sticky = [user(), record("switch"), user(), record("switch")]
    const pick = (value: unknown) => user({ content_filter_selection: value })
    expect(fold([...sticky, pick({ providerID: M.providerID, modelID: M.id })])).toMatchObject({ phase: "none" })
    expect(fold([...sticky, pick({ providerID: F.providerID, modelID: F.id })])).toMatchObject({ phase: "sticky" })
    expect(fold([...sticky, user()])).toMatchObject({ phase: "sticky" })
  })

  test("R-7: a child stays on its fallback until its caller selects explicitly", () => {
    const child = [user(), record("switch"), user()]
    expect(fold(child, true)).toMatchObject({ phase: "child", serving: true })
    expect(fold([...child, user({ task_model_selection: true })], true)).toMatchObject({ phase: "none" })
    expect(decide([user(), blocked(1), record("retry")], { child: true }).repeat).toBe(4)
  })

  test("R-17: min(repeat, 3) after a return; a child's threshold is never reduced", () => {
    const returned = [user(), record("switch"), user()]
    expect(decide(returned, { plan: { ...plan, repeat: 2 } }).repeat).toBe(2)
    expect(decide(returned, { plan: { ...plan, repeat: 6 } }).repeat).toBe(3)
    expect(decide(returned, { child: true, plan: { ...plan, repeat: 6 } }).repeat).toBe(6)
    expect(decide(returned, { plan: retryOnly }).repeat).toBe(4)
  })

  test("R-18: a model detour floors the count and ends a sticky phase; a variant change does not", () => {
    // Rows are built in seq order: the count compares seq.
    const sticky = [user(), record("switch"), user(), record("switch")]
    sticky.push(selected(F, M))
    expect(fold(sticky)).toMatchObject({ phase: "none" })
    const detour = [user(), blocked(1), record("retry")]
    detour.push(selected(F, M), selected(M, F))
    expect(decide(detour)).toMatchObject({ count: 1 })
    const variant = [user(), blocked(1), record("retry")]
    variant.push(selected(M, M))
    expect(decide(variant)).toMatchObject({ count: 2 })
  })

  test("R-25: a switch record decided under an earlier selection carries no phase", () => {
    const rows = [user()]
    const away = selected(F, M)
    const back = selected(M, F)
    rows.push(away, back)
    // The record names basis null, but selections landed before it: it is void.
    expect(fold([...rows, record("switch", null)])).toMatchObject({ switches: 0, phase: "none" })
    // Named under the latest selection: it counts.
    expect(fold([...rows, record("switch", back.seq)])).toMatchObject({ switches: 1, phase: "first" })
    // A variant-only row in between does not void it.
    expect(fold([...rows, selected(M, M), record("switch", back.seq)])).toMatchObject({ switches: 1 })
    // The decision names the latest model-changing selection as its basis.
    expect(decide(rows).basis).toBe(back.seq)
  })

  test("R-19: a copied fork keeps seq, so its switches still count", () => {
    const rows = [user()]
    const back = (rows.push(selected(F, M)), selected(M, F))
    rows.push(back, record("switch", back.seq), user(), record("switch", back.seq))
    const fork = rows.map((item) => ({ ...item, id: `fork-${item.id}` }))
    expect(fold(fork)).toMatchObject({ phase: "sticky" })
  })

  test("an ended retry-only refusal floors the count; its category text does not", () => {
    const ended = [user(), blocked(1)]
    ended.push(
      row({
        type: "assistant",
        model: M,
        finish: "content-filter",
        error: `${CF.BLOCKED}. claude-opus-5-5 ${CF.ENDED}: it was blocked 4 times and its automatic retries are used up. Assess how to proceed.`,
      }),
    )
    expect(decide(ended, { plan: retryOnly })).toMatchObject({ count: 1 })
    const quoted = [user(), blocked(1)]
    quoted.push(
      row({
        type: "assistant",
        model: M,
        finish: "content-filter",
        error: `${CF.BLOCKED}. Retrying automatically (1 of 3). Anthropic's explanation: claude-opus-5-5 ${CF.ENDED}`,
      }),
    )
    expect(decide(quoted, { plan: retryOnly })).toMatchObject({ count: 3 })
  })
})

describe("content-filter texts (byte-identical to v1)", () => {
  test("error text, notice and toasts", () => {
    expect(CF.errorText({})).toBe("The response was blocked by the provider's content filter")
    expect(CF.errorText({ action: CF.texts.retry(1, 4), category: "cyber", explanation: "a\nb" })).toBe(
      "The response was blocked by the provider's content filter. Retrying automatically (1 of 3). Category: cyber. Anthropic's explanation: a b",
    )
    expect(CF.notice("cyber")).toBe(
      "Anthropic's content filter blocked your last response (category: cyber), so it was discarded. Continue working, using your discretion to stay productive while avoiding further blocks.",
    )
    expect(CF.notice("not ok!", "claude-opus-5")).toBe(
      "Anthropic's content filter blocked your last response, so it was discarded. Continue working, using your discretion to stay productive while avoiding further blocks. This session will continue on claude-opus-5 until the user selects a model.",
    )
    expect(CF.texts.switched({ fallback: "f", stays: false, child: false })).toBe("Continuing this turn on f.")
    expect(CF.texts.switched({ fallback: "f", stays: true, child: false })).toBe(
      "Continuing this session on f until you select a model.",
    )
    expect(CF.texts.switched({ fallback: "f", stays: true, child: true })).toBe("Continuing this subagent on f.")
    expect(CF.texts.ended("m", 1)).toBe("m has no fallback model, so the turn ends. Assess how to proceed.")
    expect(CF.texts.fallback("f", "m")).toBe("f was already the fallback for m, so the turn ends.")
    expect(CF.toasts.switched("build", "m", "f", true)).toBe(
      "build: Anthropic's content filter blocked m. Continuing on f until you select a model.",
    )
  })
})

describe("refused content is never serialized again (R-14)", () => {
  const assistant = (finish: string | undefined, text: string, error?: string) =>
    ({
      type: "assistant",
      id: "msg_a",
      agent: "build",
      model: { providerID: "anthropic", id: "opus-5-5" },
      content: [
        { type: "text", text },
        { type: "reasoning", text: `${text} reasoning` },
      ],
      ...(finish === undefined ? {} : { finish }),
      ...(error === undefined ? {} : { error: { type: error, message: "failed" } }),
      time: { created: 0 },
    }) as unknown as SessionMessage.Info

  // Both stored forms of a refusal: the finish, and the typed error a stream fails with after text (finish `error`).
  test("a refusal is either the content-filter finish or the typed content-filter error", () => {
    expect(CF.refused(assistant("content-filter", "refused"))).toBe(true)
    expect(CF.refused(assistant("error", "refused", "provider.content-filter"))).toBe(true)
    expect(CF.refused(assistant(undefined, "refused", "provider.content-filter"))).toBe(true)
    // The typed error decides with any finish (review F3): the contract is not tied to finish `error`.
    expect(CF.refused(assistant("stop", "refused", "provider.content-filter"))).toBe(true)
    expect(SessionRecentText.messageToText(assistant("error", "refused", "provider.content-filter"))).toBe("")
    expect(CF.refused(assistant("error", "kept", "provider.internal"))).toBe(false)
    expect(CF.refused(assistant("error", "kept", "provider.transport"))).toBe(false)
    expect(CF.refused(assistant("stop", "kept"))).toBe(false)
    expect(
      CF.refused({ type: "user", error: { type: "provider.content-filter" } } as unknown as SessionMessage.Info),
    ).toBe(false)
  })

  test("the kept-text serializer leaves a refused assistant out", () => {
    expect(SessionRecentText.messageToText(assistant("content-filter", "refused"))).toBe("")
    expect(CF.refused(assistant("content-filter", "refused"))).toBe(true)
  })

  test("every other assistant is serialized as before, an errored one included", () => {
    // Upstream v2.1.4 (#58015) leaves reasoning out of the recent text for every assistant.
    expect(SessionRecentText.messageToText(assistant("error", "kept"))).toBe("[Assistant]: kept")
    expect(SessionRecentText.messageToText(assistant(undefined, "open"))).toContain("[Assistant]: open")
  })
})
