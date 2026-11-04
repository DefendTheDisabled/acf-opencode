import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { SessionTransfer } from "@opencode/schema/session-transfer"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Layer, Schema } from "effect"
import { Instance } from "@opencode/core/instance/service"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const SessionsResponse = Schema.Struct({ data: Schema.Array(Schema.toEncoded(Session.Info)) })
const TransferResponse = Schema.Struct({ data: Schema.toCodecJson(SessionTransfer.Data) })

const setup = Effect.gen(function* () {
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
  })
  return (path: string, body?: unknown, status = 200) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      const json: unknown = await response.json()
      expect(response.status).toBe(status)
      return json
    })
})

it.live("HTTP session.get delivers the cached figure to a fresh client without owner calls", () =>
  Effect.gen(function* () {
    const figures: ContextFigure.Interface = {
      get: () => ({ figure: 42, limit: 100, status: "absent" }),
      set: () => Effect.die("reading a meter must never update it"),
      delete: () => {
        throw new Error("reading a meter must never delete it")
      },
    }
    const instances: Instance.Interface = {
      live: () => Effect.succeed(true),
      provide: () => (effect) => effect.pipe(Effect.provideService(ContextFigure.Service, figures)) as never,
    }
    const handler = yield* ServerFetch.make(
      { app: { version: "test" }, database: { path: ":memory:" }, fs: { filewatcher: false } },
      {
        overrides: [Instance.node.replace(Layer.succeed(Instance.Service, instances))],
      },
    )
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      ),
    )
    const created = Schema.decodeUnknownSync(SessionResponse)(yield* Effect.promise(() => response.json()))
    const read = yield* Effect.promise(() =>
      handler(new Request(`http://opencode.local/api/session/${created.data.id}`)),
    )
    expect(read.status).toBe(200)
    expect(yield* Effect.promise(() => read.json())).toMatchObject({
      data: { id: created.data.id, acfContextFigure: { figure: 42, limit: 100, status: "absent" } },
    })
  }).pipe(Effect.scoped),
)

it.live("preserves imported parentID through HTTP import, read, and parent filter", () =>
  Effect.gen(function* () {
    const request = yield* setup
    const parent = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", { title: "Parent" }))
    const id = Session.ID.create()
    const imported = Schema.decodeUnknownSync(SessionResponse)(
      yield* request("/api/experimental/session/import", {
        info: { ...parent.data, id, parentID: parent.data.id, title: "Imported child" },
        messages: [],
      }),
    )
    const read = Schema.decodeUnknownSync(SessionResponse)(yield* request(`/api/session/${id}`))
    const children = Schema.decodeUnknownSync(SessionsResponse)(
      yield* request(`/api/session?parentID=${parent.data.id}`),
    )
    expect({
      imported: imported.data.parentID,
      read: read.data.parentID,
      children: children.data.map((child) => child.id),
    }).toEqual({ imported: parent.data.id, read: parent.data.id, children: [id] })
  }).pipe(Effect.scoped),
)

it.live("upgrades native data in transcripts exported before v2.1", () =>
  Effect.gen(function* () {
    const request = yield* setup
    const template = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", {}))
    const id = Session.ID.create()
    yield* request("/api/experimental/session/import", {
      info: { ...template.data, id },
      messages: [
        {
          id: "msg_legacy",
          type: "assistant",
          agent: "build",
          model: { providerID: "anthropic", id: "claude" },
          providerState: { finish: "kept" },
          content: [
            { type: "text", text: "Answer", state: { signature: "text" } },
            { type: "reasoning", text: "Thinking", state: { signature: "reasoning" } },
            {
              type: "tool",
              id: "call",
              name: "web_search",
              executed: true,
              providerState: { call: "kept" },
              providerResultState: { result: "kept" },
              state: { status: "completed", input: {}, content: [{ type: "text", text: "Found" }] },
              time: { created: 1, ran: 1, completed: 2 },
            },
          ],
          time: { created: 1, completed: 2 },
        },
        {
          id: "msg_compaction",
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "Summary",
          recent: "[User]: kept",
          providerState: { compaction: "kept" },
          time: { created: 3 },
        },
        { id: "msg_moved", type: "location-switched", location: { directory: "/moved" }, time: { created: 4 } },
      ],
    })
    expect(yield* request(`/api/session/${id}/message?order=asc`)).toMatchObject({
      data: [
        {
          id: "msg_legacy",
          native: { finish: "kept" },
          content: [
            { type: "text", native: { signature: "text" } },
            { type: "reasoning", native: { signature: "reasoning" } },
            { type: "tool", native: { call: "kept", result: "kept" } },
          ],
        },
        { id: "msg_compaction", native: { compaction: "kept" }, metadata: { recent: "[User]: kept" } },
        { id: "msg_moved", location: { directory: "/moved" } },
      ],
    })
  }).pipe(Effect.scoped),
)

