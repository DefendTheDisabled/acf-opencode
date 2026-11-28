// CP-ocp-121 U3 and CP-ocp-123 T31: the User Task list and answer endpoints over a real HTTP server and database
// file. User Tasks are sent by a model's tool call, so the rows here are seeded into the database file between two
// starts, with the table's own statements; the second start reads them. The answer route stamps the request's route
// itself, whatever the task's Location's switches say, and strips a client's own `acf.origin`.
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

/** The admitted input under this ID, queued or delivered: its type, session and metadata. */
const stored = (root: string, id: string) =>
  sqlite(root, (db) => {
    const message = db
      .query<
        { type: string; session_id: string; data: string },
        [string]
      >("SELECT type, session_id, data FROM session_message WHERE id = ?")
      .get(id)
    const queued = db
      .query<
        { type: string; session_id: string; payload: string },
        [string]
      >("SELECT type, session_id, payload FROM session_inbox WHERE id = ?")
      .get(id)
    const row = message
      ? { type: message.type, session: message.session_id, json: message.data }
      : queued
        ? { type: queued.type, session: queued.session_id, json: queued.payload }
        : undefined
    if (row === undefined) return undefined
    const metadata = (JSON.parse(row.json) as { metadata?: { acf?: { origin?: Record<string, unknown> } } }).metadata
    return { type: row.type, session: row.session, metadata, origin: metadata?.acf?.origin }
  })

const write = (root: string, project: string, config: unknown) =>
  fs.writeFile(path.join(root, project, "opencode.json"), JSON.stringify(config))

const projects = {
  // Interlink switched off in the task's Location after the task was sent.
  off: { interlink: { enabled: false } },
  // User Tasks off there.
  tasks: { interlink: { enabled: true, user_tasks: false } },
  // The marker off there.
  marker: { interlink: { enabled: true, user_tasks: true, marker: false } },
  on: { interlink: { enabled: true, user_tasks: true } },
}

const prepare = (root: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(root, "global"), { recursive: true })
    // An answer always wakes its session; a model no provider serves ends that turn without a network request.
    await fs.writeFile(path.join(root, "global", "opencode.json"), JSON.stringify({ disabled_providers: ["opencode"] }))
    for (const [name, config] of Object.entries(projects)) {
      await fs.mkdir(path.join(root, name), { recursive: true })
      await write(root, name, config)
    }
  })

const tui = { "x-acf-client": "tui" }

it.live("T31: the answer route stamps its own origin and the task's link, whatever the Location's switches", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-user-tasks-")).path
    yield* prepare(root)
    const sessions = yield* serve(root, "managed", async (client) => {
      const create = async (name: keyof typeof projects) =>
        (await client().session.create({ location: { directory: path.join(root, name) } })).id
      return {
        off: await create("off"),
        tasks: await create("tasks"),
        marker: await create("marker"),
        on: await create("on"),
      }
    })
    const seeded = sqlite(root, (db) => {
      for (const statement of UserTaskSql.statements) db.run(statement)
      return {
        off: seed(db, sessions.off, 1, "Task off"),
        tasks: seed(db, sessions.tasks, 1, "Task tasks-off"),
        marker: seed(db, sessions.marker, 1, "Task marker-off"),
        forged: seed(db, sessions.on, 1, "Task forged"),
        api: seed(db, sessions.on, 2, "Task api"),
      }
    })

    const ids = yield* serve(root, "managed", async (client) => {
      const listed = async () => (await client().experimental.interlink.userTasks()).tasks.map((task) => task.id)
      expect((await listed()).toSorted()).toEqual(Object.values(seeded).toSorted())
      const answer = async (
        headers: Record<string, string>,
        taskID: string,
        metadata?: Parameters<ReturnType<Client>["experimental"]["interlink"]["userTaskAnswer"]>[0]["metadata"],
        id = SessionMessage.ID.create(),
      ) => {
        expect(
          await client(headers).experimental.interlink.userTaskAnswer({
            taskID,
            id,
            text: `answer to ${taskID}`,
            metadata,
          }),
        ).toEqual({ answered: true })
        return id
      }
      const result = {
        off: await answer(tui, seeded.off),
        tasks: await answer(tui, seeded.tasks),
        marker: await answer(tui, seeded.marker),
        // A client's own origin, with a link to another task, is stripped; its other keys are kept.
        forged: await answer(tui, seeded.forged, {
          keep: 1,
          acf: {
            origin: { kind: "agent", channel: "interlink-cli", at: 1, answers: { task: seeded.api, subject: "x" } },
            other: true,
          },
        }),
        // An authorized client without the terminal's header: classified api, not tui.
        api: await answer({}, seeded.api),
        // Control: an ordinary prompt where Interlink is off still gets no origin.
        ordinary: await (async (id) => {
          await client(tui).session.prompt({
            sessionID: sessions.off,
            id,
            text: "ordinary",
            resume: false,
            delivery: "queue",
          })
          return id
        })(SessionMessage.ID.create()),
      }
      expect(await listed()).toEqual([])
      return result
    })

    const linked = (id: string, task: string, session: string, subject: string, channel: "tui" | "api") => {
      const found = stored(root, id)
      expect(found).toMatchObject({ type: "user", session })
      expect(found?.origin).toMatchObject({
        kind: channel === "tui" ? "user" : "unknown",
        channel,
        answers: { task, subject },
      })
    }
    linked(ids.off, seeded.off, sessions.off, "Task off", "tui")
    linked(ids.tasks, seeded.tasks, sessions.tasks, "Task tasks-off", "tui")
    linked(ids.marker, seeded.marker, sessions.marker, "Task marker-off", "tui")
    linked(ids.forged, seeded.forged, sessions.on, "Task forged", "tui")
    expect(stored(root, ids.forged)?.metadata).toMatchObject({ keep: 1, acf: { other: true } })
    expect(stored(root, ids.forged)?.origin?.at).not.toBe(1)
    linked(ids.api, seeded.api, sessions.on, "Task api", "api")
    expect(stored(root, ids.ordinary)?.origin).toBeUndefined()
  }),
)

