// CP-ocp-103 2.1, 2.14 at the process.ts seam: native Interlink runs only on the managed path (a `lifecycle`), where its
// bounded boot stage runs before native recovery; standalone startup gets the disabled node. Real HTTP server, real
// database file shared across restarts.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { Effect, Exit, Scope } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const managed = { onListen: () => Effect.succeed(Effect.void) }

/** Starts the server on `database` for the body, managed or standalone, and shuts it down after. */
const serve = <A>(
  root: string,
  mode: "managed" | "standalone",
  body: (api: ReturnType<typeof OpenCode.make>) => Promise<A>,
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
    const api = OpenCode.make({
      baseUrl: HttpServer.formatAddress(server.address),
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
          headers.set("authorization", `Basic ${btoa("opencode:secret")}`)
          return fetch(input, { ...init, headers })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    return yield* Effect.promise(() => body(api)).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
  })

const sqlite = <A>(root: string, body: (db: Native) => A) => {
  const db = new Native(path.join(root, "opencode.db"))
  try {
    return body(db)
  } finally {
    db.close()
  }
}

/** A crash left this Interlink message decided but not admitted: boot's stage admits it (2.14 recovery matrix). */
const lost = (db: Native, sender: string, recipient: string) => {
  // The service's own DDL for the table (InterlinkSql, schema version 1), so the seeded row is one it can read.
  db.run(
    "CREATE TABLE IF NOT EXISTS _acf_interlink (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, kind TEXT NOT NULL, notice TEXT, task TEXT, sender_session TEXT, sender_message TEXT, sender_call TEXT, sender_identity TEXT, recipient_session TEXT NOT NULL, created INTEGER NOT NULL, created_at INTEGER, payload TEXT, admitted TEXT NOT NULL, admitted_reason TEXT, enqueued_seq INTEGER, read_seq INTEGER, state TEXT, reason TEXT, owed TEXT, return_id TEXT, followups INTEGER NOT NULL, ends INTEGER, models TEXT, time_created INTEGER NOT NULL, time_admitted INTEGER, time_read INTEGER, time_closed INTEGER)",
  )
  db.run(
    "INSERT INTO _acf_interlink (id, schema_version, kind, sender_session, recipient_session, created, payload, admitted, followups, time_created) VALUES (?, 1, 'message', ?, ?, 0, ?, 'pending', 0, ?)",
    [
      "msg_interlinklostadmission01",
      sender,
      recipient,
      JSON.stringify({
        type: "synthetic",
        text: "[Interlink message] lost before its admission",
        metadata: { source: "interlink" },
        delivery: "steer",
        wake: false,
      }),
      Date.now() - 60_000,
    ],
  )
}

const admitted = (root: string) =>
  sqlite(root, (db) =>
    db
      .query<{ admitted: string }, []>("SELECT admitted FROM _acf_interlink WHERE id = 'msg_interlinklostadmission01'")
      .get(),
  )?.admitted
const texts = (items: ReadonlyArray<{ readonly payload?: unknown }>) =>
  items.map((item) => (item.payload as { text?: string } | undefined)?.text ?? "")

it.live(
  "only the managed path runs Interlink's boot stage: a standalone start leaves a lost admission, a managed one admits it",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-interlink-boot-")).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "global"), { recursive: true })
        await fs.mkdir(project, { recursive: true })
        await fs.writeFile(
          path.join(project, "opencode.json"),
          JSON.stringify({ experimental: { interlink: { enabled: true } } }),
        )
      })
      const [a, b] = yield* serve(root, "managed", async (api) => [
        await api.session.create({ location: { directory: project } }),
        await api.session.create({ location: { directory: project } }),
      ])
      sqlite(root, (db) => lost(db, a.id, b.id))
      // Standalone: the disabled node; no stage, so the input stays where the crash left it.
      const standalone = yield* serve(root, "standalone", (api) => api.session.inbox.list({ sessionID: b.id }))
      expect(texts(standalone)).not.toContainEqual(expect.stringContaining("lost before its admission"))
      expect(admitted(root)).toBe("pending")
      // Managed: the stage admits it under its own ID before the service reports ready.
      const after = yield* serve(root, "managed", (api) => api.session.inbox.list({ sessionID: b.id }))
      expect(texts(after)).toContainEqual(expect.stringContaining("lost before its admission"))
      expect(admitted(root)).toBe("admitted")
    }),
  60_000,
)

it.live(
  "a stage that fails fails open: the managed service still starts and serves sessions",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-interlink-failopen-")).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "global"), { recursive: true })
        await fs.mkdir(project, { recursive: true })
      })
      yield* serve(root, "managed", (api) => api.session.create({ location: { directory: project } }))
      // A table the stage cannot read: every one of its queries fails.
      sqlite(root, (db) => db.run("CREATE TABLE _acf_interlink (id TEXT PRIMARY KEY)"))
      const listed = yield* serve(root, "managed", async (api) => {
        const created = await api.session.create({ location: { directory: project } })
        return { created, inbox: await api.session.inbox.list({ sessionID: created.id }) }
      })
      expect(listed.created.id).toBeDefined()
      expect(listed.inbox).toEqual([])
    }),
  60_000,
)

it.live(
  "managed, with no Location turning Interlink on, a start and ordinary use create no Interlink table",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-interlink-inert-")).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "global"), { recursive: true })
        await fs.mkdir(project, { recursive: true })
      })
      yield* serve(root, "managed", async (api) => {
        const session = await api.session.create({ location: { directory: project } })
        await api.session.inbox.list({ sessionID: session.id })
      })
      const tables = sqlite(root, (db) =>
        db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '_acf_interlink%'").all(),
      )
      expect(tables).toEqual([])
    }),
  60_000,
)
