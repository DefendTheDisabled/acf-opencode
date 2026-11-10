import { expect } from "bun:test"
import { Permission } from "@opencode/schema/permission"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const Asked = Schema.Struct({ data: Schema.Struct({ id: Schema.String, effect: Schema.String }) })
const Rows = Schema.Struct({ data: Schema.Array(Permission.Temporary) })
const Removed = Schema.Struct({ data: Schema.Boolean })
const Pending = Schema.Struct({ data: Schema.Array(Permission.Request) })

it.live("temporary HTTP approvals are root-scoped, removable, additive and never project-saved", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped("cp107-server-")
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
      config: { project: false, claude: false },
    })
    const request = (path: string, method: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method,
            headers: { "content-type": "application/json", "x-opencode-directory": encodeURIComponent(root.path) },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
      })
    const create = (parentID?: string) =>
      Effect.gen(function* () {
        const result = yield* request("/api/session", "POST", {
          ...(parentID ? { parentID } : {}),
          location: { directory: root.path },
          permissions: [{ action: "deploy", resource: "*", effect: "ask" }],
        })
        expect(result.status).toBe(200)
        return Schema.decodeUnknownSync(SessionResponse)(result.body).data.id
      })
    const first = yield* create()
    const child = yield* create(first)
    const other = yield* create()
    const ask = (sessionID: string, save: string[] | undefined = ["admin/*"]) =>
      Effect.gen(function* () {
        const result = yield* request(`/api/session/${sessionID}/permission`, "POST", {
          action: "deploy",
          resources: ["admin/task"],
          ...(save === undefined ? {} : { save }),
        })
        expect(result.status).toBe(200)
        return Schema.decodeUnknownSync(Asked)(result.body).data
      })
    const asked = yield* ask(first)
    expect(asked.effect).toBe("ask")
    expect(
      (yield* request(`/api/session/${first}/permission/${asked.id}/reply`, "POST", { decision: "session" })).status,
    ).toBe(204)
    const route = (id: string) => `/api/experimental/session/${id}/permission/temporary`
    const rows = Schema.decodeUnknownSync(Rows)((yield* request(route(child), "GET")).body).data
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ rootID: first, action: "deploy", resource: "admin/*" })
    expect(Schema.decodeUnknownSync(Rows)((yield* request(route(other), "GET")).body).data).toEqual([])
    expect((yield* ask(child)).effect).toBe("allow")
    expect((yield* ask(other)).effect).toBe("ask")
    expect((yield* request("/api/permission/saved", "GET")).body).toMatchObject({ data: [] })
    expect(
      Schema.decodeUnknownSync(Removed)((yield* request(`${route(other)}/${rows[0].id}`, "DELETE")).body).data,
    ).toBe(false)
    expect((yield* ask(child)).effect).toBe("allow")
    expect(
      Schema.decodeUnknownSync(Removed)((yield* request(`${route(child)}/${rows[0].id}`, "DELETE")).body).data,
    ).toBe(true)
    expect(
      Schema.decodeUnknownSync(Removed)((yield* request(`${route(first)}/${rows[0].id}`, "DELETE")).body).data,
    ).toBe(false)
    expect((yield* ask(first)).effect).toBe("ask")
    const unsupported = yield* ask(first, [])
    const invalid = yield* request(`/api/session/${first}/permission/${unsupported.id}/reply`, "POST", {
      decision: "session",
    })
    expect(invalid.status).toBe(400)
    expect(invalid.body).toMatchObject({ _tag: "InvalidRequestError", field: "decision" })
    expect(
      Schema.decodeUnknownSync(Pending)((yield* request(`/api/session/${first}/permission`, "GET")).body).data.some(
        (row) => row.id === unsupported.id,
      ),
    ).toBe(true)
    expect(
      (yield* request(`/api/session/${first}/permission/${unsupported.id}/reply`, "POST", { decision: "once" })).status,
    ).toBe(204)
  }).pipe(Effect.scoped),
)
