// CP-ocp-104 §2.1, slice B1: the server's origin stamp (InterlinkOrigin) and the command carrier. The HTTP handlers
// that use these are proved over a real server in server/test/interlink-origin.test.ts; here are the pure rules, the
// stamp decision, and the two configured-command callbacks forwarding an invocation's origin (no model run: the
// harness's execution only records wakes).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { InterlinkOrigin } from "../../../src/acf/interlink/origin"
import type { AcfInterlink } from "../../../src/acf/interlink/service"
import { Database } from "../../../src/database/database"
import { Session } from "../../../src/session"
import { SessionInboxTable } from "../../../src/session/sql"
import { SessionInbox } from "../../../src/session/inbox"
import { Bus } from "../../../src/bus"
import { call, configuration, enabled, location, metadata, party, withDir } from "./harness"

const user: AcfOrigin.Info = { kind: "user", channel: "tui", at: 5, via: "greet" }

describe("InterlinkOrigin", () => {
  test("strip removes only a client's acf.origin and returns input without one unchanged", () => {
    const none = { model: { providerID: "p", modelID: "m" }, acf: { other: 1 } }
    expect(InterlinkOrigin.strip(none)).toBe(none)
    expect(InterlinkOrigin.strip(undefined)).toBeUndefined()
    const notObject = { acf: "text" }
    expect(InterlinkOrigin.strip(notObject)).toBe(notObject)
    expect<unknown>(InterlinkOrigin.strip({ ...none, acf: { other: 1, origin: user } })).toEqual(none)
    expect<unknown>(InterlinkOrigin.strip({ keep: true, acf: { origin: user } })).toEqual({ keep: true })
  })

  test("stamp records the origin beside every other acf key", () => {
    expect(InterlinkOrigin.stamp(undefined, user)).toEqual({ acf: { origin: user } })
    expect(InterlinkOrigin.stamp({ keep: 1, acf: { other: 2 } }, user)).toEqual({
      keep: 1,
      acf: { other: 2, origin: user },
    })
  })

  test("classify by ingress and named route", () => {
    const at = 9
    const of = (ingress: InterlinkOrigin.Ingress, client?: string, from?: string, via?: string) =>
      InterlinkOrigin.classify({ ingress, client, from, at, via })
    expect(of("prompt", "tui")).toEqual({ kind: "user", channel: "tui", at })
    expect(of("command", "tui", undefined, "greet")).toEqual({ kind: "user", channel: "tui", at, via: "greet" })
    expect(of("synthetic", "tui")).toEqual({ kind: "system", channel: "tui", at })
    expect(of("prompt", "interlink-cli", "a%40b")).toEqual({
      kind: "agent",
      channel: "interlink-cli",
      at,
      claimedSender: "a@b",
    })
    expect(of("synthetic", "interlink-cli")).toEqual({ kind: "agent", channel: "interlink-cli", at })
    for (const client of [undefined, "", "TUI", "other"])
      expect(of("prompt", client)).toEqual({ kind: "unknown", channel: "api", at })
  })

  // ACF: OpenCode's command line (`opencode run`, a start-up message) names its route, never a person.
  test("classify: OpenCode's command line is its own route, with no person, a claim or a sender", () => {
    const at = 9
    const of = (ingress: InterlinkOrigin.Ingress, client?: string, from?: string, via?: string) =>
      InterlinkOrigin.classify({ ingress, client, from, at, via })
    expect(AcfOrigin.channels.command).toBe("command-line")
    expect(of("prompt", "command-line")).toEqual({ kind: "unknown", channel: "command-line", at })
    expect(of("command", "command-line", undefined, "review")).toEqual({
      kind: "unknown",
      channel: "command-line",
      at,
      via: "review",
    })
    // A sender claim is the script's alone; the command line keeps none.
    expect(of("prompt", "command-line", "a%40b")).toEqual({ kind: "unknown", channel: "command-line", at })
    expect(of("synthetic", "command-line")).toEqual({ kind: "unknown", channel: "command-line", at })
    // Names close to it, and an older Mini's, stay unidentified.
    for (const client of ["Command-Line", "command line", "run", "mini", "mini-old", "cli"])
      expect(of("prompt", client)).toEqual({ kind: "unknown", channel: "api", at })
    // The terminal's own route is unchanged, key for key: the maintainers' desk accepts exactly this shape.
    expect(Object.keys(of("prompt", "tui")).sort()).toEqual(["at", "channel", "kind"])
  })

  // ACF: rollback. An older Core reads the stored origin with this same schema, which ignores unknown channel values.
  test("read decodes a command-line origin, and an unknown channel still reads", () => {
    const stored = { kind: "unknown", channel: "command-line", at: 9 }
    expect(AcfOrigin.read({ acf: { origin: stored } })).toEqual(stored as AcfOrigin.Info)
    expect(AcfOrigin.read({ acf: { origin: { ...stored, channel: "channel-from-a-later-version" } } })?.channel).toBe(
      "channel-from-a-later-version",
    )
  })

  test("a claim is decoded and cut on a code point boundary, never past the limit", () => {
    expect(InterlinkOrigin.claim(undefined)).toBeUndefined()
    expect(InterlinkOrigin.claim("")).toBeUndefined()
    expect(InterlinkOrigin.claim("%E0%A4%A")).toBeUndefined()
    expect(InterlinkOrigin.claim("x".repeat(300))).toBe("x".repeat(AcfOrigin.CLAIM_LIMIT))
    // 255 units then a two-unit emoji: the emoji would cross the limit, so it is left out rather than split.
    const cut = InterlinkOrigin.claim(encodeURIComponent("x".repeat(255) + "😀"))
    expect(cut).toBe("x".repeat(255))
    expect(InterlinkOrigin.claim(encodeURIComponent("x".repeat(254) + "😀"))).toBe("x".repeat(254) + "😀")
  })

  test("stamping reads nothing when the service is disabled, and needs the session and its switch otherwise", async () => {
    const service = (input: Partial<AcfInterlink.Interface>) => input as AcfInterlink.Interface
    const reads: string[] = []
    const run = (input: Partial<AcfInterlink.Interface>) =>
      Effect.runPromise(InterlinkOrigin.stamping(service(input), "ses_x" as never))
    const disabled = {
      enabled: false,
      session: () => Effect.sync(() => (reads.push("session"), undefined)),
    }
    expect(await run(disabled)).toBe(false)
    expect(reads).toEqual([])
    const info = { id: "ses_x" } as never
    expect(await run({ enabled: true, session: () => Effect.succeed(undefined) })).toBe(false)
    expect(await run({ enabled: true, session: () => Effect.succeed(info), on: () => Effect.succeed(false) })).toBe(
      false,
    )
    expect(
      await run({ enabled: true, session: () => Effect.succeed(info), on: () => Effect.fail("unavailable" as never) }),
    ).toBe(false)
    expect(await run({ enabled: true, session: () => Effect.succeed(info), on: () => Effect.succeed(true) })).toBe(true)
  })
})

