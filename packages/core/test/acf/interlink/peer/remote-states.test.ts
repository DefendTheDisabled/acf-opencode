// ACF: CP-ocp-113 slice 7 (CP 2.8, 2.15, 3.2, 10.2; K 2.8.0; C-1, 8.10). The remote paths by K's state through the
// real tools: a call carrying `service` while `publishing` and the same Location's call once `linked` (K-FI-NH11 (f),
// (g)); an ask that spans a `dispatch-off` (NH11 (j), A side); the holder's settlement recorded `owed` while the links
// are off, beside explicit routing refused (K-T-SITES, plugin side); T-17's linked part and PREDECODE's native
// unknown-ID control; the production graph's seams (K-T-SEAMS); and N's observation text kept out of K's words
// (K-T-OBSERVATION-TEXT). One discriminating pair per condition. Synthetic IDs only.
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AcfInterlinkPlugin } from "@opencode/core/acf/interlink/plugin"
import type { ActiveNetwork } from "@opencode/core/acf/interlink/contract"
import type { LocalPeerEvent } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Database } from "@opencode/core/database/database"
import { allow, asked, call, configuration, enabled, location, party, reply, text, withDir } from "../harness"
import { peerRow, receipt, scope } from "./harness"
import { A } from "./receive.fixtures"
import { REMOTE, doubles, home, linkedUp, outbox } from "./remote.fixtures"

// ---- K-FI-NH11 (f), (g): while `publishing`, then `linked`, on one Location ------------------------------------
const held = Deferred.makeUnsafe<void>()
const publishing = doubles()
const slow: ActiveNetwork = {
  ...publishing.network,
  openDispatch: (publish) => publish().pipe(Effect.andThen(Deferred.await(held)), Effect.as({ type: "open" } as const)),
}
home(slow).live(
  "K-FI-NH11 (g), (f) pair: during `publishing` a call carrying `service` is refused, still starting, with nothing written; once `linked` the same Location's call routes",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const resuming = yield* linkedUp.pipe(Effect.forkChild)
        for (let attempt = 0; attempt < 400 && (yield* service.peerState).readiness !== "publishing"; attempt++)
          yield* Effect.sleep("5 millis")
        expect((yield* service.peerState).readiness).toBe("publishing")
        const a = yield* party(yield* location(dir), "principal")
        const early = text(yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "x" }))
        expect(early).toContain("still starting")
        expect(yield* outbox).toHaveLength(0)
        expect(publishing.log.lookups).toBe(0)
        Deferred.doneUnsafe(held, Exit.void)
        expect(yield* Fiber.join(resuming)).toBe("linked")
        yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "now" })
        expect(yield* outbox).toHaveLength(1)
        expect(publishing.log.delivered).toHaveLength(1)
      }),
    ),
)

// ---- N's events, captured so a test can end the link ---------------------------------------------------------
const eventful = () => {
  const made = doubles()
  const sinks: ((event: LocalPeerEvent) => void)[] = []
  const network: ActiveNetwork = {
    ...made.network,
    subscribe: (handler) => {
      sinks.push(handler)
      return () => {}
    },
  }
  const off = (observation: string) =>
    Effect.sync(() => {
      for (const sink of sinks)
        sink({ type: "dispatch-off", failure: { cause: "listener", observation, since: Date.now() } } as LocalPeerEvent)
    })
  return { ...made, network, off }
}

const asking = eventful()
home(asking.network).live(
  "K-FI-NH11 (j), A side: an explicit send whose ask spans a `dispatch-off` is refused at the outbox insert with the links' cause; nothing is written or sent",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const where = yield* location(dir, {
          ...configuration,
          agents: {
            ...configuration.agents,
            principal: {
              ...configuration.agents.principal,
              permissions: [...allow, { action: "interlink", resource: "principal", effect: "ask" }],
            },
          },
        })
        const a = yield* party(where, "principal")
        const sending = yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "x" }).pipe(
          Effect.forkChild,
        )
        const ask = yield* asked(a.scoped, "interlink")
        yield* asking.off("listener lost (fixture)")
        expect((yield* (yield* AcfInterlink.Service).peerState).readiness).toBe("links-off")
        yield* reply(a.scoped, ask.id, "once")
        const refused = text(yield* Fiber.join(sending))
        expect(refused).toContain("went off while this request was waiting (since")
        expect(refused).toContain("listener lost (fixture)")
        expect(yield* outbox).toHaveLength(0)
        expect(asking.log.delivered).toHaveLength(0)
      }),
    ),
)

// ---- K-T-SITES, plugin side: settlements recorded `owed` while the links are off ------------------------------
const sites = eventful()
const HELD = "msg_000000000000FixtureSite01"
home(sites.network).live(
  "K-T-SITES pair (plugin side): with the links off, the holder's return on a peer task on a verified scope is recorded `owed`; explicit routing is refused with nothing written",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        yield* sites.off("listener lost (fixture)")
        const where = yield* location(dir)
        const b = yield* party(where, "principal")
        const db = (yield* Database.Service).db
        const base = { db } as never
        yield* scope(base)
        yield* peerRow(base, { id: HELD, kind: "task", recipient: b.session.id, admitted: "read" })
        yield* receipt(base, { id: HELD, kind: "task", decision: "accepted", sessionID: b.session.id })
        // The confusable side first: an explicit remote send is refused by K's state; nothing is written.
        const routed = text(
          yield* call(b, "interlink", { kind: "message", sessionID: REMOTE, service: A, prompt: "x" }),
        )
        expect(routed).toContain("are off since")
        expect(yield* outbox).toHaveLength(0)
        // The holder's return is committed work: written `owed`, sent once `linked`; no attempt is made now.
        const returned = text(yield* call(b, "interlink", { kind: "return", task: HELD, prompt: "done" }))
        expect(returned).not.toContain("are off since")
        const rows = yield* outbox
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ kind: "return", task: HELD, delivery: "owed", attempts: 0 })
        expect(sites.log.delivered).toHaveLength(0)
      }),
    ),
)

