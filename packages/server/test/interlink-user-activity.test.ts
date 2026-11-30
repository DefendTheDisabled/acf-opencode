// CP-ocp-125 T11: the User Activity route over a real HTTP server and database file. Disabled when the service's
// Interlink is off; on, it lists the terminal's messages with no User Task table, answers an empty log with an empty
// last page, clamps `limit` before any SQL, answers `reload` for a cursor that is not one or no longer names its
// record, and activates no Location.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { SessionMessage } from "@opencode/core/session/message"
import { Effect, Exit, Scope } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const managed = { onListen: () => Effect.succeed(Effect.void) }

type Client = (headers?: Record<string, string>) => ReturnType<typeof OpenCode.make>

const serve = <A>(
  root: string,
  mode: "managed" | "standalone",
  body: (client: Client, baseUrl: string) => Promise<A>,
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: path.join(root, "opencode.db") },
        config: { directory: path.join(root, "global"), project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      mode === "managed" ? managed : undefined,
    ).pipe(Scope.provide(scope))
    const baseUrl = HttpServer.formatAddress(server.address)
    const client: Client = (extra = {}) =>
      OpenCode.make({
        baseUrl,
        fetch: Object.assign(
          (input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
            headers.set("authorization", `Basic ${btoa("opencode:secret")}`)
            for (const [name, value] of Object.entries(extra)) headers.set(name, value)
            return fetch(input, { ...init, headers })
          },
          { preconnect: fetch.preconnect },
        ),
      })
    return yield* Effect.promise(() => body(client, baseUrl)).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
  })

const sqlite = <A>(root: string, body: (db: Native) => A) => {
  const db = new Native(path.join(root, "opencode.db"))
  try {
    return body(db)
  } finally {
    db.close()
  }
}

const prepare = (root: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(root, "global"), { recursive: true })
    // A prompt wakes its session; a model no provider serves ends that turn without a network request.
    await fs.writeFile(path.join(root, "global", "opencode.json"), JSON.stringify({ disabled_providers: ["opencode"] }))
    await fs.mkdir(path.join(root, "on"), { recursive: true })
    await fs.writeFile(
      path.join(root, "on", "opencode.json"),
      JSON.stringify({ interlink: { enabled: true, user_tasks: true } }),
    )
  })

const tui = { "x-acf-client": "tui" }
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url")

