// ACF delegation governance (CP-ocp-055 §3.3): the profile resolution matrix P1–P7a, each row with a control that
// must produce the opposite outcome. End-to-end paths are in acf-delegation.test.ts.
import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { DelegationProfile } from "@opencode/core/acf/delegation/profile"
import { DelegationText } from "@opencode/core/acf/delegation/text"

const ref = (input: string) => Model.Ref.parse(input)
const target = {
  id: "profiled",
  profiles: [
    { alias: "one", model: ref("test/child") },
    { alias: "two", model: ref("test/override#fast") },
    { alias: "far", model: ref("other/remote") },
  ],
}
const aliases = ["one", "two", "far"]
const record = (alias: string, model: string): DelegationProfile.Record => ({
  version: 1,
  alias,
  model: ref(model),
  agent: "profiled",
  parentID: "ses_parent",
  selectedAt: 1,
  lastExplicitAt: 1,
})
const child = (input: { model?: string; running?: boolean; stored?: DelegationProfile.Stored; bound?: boolean }) => ({
  id: "ses_child",
  model: input.model === undefined ? undefined : ref(input.model),
  running: input.running ?? false,
  stored: input.stored ?? { type: "absent" },
  bound: input.bound ?? input.stored?.type === "record",
})
const stored = (alias: string, model: string): DelegationProfile.Stored => ({
  type: "record",
  record: record(alias, model),
})
const refuse = (message: string) => ({ type: "refuse" as const, message })

