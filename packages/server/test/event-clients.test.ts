// ACF: CP-int-017. Server info's experimental event-stream count and live subscription IDs, through the real server
// process on a loopback socket: the routes, the shared EventFeed and the Node HTTP stack the background service runs.
import { expect } from "bun:test"
import { Event } from "@opencode/schema/event"
import { Location } from "@opencode/schema/location"
import { Effect, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer } from "effect/http"
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const headers = { authorization: `Basic ${btoa("opencode:secret")}` }

// The replies this test reads, validated rather than cast; the fields stay optional, as the protocol declares them.
const Info = Schema.Struct({
  pid: Schema.Number,
  experimental: Schema.optional(
    Schema.Struct({
      eventStreamClients: Schema.optional(Schema.Number),
      eventStreamIDs: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
})
const decodeInfo = Schema.decodeUnknownEffect(Info)
const ConnectedFrame = Schema.Struct({
  type: Schema.Literal("server.connected"),
  data: Schema.Struct({ experimental: Schema.Struct({ subscription: Schema.String }) }),
})
const decodeConnected = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectedFrame))

interface Stream_ {
  /** The ID from this stream's first `server.connected` frame. */
  readonly id: string
  readonly first: string
  readonly close: () => void
}

/** The console's rule (CP-int-017): offer Stop only when its own latest ID is the one stream the server holds. */
const onlyOwn = (own: string, info: { readonly count?: number; readonly ids?: ReadonlyArray<string> }) =>
  info.count === 1 && info.ids?.length === 1 && info.ids[0] === own

const boot = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-event-clients-")
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    app: { version: "test-version" },
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: { directory: tmp.path, project: false },
  })
  const base = HttpServer.formatAddress(server.address)

  const info = Effect.promise(() =>
    fetch(new URL("/api/info", base), { headers }).then((response) => {
      expect(response.status).toBe(200)
      return response.json() as Promise<unknown>
    }),
  ).pipe(
    Effect.flatMap(decodeInfo),
    Effect.map((info) => ({ count: info.experimental?.eventStreamClients, ids: info.experimental?.eventStreamIDs })),
  )

  // Resolves once the first frame has arrived; the server writes it only after it has subscribed. Closing aborts the
  // request, so the server sees the connection end as a real client's disconnect.
  const open = (query = "") =>
    Effect.acquireRelease(
      Effect.promise(async (): Promise<Stream_> => {
        const controller = new AbortController()
        const response = await fetch(new URL(`/api/event${query}`, base), { headers, signal: controller.signal })
        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).toContain("text/event-stream")
        const reader = response.body!.getReader()
        const decoder = new TextDecoder()
        let text = ""
        let line: string | undefined
        while (line === undefined) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error("event stream ended before its first data frame")
          text += decoder.decode(chunk.value, { stream: true })
          line = text.split("\n").find((entry) => entry.startsWith("data: ") && text.includes(`${entry}\n\n`))
        }
        const first = line.slice("data: ".length)
        let closed = false
        return {
          id: decodeConnected(first).data.experimental.subscription,
          first,
          close: () => {
            if (closed) return
            closed = true
            controller.abort()
          },
        }
      }),
      (stream) => Effect.sync(() => stream.close()),
    )

  // The count is advisory: a disconnect is seen once the server observes the close or a failed write. A request abort
  // on loopback is seen at once; poll within a generous bound, and return how long it took.
  const settle = (until: (state: { readonly count?: number; readonly ids?: ReadonlyArray<string> }) => boolean) =>
    Effect.gen(function* () {
      const started = Date.now()
      while (Date.now() - started < 20_000) {
        if (until(yield* info)) return Date.now() - started
        yield* Effect.sleep("25 millis")
      }
      return yield* Effect.die(new Error(`server info did not settle within 20 s: ${JSON.stringify(yield* info)}`))
    })

  const ordinary = (route: string) =>
    Effect.promise(() => {
      const url = new URL(route, base)
      url.searchParams.set("location[directory]", tmp.path)
      return fetch(url, { headers }).then(async (response) => {
        await response.arrayBuffer()
        return response.status
      })
    })

  return { base, info, open, settle, ordinary }
})

it.live(
  "server info counts and lists each open /api/event stream, typed or not; info and ordinary requests are not counted",
  () =>
    Effect.gen(function* () {
      const { info, open, ordinary } = yield* boot
      expect(yield* info).toEqual({ count: 0, ids: [] })
      // Confusable controls: the info call itself and an ordinary request leave no stream behind.
      for (let i = 0; i < 3; i++) expect(yield* info).toEqual({ count: 0, ids: [] })
      expect(yield* ordinary("/api/agent")).toBe(200)
      expect(yield* info).toEqual({ count: 0, ids: [] })

      const a = yield* open()
      expect(a.id).toMatch(/^evs_[0-9a-f]{32}$/)
      expect(yield* info).toEqual({ count: 1, ids: [a.id] })
      const typed = yield* open("?types=session.created")
      expect(yield* info).toEqual({ count: 2, ids: [a.id, typed.id] })
      const c = yield* open()
      expect(new Set([a.id, typed.id, c.id]).size).toBe(3)
      expect(yield* info).toEqual({ count: 3, ids: [a.id, typed.id, c.id] })

      // An ordinary request while streams are open is still not one of them.
      expect(yield* ordinary("/api/agent")).toBe(200)
      expect((yield* info).count).toBe(3)
    }),
  30_000,
)

