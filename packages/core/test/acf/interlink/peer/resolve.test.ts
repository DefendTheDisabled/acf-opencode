// ACF: CP-ocp-113 slice 7 (K 3.1 step 2; the lead's decision on revision 8.5): what a call's `service` names, through
// N's real `Provider.resolve` over N-02's two-home store. A label resolves only through N, whose normalization K never
// repeats; a `srv_` ID or a reference never reaches `resolve`; zero or several matches refuse and K never chooses;
// the own home routes locally. Synthetic store fixture only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../../fixture/tmpdir"
import type { ServiceID } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkNetworkFormat } from "@opencode/core/acf/interlink/network/format"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { address, attach, candidate, publish, storeFixture, type StoreFixture } from "../network/store.fixtures"
import { parts, routes } from "./harness"

/** N's real store with two homes of one host, closed at the end. */
const store = Effect.gen(function* () {
  const root = yield* tmpdirScoped("k-resolve-").pipe(Effect.orDie)
  return yield* Effect.acquireRelease(
    Effect.promise(() => storeFixture(root.path)),
    (f) => Effect.sync(() => f.vault.close()),
  )
})

/** Home labels for both homes, published before attach (N seeds its label view at attach). */
const named = (f: StoreFixture, a: string, b: string) => {
  const records = [address(f, f.a, "1", 43201, a), address(f, f.b, "1", 43202, b)]
  publish(
    f,
    candidate(f, (profile) => ({
      ...profile,
      records: { ...profile.records, ...Object.fromEntries(records.map((record) => [record.id, record])) },
      addresses: { [f.a.serviceID]: records[0].id, [f.b.serviceID]: records[1].id },
      issuedHashes: [...profile.issuedHashes, ...records.map((record) => record.id)],
    })),
  )
}

/** K's tool part as home A, with N's real `resolve` behind a recorder of what K passed it. */
const homeA = (f: StoreFixture) =>
  Effect.gen(function* () {
    const provider = attach(f)
    const asked: string[] = []
    const made = yield* parts("linked", {
      fact: provider.fact,
      validity: provider.validity,
      surface: {
        resolve: (label, context) => {
          asked.push(label)
          return provider.resolve(label, context)
        },
      },
    })
    return { made, asked }
  })

const refusal = (effect: Effect.Effect<unknown, { readonly message: string }>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  )

routes.live(
  "8.5 on N's real store: a label resolves only through N (the confusable form matches only by N's normalization), and the result is the ServiceID with its reference",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const { made, asked } = yield* homeA(f)
      const reference = InterlinkNetworkFormat.formatReference({
        kind: "service",
        serviceID: f.b.serviceID,
        contextID: f.context,
      })
      const exact = yield* made.tool.address({ service: "Fixture device:Fixture B" })
      expect(exact).toMatchObject({
        type: "remote",
        service: f.b.serviceID,
        label: "Fixture device:Fixture B",
        reference,
      })
      // Confusable: the same name in another case matches only because N normalizes; K passed it as written.
      const folded = yield* made.tool.address({ service: "fixture device:fixture b" })
      expect(folded).toMatchObject({ type: "remote", service: f.b.serviceID, reference })
      expect(asked).toEqual(["Fixture device:Fixture B", "fixture device:fixture b"])
      // The own home is among N's matches, and routes locally.
      expect(yield* made.tool.address({ service: "Fixture device:Fixture A" })).toEqual({ type: "local" })
      // A `srv_` ID and a reference never reach `resolve`.
      const before = asked.length
      expect(yield* made.tool.address({ service: f.b.serviceID })).toMatchObject({ service: f.b.serviceID })
      expect(yield* made.tool.address({ service: reference })).toMatchObject({ service: f.b.serviceID })
      expect(asked).toHaveLength(before)
    }),
)

routes.live("8.5 on N's real store: zero matches and two matches refuse, and K never chooses among several", () =>
  Effect.gen(function* () {
    const f = yield* store
    // N's own ambiguity: two homes whose labels fold to one name.
    named(f, "home", "Home")
    const { made } = yield* homeA(f)
    const none = yield* refusal(made.tool.address({ service: "Fixture device:missing" }))
    expect(none).toBe(InterlinkText.peer.address.noService("Fixture device:missing"))
    expect(none).toContain("A colon inside a name is written %3A.")
    const several = yield* refusal(made.tool.address({ service: "fixture device:HOME" }))
    for (const service of [f.a.serviceID, f.b.serviceID] as ServiceID[])
      expect(several).toContain(
        InterlinkNetworkFormat.formatReference({ kind: "service", serviceID: service, contextID: f.context }),
      )
    expect(several).toContain("names 2 services")
  }),
)

routes.live(
  "CP-114 on N's real store: a home label alone reaches the home its full label names; an unknown one still refuses",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      const { made, asked } = yield* homeA(f)
      const reference = InterlinkNetworkFormat.formatReference({
        kind: "service",
        serviceID: f.b.serviceID,
        contextID: f.context,
      })
      // Valid but different: the label alone and the full label reach the same home; the own home routes locally.
      const bare = yield* made.tool.address({ service: "Fixture B" })
      expect(bare).toMatchObject({ type: "remote", service: f.b.serviceID, reference })
      const full = yield* made.tool.address({ service: "Fixture device:Fixture B" })
      expect(full).toMatchObject({ type: "remote", service: f.b.serviceID, reference })
      expect(yield* made.tool.address({ service: "Fixture A" })).toEqual({ type: "local" })
      expect(asked).toEqual(["Fixture B", "Fixture device:Fixture B", "Fixture A"])
      // Invalid: an unknown home label still refuses, naming it.
      expect(yield* refusal(made.tool.address({ service: "missing" }))).toBe(
        InterlinkText.peer.address.noService("missing"),
      )
    }),
)

routes.live(
  "CP-114 on N's real store: a home label spelled like another home's service ID is reached by its full label; alone, that spelling is still the ID",
  () =>
    Effect.gen(function* () {
      const f = yield* store
      // Home B's label is exactly home A's ServiceID.
      named(f, "Fixture A", f.a.serviceID)
      const { made, asked } = yield* homeA(f)
      const reference = InterlinkNetworkFormat.formatReference({
        kind: "service",
        serviceID: f.b.serviceID,
        contextID: f.context,
      })
      // Valid: the full label names home B, whose label it is.
      const full = yield* made.tool.address({ service: `Fixture device:${f.a.serviceID}` })
      expect(full).toMatchObject({ type: "remote", service: f.b.serviceID, reference })
      // Valid but different: the same spelling alone is home A's exact ID, which comes before any label. It names home
      // A (the caller, so local) and never reaches N's label lookup.
      const before = asked.length
      expect(yield* made.tool.address({ service: f.a.serviceID })).toEqual({ type: "local" })
      expect(asked).toHaveLength(before)
    }),
)

routes.live("CP-114 on N's real store: a home label alone that names two homes still refuses and lists both", () =>
  Effect.gen(function* () {
    const f = yield* store
    named(f, "home", "Home")
    const { made } = yield* homeA(f)
    const several = yield* refusal(made.tool.address({ service: "HOME" }))
    for (const service of [f.a.serviceID, f.b.serviceID] as ServiceID[])
      expect(several).toContain(
        InterlinkNetworkFormat.formatReference({ kind: "service", serviceID: service, contextID: f.context }),
      )
    expect(several).toContain("names 2 services")
  }),
)