describe("DelegationProfile.resolve", () => {
  test("P1 new child: first profile by default, a named one, an unlisted one refused", () => {
    expect(DelegationProfile.resolve({ target })).toMatchObject({
      type: "select",
      alias: "one",
      pass: ref("test/child"),
      explicit: false,
    })
    expect(DelegationProfile.resolve({ target, named: "two" })).toMatchObject({
      alias: "two",
      pass: ref("test/override#fast"),
      explicit: true,
    })
    expect(DelegationProfile.resolve({ target, named: "TWO" })).toEqual(
      refuse(DelegationText.refusal.invalidAlias("TWO", "profiled", aliases)),
    )
    expect(DelegationProfile.resolve({ target, named: " one" })).toMatchObject({ type: "refuse" })
  })

  test("P3 idle child: omitted keeps or adopts the alias's current model; named same-provider switches", () => {
    // Unchanged config: no switch.
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/child", stored: stored("one", "test/child") }),
      }),
    ).toMatchObject({ type: "select", alias: "one", pass: undefined, explicit: false })
    // Control: the alias's configured model changed since the record → switch to it.
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/child#high", stored: stored("one", "test/child#high") }),
      }),
    ).toMatchObject({ type: "select", alias: "one", pass: ref("test/child"), model: ref("test/child") })
    // A stored absent variant equals the "default" variant Sessions read back.
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/child#default", stored: stored("one", "test/child") }),
      }),
    ).toMatchObject({ type: "select", pass: undefined })
    // Named, same provider: switches, explicit, carries the previous record.
    expect(
      DelegationProfile.resolve({
        target,
        named: "two",
        existing: child({ model: "test/child", stored: stored("one", "test/child") }),
      }),
    ).toMatchObject({
      type: "select",
      alias: "two",
      pass: ref("test/override#fast"),
      explicit: true,
      previous: { alias: "one" },
    })
    // Control: named, other provider → refused.
    expect(
      DelegationProfile.resolve({
        target,
        named: "far",
        existing: child({ model: "test/child", stored: stored("one", "test/child") }),
      }),
    ).toEqual(refuse(DelegationText.refusal.providerNamed("profiled", "far")))
  })

  test("drift: a model changed under the record is refused when omitted, repaired when named", () => {
    const existing = child({ model: "test/override#fast", stored: stored("one", "test/child") })
    expect(DelegationProfile.resolve({ target, existing })).toEqual(
      refuse(DelegationText.refusal.drift("profiled", "one")),
    )
    expect(DelegationProfile.resolve({ target, named: "one", existing })).toMatchObject({
      type: "select",
      alias: "one",
      pass: ref("test/child"),
    })
  })

  test("P4 removed alias: same-provider aliases named, or none on this provider", () => {
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/gone", stored: stored("gone", "test/gone") }),
      }),
    ).toEqual(refuse(DelegationText.refusal.removed("profiled", "gone", ["one", "two"])))
    expect(
      DelegationProfile.resolve({ target, existing: child({ model: "lost/x", stored: stored("gone", "lost/x") }) }),
    ).toEqual(refuse(DelegationText.refusal.removedNoProvider("profiled", "gone")))
    // Control: naming a listed same-provider alias rescues it.
    expect(
      DelegationProfile.resolve({
        target,
        named: "two",
        existing: child({ model: "test/gone", stored: stored("gone", "test/gone") }),
      }),
    ).toMatchObject({ type: "select", alias: "two" })
  })

  test("P5 the alias now points at another provider", () => {
    const moved = { ...target, profiles: [{ alias: "one", model: ref("other/remote") }, ...target.profiles.slice(1)] }
    expect(
      DelegationProfile.resolve({
        target: moved,
        existing: child({ model: "test/child", stored: stored("one", "test/child") }),
      }),
    ).toEqual(refuse(DelegationText.refusal.providerOmitted("profiled", "one")))
    // Control: the unmoved target adopts.
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/child", stored: stored("one", "test/child") }),
      }),
    ).toMatchObject({ type: "select" })
  })

  test("P6 running child: omitted keeps its model, named is refused, drift still refused", () => {
    const running = child({ model: "test/child", running: true, stored: stored("one", "test/child") })
    const kept = DelegationProfile.resolve({ target, existing: running })
    expect(kept).toMatchObject({ type: "select", alias: "one", model: ref("test/child") })
    expect(kept.type === "select" ? kept.pass : "refused").toBeUndefined()
    expect(DelegationProfile.resolve({ target, named: "one", existing: running })).toEqual(
      refuse(DelegationText.refusal.running("ses_child")),
    )
    // A running child is not switched even if its alias's configuration changed.
    const unchanged = DelegationProfile.resolve({
      target,
      existing: child({ model: "test/child#high", running: true, stored: stored("one", "test/child#high") }),
    })
    expect(unchanged).toMatchObject({ type: "select", model: ref("test/child#high") })
    expect(unchanged.type === "select" ? unchanged.pass : "refused").toBeUndefined()
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/override#fast", running: true, stored: stored("one", "test/child") }),
      }),
    ).toEqual(refuse(DelegationText.refusal.drift("profiled", "one")))
  })

  test("P7 no valid record: adopt exactly one matching profile, otherwise name one", () => {
    const adopted = DelegationProfile.resolve({ target, existing: child({ model: "test/override#fast" }) })
    expect(adopted).toMatchObject({ type: "select", alias: "two", explicit: false })
    expect(adopted.type === "select" ? adopted.pass : "refused").toBeUndefined()
    expect(DelegationProfile.resolve({ target, existing: child({ model: "test/parent" }) })).toEqual(
      refuse(DelegationText.refusal.unrecorded("profiled", aliases)),
    )
    const twice = { ...target, profiles: [...target.profiles, { alias: "copy", model: ref("test/child") }] }
    expect(DelegationProfile.resolve({ target: twice, existing: child({ model: "test/child" }) })).toMatchObject({
      type: "refuse",
    })
    // A record bound to another agent or parent counts as absent.
    expect(
      DelegationProfile.resolve({
        target,
        existing: child({ model: "test/override#fast", stored: stored("one", "test/child"), bound: false }),
      }),
    ).toMatchObject({ type: "select", alias: "two" })
    expect(
      DelegationProfile.resolve({ target, named: "one", existing: child({ model: "test/parent" }) }),
    ).toMatchObject({
      type: "select",
      alias: "one",
      explicit: true,
    })
  })

  test("P7a an undecodable record is refused, named or not", () => {
    for (const named of [undefined, "one"])
      expect(
        DelegationProfile.resolve({
          target,
          named,
          existing: child({ model: "test/child", stored: { type: "invalid" } }),
        }),
      ).toEqual(refuse(DelegationText.refusal.invalidRecord("profiled")))
  })

  test("a named profile is anchored to the recorded provider, not a live model switched elsewhere", () => {
    const moved = child({ model: "other/remote", stored: stored("one", "test/child") })
    // Rebinding to the live provider is refused; repair on the recorded provider is allowed.
    expect(DelegationProfile.resolve({ target, named: "far", existing: moved })).toEqual(
      refuse(DelegationText.refusal.providerNamed("profiled", "far")),
    )
    expect(DelegationProfile.resolve({ target, named: "one", existing: moved })).toMatchObject({
      type: "select",
      alias: "one",
      pass: ref("test/child"),
      explicit: true,
    })
    // Control: with no record, the live model is the anchor.
    const unrecorded = child({ model: "other/remote" })
    expect(DelegationProfile.resolve({ target, named: "far", existing: unrecorded })).toMatchObject({
      type: "select",
      alias: "far",
    })
    expect(DelegationProfile.resolve({ target, named: "one", existing: unrecorded })).toEqual(
      refuse(DelegationText.refusal.providerNamed("profiled", "one")),
    )
  })

  test("a child with profile history cannot resume once its target lists no profiles", () => {
    const empty = { id: "profiled", profiles: [] }
    const history = child({ model: "test/child", stored: stored("one", "test/child") })
    for (const named of [undefined, "one"])
      expect(DelegationProfile.resolve({ target: empty, named, existing: history })).toEqual(
        refuse(DelegationText.refusal.removedNoProvider("profiled", "one")),
      )
    expect(
      DelegationProfile.resolve({
        target: empty,
        existing: child({ model: "test/child", stored: { type: "invalid" } }),
      }),
    ).toEqual(refuse(DelegationText.refusal.invalidRecord("profiled")))
  })

  test("a running recorded child keeps its P6 supplement after its target's list is removed (confirmation C1)", () => {
    const empty = { id: "profiled", profiles: [] }
    const running = child({ model: "test/child", running: true, stored: stored("one", "test/child") })
    const kept = DelegationProfile.resolve({ target: empty, existing: running })
    expect(kept).toMatchObject({ type: "select", alias: "one", model: ref("test/child"), explicit: false })
    expect(kept.type === "select" ? kept.pass : "refused").toBeUndefined()
    expect(DelegationProfile.resolve({ target: empty, named: "one", existing: running })).toEqual(
      refuse(DelegationText.refusal.running("ses_child")),
    )
    expect(
      DelegationProfile.resolve({
        target: empty,
        existing: child({ model: "test/parent", running: true, stored: stored("one", "test/child") }),
      }),
    ).toEqual(refuse(DelegationText.refusal.drift("profiled", "one")))
    // Controls: an unbound record gives no history; an undecodable one is refused even while running.
    expect(
      DelegationProfile.resolve({
        target: empty,
        existing: child({ model: "test/child", running: true, stored: stored("one", "test/child"), bound: false }),
      }),
    ).toEqual(refuse(DelegationText.refusal.unprofiled("profiled")))
    expect(
      DelegationProfile.resolve({
        target: empty,
        existing: child({ model: "test/child", running: true, stored: { type: "invalid" } }),
      }),
    ).toEqual(refuse(DelegationText.refusal.invalidRecord("profiled")))
    // As in v1, a running recorded child refuses any named profile as running, listed or not.
    expect(DelegationProfile.resolve({ target, named: "nope", existing: running })).toEqual(
      refuse(DelegationText.refusal.running("ses_child")),
    )
  })

  test("format writes a default variant as no variant (confirmation C2)", () => {
    expect(DelegationProfile.format(ref("test/child#default"))).toBe("test/child")
    expect(DelegationProfile.format(ref("test/child"))).toBe("test/child")
    expect(DelegationProfile.format(ref("test/override#fast"))).toBe("test/override#fast")
  })

  test("bound requires the session's current agent and parent", () => {
    const value = record("one", "test/child")
    expect(DelegationProfile.bound(value, { agent: "profiled", parentID: "ses_parent" })).toBe(true)
    expect(DelegationProfile.bound(value, { agent: "other", parentID: "ses_parent" })).toBe(false)
    expect(DelegationProfile.bound(value, { agent: "profiled", parentID: "ses_other" })).toBe(false)
  })
})