describe("command carrier", () => {
  // ACF: CP-ocp-117. The marker follows `enabled`; these tests read the carried origin alone, so it is off here.
  const commands = {
    ...configuration,
    interlink: { enabled: true, marker: false },
    commands: {
      greet: { template: "greeting $ARGUMENTS" },
      spawn: { template: "child work $ARGUMENTS", subagent: true, agent: "worker" },
    },
  }
  const inputs = Effect.fn(function* (text: string) {
    const database = yield* Database.Service
    const rows = yield* database.db.select().from(SessionInboxTable).all()
    return rows
      .map((row) => row.payload as { text: string; metadata?: Record<string, unknown> })
      .filter((payload) => payload.text.includes(text))
  })

  enabled.live("both configured callbacks forward an invocation's origin; without one they admit as before", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, commands)
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location: where })
        yield* sessions.command({ sessionID: parent.id, command: "greet", text: "with origin", origin: user })
        yield* sessions.command({ sessionID: parent.id, command: "greet", text: "without origin" })
        yield* sessions.command({ sessionID: parent.id, command: "spawn", text: "for the child", origin: user })
        yield* sessions.command({ sessionID: parent.id, command: "spawn", text: "for a plain child" })
        const forwarded = yield* inputs("greeting with origin")
        expect(forwarded.map((item) => item.metadata)).toEqual([{ acf: { origin: user } }])
        expect((yield* inputs("greeting without origin")).map((item) => item.metadata)).toEqual([undefined])
        const child = yield* inputs("child work for the child")
        expect(child.map((item) => item.metadata)).toEqual([{ acf: { origin: user } }])
        expect((yield* inputs("child work for a plain child")).map((item) => item.metadata)).toEqual([undefined])
      }),
    ),
  )
})

// CP-ocp-104 §2.3 and §6 (ISC 327-329, condition 3), slice B3: what the terminal's Interlink rows read. Every input
// another session sends carries an agent origin with the harness-recorded sender and its relation; a harness notice
// carries a system origin; none carries Q-AT's `acf.userOnly`, so no Interlink row is ever badged "User only".
describe("what Interlink rows read", () => {
  enabled.live("inputs carry the sender and relation; notices a system origin; none is user-only", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const { db } = yield* Database.Service
        const bus = yield* Bus.Service
        const first = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "do it" }),
        ).id
        expect(yield* SessionInbox.promote(db, bus, b.session.id, "input")).toBe(1)
        // Read, then cancelled: b is told by a harness notice.
        yield* call(a, "interlink", { cancel: first })
        yield* call(a, "interlink", { sessionID: b.session.id, prompt: "a note", description: "Status" })
        const second = metadata(
          yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "next" }),
        ).id
        yield* call(b, "interlink", { kind: "return", task: second, prompt: "done" })
        const items = [...(yield* sessions.inbox(b.session.id)), ...(yield* sessions.inbox(a.session.id))]
        // Every Interlink input and notice is a synthetic or user item: text plus metadata.
        const payloads = items.map(
          (item) => item.payload as { readonly text: string; readonly metadata?: Record<string, unknown> },
        )
        const kinds = payloads.map((payload) => AcfOrigin.read(payload.metadata)?.relation?.kind).toSorted()
        expect(kinds).toEqual(["message", "notice", "return", "task"])
        for (const payload of payloads) {
          const metadata = payload.metadata as { acf?: Record<string, unknown> } | undefined
          expect(metadata?.acf).toBeDefined()
          expect(metadata?.acf && "userOnly" in metadata.acf).toBe(false)
          const origin = AcfOrigin.read(metadata)!
          if (origin.relation?.kind === "notice") {
            expect(origin.kind).toBe("system")
            expect(origin.sender).toBeUndefined()
            continue
          }
          expect(origin.kind).toBe("agent")
          expect(origin.channel).toBe(AcfOrigin.channels.interlink)
          expect<unknown>(origin.sender?.identity.agentID).toBe("principal")
          expect(payload.text.split("\n")[0]).toStartWith(`[Interlink ${origin.relation?.kind} · from `)
        }
      }),
    ),
  )
})
