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
import { configuration, enabled, location, withDir } from "./harness"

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
  const commands = {
    ...configuration,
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