it.live("the list and the answer's refusals over HTTP; standalone answers disabled and admits nothing", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-user-tasks-")).path
    yield* prepare(root)
    const session = yield* serve(root, "managed", async (client) => {
      // No User Task has been sent on this service yet: the list offers nothing (C13).
      expect(await client().experimental.interlink.userTasks()).toEqual({ enabled: false, tasks: [], recent: [] })
      return (await client().session.create({ location: { directory: path.join(root, "on") } })).id
    })
    const seeded = sqlite(root, (db) => {
      for (const statement of UserTaskSql.statements) db.run(statement)
      const a = seed(db, session, 1, "Task A")
      const b = seed(db, session, 2, "Task B")
      db.run("UPDATE _acf_user_task SET state = 'closed' WHERE id = ?", [a])
      return { a, b }
    })
    const ids = {
      first: SessionMessage.ID.create(),
      late: SessionMessage.ID.create(),
      stub: SessionMessage.ID.create(),
    }
    yield* serve(root, "managed", async (client) => {
      // The list over HTTP: the open task only, with its session and pointer; the closed one is left out.
      const listed = await client().experimental.interlink.userTasks()
      expect(listed.enabled).toBe(true)
      expect(listed.tasks.map((item) => [item.id, item.sessionID, item.subject])).toEqual([
        [seeded.b, session, "Task B"],
      ])
      const answer = (taskID: string, id: string, text = "an answer") =>
        client(tui).experimental.interlink.userTaskAnswer({ taskID, id, text })
      expect(await answer(seeded.a, SessionMessage.ID.create())).toEqual({ answered: false, reason: "closed" })
      expect(await answer(SessionMessage.ID.create(), SessionMessage.ID.create())).toEqual({
        answered: false,
        reason: "gone",
      })
      expect(await answer(seeded.b, SessionMessage.ID.create(), "  ")).toEqual({ answered: false, reason: "empty" })
      expect(await answer(seeded.b, ids.first)).toEqual({ answered: true })
      // A retry of the same submission is accepted again, with no second message.
      expect(await answer(seeded.b, ids.first)).toEqual({ answered: true })
      expect(await answer(seeded.b, ids.late)).toEqual({ answered: false, reason: "answered" })
    })
    expect(stored(root, ids.first)?.origin).toMatchObject({ answers: { task: seeded.b, subject: "Task B" } })
    expect(stored(root, ids.late)).toBeUndefined()
    // Standalone, the service is disabled: the endpoint answers so and admits nothing.
    yield* serve(root, "standalone", async (client) => {
      expect(
        await client(tui).experimental.interlink.userTaskAnswer({ taskID: seeded.b, id: ids.stub, text: "x" }),
      ).toEqual({
        answered: false,
        reason: "disabled",
      })
      expect(await client().experimental.interlink.userTasks()).toEqual({ enabled: false, tasks: [], recent: [] })
    })
    expect(stored(root, ids.stub)).toBeUndefined()
  }),
)

// Test 21: the changed event is a registered server event, so the event feed passes it to clients.
it.effect("interlink.user_tasks.changed reaches the event feed", () =>
  Effect.sync(() => {
    expect(isOpenCodeEvent({ type: "interlink.user_tasks.changed" })).toBe(true)
    expect(isOpenCodeEvent({ type: "interlink.user_tasks.unknown" })).toBe(false)
  }),
)