// ---- K-T-T17 (c) and PREDECODE's native unknown-ID control, on a linked home ----------------------------------
const definitions = (from: {
  registry: { list: () => Effect.Effect<readonly { id: string; description?: string; input: unknown }[]> }
}) => from.registry.list()
const linked = doubles()
home(linked.network).live(
  "K-T-T17 (c): linked, `interlink` and `session_status` gain exactly the remote text and fields, `interlink_parent` is unchanged; PREDECODE's control: a native unknown ID still reaches native's own report",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const a = yield* party(yield* location(dir), "principal")
        const tools = yield* definitions(a)
        const of = (id: string) => tools.find((tool) => tool.id === id)
        expect(of("interlink")?.input).toBe(AcfInterlinkPlugin.RemoteInput)
        expect(of("interlink")?.description).toContain(InterlinkText.remoteParagraph)
        expect(of("session_status")?.input).toBe(AcfInterlinkPlugin.RemoteStatusInput)
        expect(of("session_status")?.description).toContain(InterlinkText.status.remote.peers)
        expect(of("interlink_parent")?.input).toBe(AcfInterlinkPlugin.ParentInput)
        expect(of("interlink_parent")?.description).not.toContain(InterlinkText.remoteParagraph)
        // A bare ID that exists nowhere: native's own report, with no guard or remote wording.
        const unknown = text(
          yield* call(a, "session_status", { mode: "session", sessionIDs: ["ses_000000000000FixtureNone001"] }),
        )
        expect(unknown).toContain("ses_000000000000FixtureNone001")
        expect(unknown).not.toContain("Nothing was read")
        expect(unknown).not.toContain("not joined")
        expect(linked.log.reads).toHaveLength(0)
      }),
    ),
)

enabled.live("K-T-T17 (a), the control: never joined, the descriptions carry no remote text", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const a = yield* party(yield* location(dir), "principal")
      const tools = yield* definitions(a)
      expect(tools.find((tool) => tool.id === "interlink")?.description).not.toContain(InterlinkText.remoteParagraph)
      expect(tools.find((tool) => tool.id === "session_status")?.description).not.toContain(
        InterlinkText.status.remote.peers,
      )
      // Pinned exactly (the co-owner's C29 SHOULD): today's descriptions, byte for byte.
      expect(tools.find((tool) => tool.id === "interlink")?.description).toBe(InterlinkText.description)
      expect(tools.find((tool) => tool.id === "session_status")?.description).toBe(InterlinkText.status.description)
    }),
  ),
)

// ---- K-T-SEAMS, the production graph ------------------------------------------------------------------------
enabled.live(
  "K-T-SEAMS (graph): the service as the harness's production graph constructs it exposes no test port or cut",
  () =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const names: string[] = []
      const walk = (value: unknown, depth: number) => {
        if (depth > 3 || value === null || typeof value !== "object") return
        for (const [key, child] of Object.entries(value)) {
          names.push(key)
          walk(child, depth + 1)
        }
      }
      walk(service, 0)
      expect(names.length).toBeGreaterThan(10)
      expect(names.filter((name) => /^(test|cut|cuts|kernel)$/.test(name))).toEqual([])
    }),
)

// ---- K-T-OBSERVATION-TEXT ---------------------------------------------------------------------------------
test("K-T-OBSERVATION-TEXT pair: N's text never reaches a tool result; the other service's kernel's own text does", () => {
  const row = { id: "msg_fixture", kind: "task", expires_at: 0, first_sent_at: 0, last_attempt_at: 0 }
  const asleep = "the other home is asleep (fixture)"
  const network = { serviceID: "srv_fixture", component: "network" }
  const kernel = { serviceID: "srv_fixture", component: "interlink" }
  for (const type of ["deferred", "blocked", "notSent", "unknown", "reserved", "ended"]) {
    const result = InterlinkText.peer.sent(row, "workstation:daily", { type, observation: asleep, decidedBy: network })
    expect(result).not.toContain(asleep)
    expect(InterlinkText.peer.observed({ type, observation: asleep, decidedBy: network })).not.toContain(asleep)
  }
  // The confusable side: B's kernel's deferral is K's wording there, and is shown.
  const own = "loading project fixture; nothing was decided yet, retry"
  expect(
    InterlinkText.peer.sent(row, "workstation:daily", { type: "deferred", observation: own, decidedBy: kernel }),
  ).toContain(own)
  expect(InterlinkText.peer.observed({ type: "deferred", observation: own, decidedBy: kernel })).toBe(own)
  // In `peers` detail N's text is shown, labelled.
  const item = InterlinkText.peer.status.item(
    {
      ...row,
      peer_session: null,
      delivery: "owed",
      in_flight: null,
      last_observation: { observation: asleep },
    } as never,
    "workstation:daily",
  )
  expect(item).toContain(`the link's last diagnostic: ${asleep}`)
})