it.live("HTTP import/export retains the declared context snapshot and seqs; sanitize removes it", () =>
  Effect.gen(function* () {
    const request = yield* setup
    const template = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", {}))
    const id = Session.ID.create()
    const messageID = SessionMessage.ID.make("msg_managed")
    const snapshot = {
      version: 1 as const,
      seqs: [{ id: messageID, seq: 17 }],
      session: {
        owner: "icm",
        owner_source: null,
        handover_id: null,
        schema_version: 1,
        api_version: 1,
        revision: 100,
        state_version: 1,
        state: { secret: "owner state" },
        template: null,
        released_seq: null,
        enrolled_seq: 10,
        fork_parent: null,
        fork_through: null,
      },
      records: [],
      commits: [],
      readings: [],
      labels: [{ message_id: messageID, ordinal: 77, seq: 17 }],
    }
    const payload = {
      info: { ...template.data, id },
      messages: [{ id: messageID, type: "synthetic", text: "managed", time: { created: 1 } }],
      acfContext: snapshot,
    }
    yield* request("/api/experimental/session/import", payload)
    const exported = Schema.decodeUnknownSync(TransferResponse)(
      yield* request(`/api/experimental/session/${id}/export`),
    )
    expect(exported.data.acfContext).toEqual(snapshot)
    expect(exported.data.messages.map((row) => row.id)).toEqual([messageID])
    const sanitized = yield* request(`/api/experimental/session/${id}/export?sanitize=true`)
    expect(sanitized).toMatchObject({ data: { messages: [{ text: `[redacted:synthetic:${messageID}]` }] } })
    expect(JSON.stringify(sanitized)).not.toContain("owner state")
    expect(Schema.decodeUnknownSync(TransferResponse)(sanitized).data.acfContext).toBeUndefined()
    const badID = Session.ID.create()
    expect(
      yield* request(
        "/api/experimental/session/import",
        {
          ...payload,
          info: { ...payload.info, id: badID },
          acfContext: { ...snapshot, seqs: [] },
        },
        400,
      ),
    ).toMatchObject({ _tag: "InvalidRequestError" })
    yield* request(`/api/session/${badID}`, undefined, 404)
  }).pipe(Effect.scoped),
)

it.live("rejects an invalid imported message without creating the session", () =>
  Effect.gen(function* () {
    const request = yield* setup
    const template = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", {}))
    const id = Session.ID.create()
    const error = yield* request(
      "/api/experimental/session/import",
      { info: { ...template.data, id }, messages: [{ id: "msg_invalid", type: "assistant" }] },
      400,
    )
    expect(error).toMatchObject({
      _tag: "InvalidRequestError",
      kind: "Payload",
      message: expect.stringContaining(`["messages"][0]`),
    })
    expect(yield* request(`/api/session/${id}`, undefined, 404)).toMatchObject({ _tag: "SessionNotFoundError" })
  }).pipe(Effect.scoped),
)
;["missing", "self"].forEach((parent) => {
  it.live(`rejects a ${parent} parent without creating the imported session`, () =>
    Effect.gen(function* () {
      const request = yield* setup
      const template = Schema.decodeUnknownSync(SessionResponse)(yield* request("/api/session", {}))
      const id = Session.ID.create()
      const parentID = parent === "self" ? id : Session.ID.create()
      const error = yield* request(
        "/api/experimental/session/import",
        { info: { ...template.data, id, parentID }, messages: [] },
        404,
      )
      expect(error).toMatchObject({ _tag: "SessionNotFoundError", sessionID: parentID })
      expect(yield* request(`/api/session/${id}`, undefined, 404)).toMatchObject({
        _tag: "SessionNotFoundError",
        sessionID: id,
      })
    }).pipe(Effect.scoped),
  )
})
