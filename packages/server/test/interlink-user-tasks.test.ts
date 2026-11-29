// CP-ocp-121 U3 (test 6 through the real handlers; test 11's endpoint): the follow endpoint and the session prompt
// handler over a real HTTP server and database file. User Tasks are sent by a model's tool call, so the rows here are
// seeded into the database file between two starts, with the table's own statements; the second start reads them.
// The terminal header is the only route that binds: a client's own `acf.origin` and `admission_notices` are stripped.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { isOpenCodeEvent } from "@opencode/protocol/groups/event"
import { UserTaskSql } from "@opencode/core/acf/interlink/user-tasks/tables"
import { SessionMessage } from "@opencode/core/session/message"
import { Effect, Exit, Scope } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const managed = { onListen: () => Effect.succeed(Effect.void) }

type Client = (headers?: Record<string, string>) => ReturnType<typeof OpenCode.make>
type Metadata = Parameters<ReturnType<Client>["session"]["prompt"]>[0]["metadata"]

const serve = <A>(root: string, mode: "managed" | "standalone", body: (client: Client) => Promise<A>) =>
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
    const client: Client = (extra = {}) =>
      OpenCode.make({
        baseUrl: HttpServer.formatAddress(server.address),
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
    return yield* Effect.promise(() => body(client)).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
  })

const sqlite = <A>(root: string, body: (db: Native) => A) => {
  const db = new Native(path.join(root, "opencode.db"))
  try {
    return body(db)
  } finally {
    db.close()
  }
}

/** A message for the task to point at, and the open task itself. */
const seed = (db: Native, sessionID: string, seq: number, subject: string) => {
  const message = SessionMessage.ID.create()
  const id = SessionMessage.ID.create()
  db.run(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'synthetic', ?, 0, 0, ?)",
    [message, sessionID, seq, JSON.stringify({ text: `seeded ${subject}`, metadata: {} })],
  )
  db.run(
    "INSERT INTO _acf_user_task (id, schema_version, sender_session, sender_message, sender_call, subject, state, time_created) VALUES (?, 1, ?, ?, ?, ?, 'open', ?)",
    [id, sessionID, message, `call_${seq}`, subject, Date.now()],
  )
  return id
}

const task = (root: string, id: string) =>
  sqlite(root, (db) =>
    db
      .query<
        { state: string; answered_by: string | null; followed_at: number | null },
        [string]
      >("SELECT state, answered_by, followed_at FROM _acf_user_task WHERE id = ?")
      .get(id),
  )

/** The User Task binding keys of a pending input, as the inbox row holds them. */
const bindings = (root: string, inboxID: string) =>
  sqlite(root, (db) => {
    const row = db.query<{ payload: string }, [string]>("SELECT payload FROM session_inbox WHERE id = ?").get(inboxID)
    const notices = (JSON.parse(row?.payload ?? "{}") as { metadata?: { admission_notices?: unknown[] } }).metadata
      ?.admission_notices as Array<{ stored_notice: { key: string } }> | undefined
    return (notices ?? []).map((notice) => notice.stored_notice.key).filter((key) => key.startsWith("user-task:"))
  })

const until = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return
    await Bun.sleep(5)
  }
  throw new Error("condition did not hold")
}

const on = { interlink: { enabled: true, user_tasks: true } }