it.live("T11: the User Activity route, off and on, with its cursor checks and clamp", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-user-activity-")).path
    yield* prepare(root)
    const directory = path.join(root, "on")

    // Off: the standalone service's Interlink is off.
    yield* serve(root, "standalone", async (client) => {
      expect(await client().experimental.interlink.userActivity()).toEqual({ status: "disabled" })
    })

    const ids = yield* serve(root, "managed", async (client) => {
      const read = (input?: { cursor?: string; limit?: number }) => client().experimental.interlink.userActivity(input)
      // On, with nothing recorded: one page, no entries, nothing more.
      const empty = await read()
      expect(empty).toMatchObject({ status: "page", entries: [], more: false })
      expect(empty).not.toHaveProperty("cursor")

      // Two typed messages and one from a script; no User Task has been sent, so there is no task table.
      const session = (await client().session.create({ location: { directory } })).id
      const prompt = async (text: string, headers: Record<string, string>) => {
        const id = SessionMessage.ID.create()
        await client(headers).session.prompt({ sessionID: session, id, text })
        return id
      }
      const first = await prompt("first typed", tui)
      const second = await prompt("second typed", tui)
      await prompt("from a script", {})
      const texts = async (input?: { cursor?: string; limit?: number }) => {
        const value = await read(input)
        if (value.status !== "page") throw new Error(`expected a page, read ${value.status}`)
        return value.entries.map((entry) => (entry.kind === "message" ? entry.text : entry.subject))
      }
      for (let attempt = 0; attempt < 200 && (await texts()).length < 2; attempt++) await Bun.sleep(25)
      expect(await texts()).toEqual(["second typed", "first typed"])

      // `limit` is clamped to 1-50 before any SQL.
      expect(await texts({ limit: 0 })).toEqual(["second typed"])
      expect(await texts({ limit: -3 })).toEqual(["second typed"])
      expect(await texts({ limit: 1.5 })).toEqual(["second typed"])
      expect(await texts({ limit: 500 })).toEqual(["second typed", "first typed"])

      // A cursor that is not one, or a key of the wrong shape, answers `reload`.
      for (const cursor of [
        "not a cursor",
        encoded({ t: 1, k: "m", r: -1, i: "msg_a" }),
        encoded({ t: 1, k: "m", r: 1.5, i: "msg_a" }),
        encoded({ t: 1, k: "x", i: "msg_a" }),
      ])
        expect(await read({ cursor })).toEqual({ status: "reload" })

      // The first page of one, and the next from its cursor.
      const page = await read({ limit: 1 })
      if (page.status !== "page" || page.cursor === undefined) throw new Error("expected a cursor")
      expect(await texts({ cursor: page.cursor, limit: 1 })).toEqual(["first typed"])
      // A graceful close keeps a running turn's claim, and the next managed boot resumes it in the session's Location
      // (SessionRestart). Let the three turns end first, so the passive check below measures the reads alone.
      const settled = async (attempt: number, quiet: number): Promise<boolean> => {
        if (quiet === 3) return true
        if (attempt === 200) return false
        const time = (await client().session.get({ sessionID: session })).time
        await Bun.sleep(50)
        const idle = time.busy !== undefined && time.idle !== undefined && time.idle >= time.busy
        return settled(attempt + 1, idle ? quiet + 1 : 0)
      }
      if (!(await settled(0, 0)))
        throw new Error("Fixture precondition: the turns did not settle within 10 s; the restart would race recovery")
      return { session, first, second, cursor: page.cursor }
    })

    // The boundary's ID admitted again at its rowid, at another time: its cursor answers `reload`.
    sqlite(root, (db) =>
      db.run("UPDATE session_message SET time_created = time_created + 7 WHERE id = ?", [ids.second]),
    )

    yield* serve(root, "managed", async (client) => {
      const view = () => client().experimental.interlink.view({ sessionID: ids.session })
      expect(await client().experimental.interlink.userActivity({ cursor: ids.cursor })).toEqual({ status: "reload" })
      const value = await client().experimental.interlink.userActivity()
      expect(
        value.status === "page" && value.entries.map((entry) => entry.kind === "message" && entry.messageID),
      ).toEqual([ids.second, ids.first])
      // Project-passive: the reads left the session's Location cold. A native catalog read is what activates it.
      expect((await view()).counts).toEqual({})
      expect((await client().agent.list({ location: { directory } })).data.length).toBeGreaterThan(0)
      expect((await view()).counts[ids.session]?.open).toBe(0)
    })

    // A non-ASCII message ID at the default page's boundary (audit M2), admitted through the prompt route as given.
    const unicode = yield* serve(root, "managed", async (client) => {
      const id = "msg_返事_ünïcode" as SessionMessage.ID
      await client(tui).session.prompt({ sessionID: ids.session, id, text: "non-ASCII ID" })
      for (let attempt = 0; attempt < 200; attempt++) {
        const value = await client().experimental.interlink.userActivity()
        if (
          value.status === "page" &&
          value.entries.some((entry) => entry.kind === "message" && entry.messageID === id)
        )
          return id
        await Bun.sleep(25)
      }
      throw new Error("the non-ASCII message was not listed")
    })
    // 49 typed records newer than it, so it is the default page's 50th entry, and its boundary.
    sqlite(root, (db) => {
      const row = db.query("SELECT time_created AS t FROM session_message WHERE id = ?").get(unicode) as { t: number }
      for (let n = 1; n <= 49; n++) {
        const at = row.t + n
        const data = {
          text: `seeded ${n}`,
          files: [],
          agents: [],
          skills: [],
          metadata: { acf: { origin: { kind: "user", channel: "tui", at } } },
        }
        db.run(
          "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'user', ?, ?, ?, ?)",
          [`msg_seeded_${String(n).padStart(2, "0")}`, ids.session, 1_000_000 + n, at, at, JSON.stringify(data)],
        )
      }
    })

    yield* serve(root, "managed", async (client) => {
      const read = (input?: { cursor?: string; limit?: number }) => client().experimental.interlink.userActivity(input)
      const first = await read()
      if (first.status !== "page" || first.cursor === undefined) throw new Error("expected a page cut at 50")
      expect(first.entries).toHaveLength(50)
      expect(first.entries[0]).toMatchObject({ kind: "message", text: "seeded 49" })
      expect(first.entries[49]).toMatchObject({ kind: "message", messageID: unicode, text: "non-ASCII ID" })
      expect(first.more).toBe(true)
      // `limit: 500` over more than 50 is clamped to 50 before any SQL (audit S2): the same cut and cursor.
      expect(await read({ limit: 500 })).toEqual(first)
      // The continuation, strictly below the non-ASCII boundary: no repeat and no gap.
      const next = await read({ cursor: first.cursor })
      expect(next.status === "page" && next.entries.map((entry) => entry.kind === "message" && entry.text)).toEqual([
        "second typed",
        "first typed",
      ])
      // Controls: a cursor that is not base64url, and a key whose ID holds a byte that is not UTF-8.
      expect(await read({ cursor: first.cursor + "!" })).toEqual({ status: "reload" })
      const malformed = Buffer.concat([Buffer.from('{"t":1,"k":"f","i":"msg_'), Buffer.from([0xff]), Buffer.from('"}')])
      expect(await read({ cursor: malformed.toString("base64url") })).toEqual({ status: "reload" })
    })
  }),
)