it.live(
  "closing a stream removes its ID and drops the count within a bounded wait; closing all leaves none",
  () =>
    Effect.gen(function* () {
      const { info, open, settle } = yield* boot
      const first = yield* open()
      const typed = yield* open("?types=session.created")
      const third = yield* open()
      expect((yield* info).count).toBe(3)

      typed.close()
      const one = yield* settle((state) => state.count === 2)
      expect(yield* info).toEqual({ count: 2, ids: [first.id, third.id] })
      first.close()
      third.close()
      const rest = yield* settle((state) => state.count === 0)
      expect(yield* info).toEqual({ count: 0, ids: [] })
      yield* Effect.logInfo("event-stream disconnects noticed", { oneMillis: one, restMillis: rest })
    }),
  60_000,
)

it.live(
  "the console's rule: after its own stream A closes, the one stream left is not A; a reconnect brings a new ID",
  () =>
    Effect.gen(function* () {
      const { info, open, settle } = yield* boot
      const a = yield* open() // the console's own stream
      const b = yield* open() // someone else's
      expect(onlyOwn(a.id, yield* info)).toBe(false)

      a.close()
      yield* settle((state) => state.count === 1)
      const left = yield* info
      // Count 1 alone would pass a count-only rule; the ID shows the stream left is B, not the console's.
      expect(left).toEqual({ count: 1, ids: [b.id] })
      expect(onlyOwn(a.id, left)).toBe(false)

      const reconnected = yield* open() // the console's new stream, A'
      expect(reconnected.id).not.toBe(a.id)
      const now = yield* info
      expect(now.ids).toContain(reconnected.id)
      expect(now.ids).not.toContain(a.id)
      expect(onlyOwn(reconnected.id, now)).toBe(false)

      b.close()
      yield* settle((state) => state.count === 1)
      expect(onlyOwn(reconnected.id, yield* info)).toBe(true)
      // The stale ID never qualifies again.
      expect(onlyOwn(a.id, yield* info)).toBe(false)
    }),
  60_000,
)

// The schemas as published at 687bb9d3ed, copied verbatim, driven through the same HttpApiClient the generated
// client wraps: a client built before this change decodes the new frame and the new info, ignoring the new keys.
const Before = {
  ServerInfo: Schema.Struct({
    version: Schema.String,
    pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    hostname: Schema.optional(Schema.String),
    urls: Schema.Array(Schema.String),
    paths: Schema.Struct({ tmp: Schema.String }),
    capabilities: Schema.optional(Schema.Struct({ persistentPty: Schema.optional(Schema.Boolean) })),
  }),
  Connected: Schema.Struct({
    id: Event.ID,
    metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    location: Schema.optional(Location.PublicRef),
    type: Schema.Literal("server.connected"),
    data: Schema.Struct({}),
  }),
}
const BeforeApi = HttpApi.make("before")
  .add(
    HttpApiGroup.make("server.server").add(
      HttpApiEndpoint.get("server.info", "/api/info", { success: Before.ServerInfo }),
    ),
  )
  .add(
    HttpApiGroup.make("server.event").add(
      HttpApiEndpoint.get("event.subscribe", "/api/event", {
        success: HttpApiSchema.StreamSse({ data: Before.Connected }),
      }),
    ),
  )

it.live(
  "a client built with the 687bb9d3ed schemas still decodes the new server.connected frame and server info",
  () =>
    Effect.gen(function* () {
      const { base } = yield* boot
      const client = yield* HttpApiClient.make(BeforeApi, {
        baseUrl: base,
        transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", headers.authorization)),
      }).pipe(Effect.provide(FetchHttpClient.layer))
      const info = yield* client["server.server"]["server.info"]({})
      expect(info.pid).toBeGreaterThan(0)
      expect(info).not.toHaveProperty("experimental")
      const [first] = yield* Stream.unwrap(client["server.event"]["event.subscribe"]({})).pipe(
        Stream.take(1),
        Stream.runCollect,
      )
      // Decoded, not refused: the old schema accepts the frame. Its `data` keeps the unknown key unvalidated.
      expect(first?.type).toBe("server.connected")
      expect(first?.id).toMatch(/^evt_/)
    }),
  30_000,
)