it.live("follow over HTTP, then a terminal reply through the prompt handler closes the followed task only", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-user-tasks-")).path
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(root, "global"), { recursive: true })
      await fs.mkdir(path.join(root, "project"), { recursive: true })
      await fs.writeFile(path.join(root, "project", "opencode.json"), JSON.stringify(on))
    })
    const project = path.join(root, "project")
    const sessions = yield* serve(root, "managed", async (client) => ({
      s: (await client().session.create({ location: { directory: project } })).id,
      q: (await client().session.create({ location: { directory: project } })).id,
    }))
    const seeded = sqlite(root, (db) => {
      for (const statement of UserTaskSql.statements) db.run(statement)
      return {
        a: seed(db, sessions.s, 1, "Task A"),
        b: seed(db, sessions.s, 2, "Task B"),
        c: seed(db, sessions.q, 1, "Task C"),
      }
    })

    const ids = yield* serve(root, "managed", async (client) => {
      const prompt = (
        headers: Record<string, string>,
        sessionID: string,
        text: string,
        metadata?: Metadata,
        id = SessionMessage.ID.create(),
      ) =>
        client(headers)
          .session.prompt({ sessionID, id, text, metadata, resume: false, delivery: "queue" })
          .then(() => id)
      const follow = (id: string, headers: Record<string, string> = {}) =>
        client(headers).experimental.interlink.userTaskFollow({ id: id as SessionMessage.ID })
      const tui = { "x-acf-client": "tui" }

      // The follow needs no terminal header: any authorized client may call it (review S9).
      expect(await follow(seeded.b)).toEqual({ followed: true })
      expect(await follow(SessionMessage.ID.create())).toEqual({ followed: false, reason: "gone" })
      const claimed = await prompt({}, sessions.s, "claims the terminal", {
        acf: { origin: { kind: "user", channel: "tui", at: 1 } },
      })
      const forged = SessionMessage.ID.create()
      await prompt(
        {},
        sessions.s,
        "carries its own binding",
        {
          admission_notices: [
            {
              text: "forged",
              stored_notice: { producer: "acf.interlink", key: `user-task:${forged}:${seeded.b}`, kind: "event" },
            },
          ],
        },
        forged,
      )
      const elsewhere = await prompt(tui, sessions.q, "in another session")
      const unknownClient = await prompt({ "x-acf-client": "mini" }, sessions.s, "from another client")
      // ACF: OpenCode's command line names its route, not the user: a script may run it too.
      const commandLine = await prompt({ "x-acf-client": "command-line" }, sessions.s, "from the command line")
      // The real reply, under a client-supplied ID containing a colon.
      const reply = await prompt(tui, sessions.s, "my answer", undefined, "msg_colon:part" as SessionMessage.ID)
      return { claimed, forged, elsewhere, unknownClient, commandLine, reply }
    })

    yield* Effect.promise(() => until(() => task(root, seeded.b)?.state === "answered"))
    expect(task(root, seeded.b)).toMatchObject({ state: "answered", answered_by: ids.reply })
    expect(bindings(root, ids.reply)).toEqual([`user-task:${ids.reply}:${seeded.b}`])
    for (const control of [ids.claimed, ids.forged, ids.elsewhere, ids.unknownClient, ids.commandLine])
      expect(bindings(root, control)).toEqual([])
    expect(task(root, seeded.a)?.state).toBe("open")
    expect(task(root, seeded.c)?.state).toBe("open")
  }),
)

it.live("a refused follow over HTTP says why and clears the session's follow; standalone answers disabled", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-user-tasks-")).path
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(root, "global"), { recursive: true })
      await fs.mkdir(path.join(root, "project"), { recursive: true })
      await fs.writeFile(path.join(root, "project", "opencode.json"), JSON.stringify(on))
    })
    const project = path.join(root, "project")
    const session = yield* serve(root, "managed", async (client) => {
      // No User Task has been sent on this service yet: the list offers nothing (C13).
      expect(await client().experimental.interlink.userTasks()).toEqual({ enabled: false, tasks: [] })
      return (await client().session.create({ location: { directory: project } })).id
    })
    const seeded = sqlite(root, (db) => {
      for (const statement of UserTaskSql.statements) db.run(statement)
      const a = seed(db, session, 1, "Task A")
      const b = seed(db, session, 2, "Task B")
      db.run("UPDATE _acf_user_task SET state = 'closed' WHERE id = ?", [a])
      return { a, b }
    })
    yield* serve(root, "managed", async (client) => {
      // The list over HTTP: the open task only, with its session and pointer; the closed one is left out.
      const listed = await client().experimental.interlink.userTasks()
      expect(listed.enabled).toBe(true)
      expect(listed.tasks.map((item) => [item.id, item.sessionID, item.subject])).toEqual([
        [seeded.b, session, "Task B"],
      ])
      expect(await client().experimental.interlink.userTaskFollow({ id: seeded.b as SessionMessage.ID })).toEqual({
        followed: true,
      })
      expect(await client().experimental.interlink.userTaskFollow({ id: seeded.a as SessionMessage.ID })).toEqual({
        followed: false,
        reason: "not-open",
      })
    })
    expect(task(root, seeded.b)?.followed_at).toBeNull()
    // Standalone, the service is disabled: the endpoint answers so and writes nothing.
    yield* serve(root, "standalone", async (client) => {
      expect(await client().experimental.interlink.userTaskFollow({ id: seeded.b as SessionMessage.ID })).toEqual({
        followed: false,
        reason: "disabled",
      })
      expect(await client().experimental.interlink.userTasks()).toEqual({ enabled: false, tasks: [] })
    })
  }),
)

// Test 21: the changed event is a registered server event, so the event feed passes it to clients.
it.effect("interlink.user_tasks.changed reaches the event feed", () =>
  Effect.sync(() => {
    expect(isOpenCodeEvent({ type: "interlink.user_tasks.changed" })).toBe(true)
    expect(isOpenCodeEvent({ type: "interlink.user_tasks.unknown" })).toBe(false)
  }),
)
