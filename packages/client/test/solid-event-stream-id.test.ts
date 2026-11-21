// ACF: CP-int-017. A TUI plugin's read of its own event-stream subscription ID (`ctx.data.experimental.eventStream.id`),
// through the real server process, its /api/event route and the promise client the TUI connects with.
import { expect } from "bun:test"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { createRoot } from "solid-js"
import { ServerProcess } from "../../server/src/process"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createClientConnection, createData } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"

const headers = { authorization: `Basic ${btoa("opencode:secret")}` }

type Info = { readonly count?: number; readonly ids?: ReadonlyArray<string> }

/** The console's rule (CP-int-017), with the spanning-change check: the same own ID before and after the read. */
const onlyOwn = (before: string | undefined, info: Info, after: string | undefined) =>
  before !== undefined && before === after && info.count === 1 && info.ids?.length === 1 && info.ids[0] === before

const until = async (check: () => boolean, timeout = 20_000) => {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await Bun.sleep(5)
  }
}

const boot = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-event-stream-id-")
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: { directory: tmp.path, project: false },
  })
  const base = HttpServer.formatAddress(server.address)
  const info = async (): Promise<Info> => {
    const body = (await (await fetch(new URL("/api/info", base), { headers })).json()) as {
      experimental?: { eventStreamClients?: number; eventStreamIDs?: string[] }
    }
    return { count: body.experimental?.eventStreamClients, ids: body.experimental?.eventStreamIDs }
  }
  const settled = async (check: (state: Info) => boolean) => {
    const deadline = Date.now() + 20_000
    for (;;) {
      const state = await info()
      if (check(state)) return state
      if (Date.now() > deadline) throw new Error(`server info did not settle: ${JSON.stringify(state)}`)
      await Bun.sleep(25)
    }
  }

  // A window: the TUI's connection and data store, as tui/src/context/client.tsx and data.tsx build them. `resync`
  // drops its live stream so the connection reconnects, as a network change or a stall would.
  const window = (transport: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = fetch) => {
    const seen: OpenCodeEvent[] = []
    const listeners = new Set<(event: OpenCodeEvent) => void>()
    const wrapped = Object.assign((input: RequestInfo | URL, init?: RequestInit) => transport(input, init), {
      preconnect: fetch.preconnect,
    })
    const api = OpenCode.make({ baseUrl: base, headers, fetch: wrapped })
    return createRoot((dispose) => {
      const connection = createClientConnection(api, {
        flushInterval: 0,
        onEvent: (event) => {
          seen.push(event)
          listeners.forEach((listener) => listener(event))
        },
      })
      const data = createData({
        api: () => api,
        event: {
          on: (type, handler) => {
            const listener = (event: OpenCodeEvent) => {
              if (event.type === type) handler(event as never)
            }
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          listen: (handler) => {
            const listener = (event: OpenCodeEvent) => handler({ name: event.type, details: event })
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        },
        connection,
        directory: tmp.path,
      })
      return { connection, data, seen, listeners, dispose }
    })
  }
  return { info, settled, window }
})

it.live(
  "a first window that never reconnects still reads its own ID, though a listener added after connecting saw no frame",
  () =>
    Effect.gen(function* () {
      const { info, window } = yield* boot
      const a = window()
      try {
        // The plugin loads after the first frame has been delivered: its server.connected listener never fires.
        yield* Effect.promise(() =>
          until(
            () => a.connection.status() === "connected" && a.seen.some((event) => event.type === "server.connected"),
          ),
        )
        let late = 0
        const off = a.data.on("server.connected", () => late++)
        yield* Effect.promise(() => Bun.sleep(100))
        off()
        expect(late).toBe(0)
        // The retained read still has the ID, and it is the one stream server info lists.
        const before = a.data.experimental.eventStream.id()
        expect(before).toMatch(/^evs_[0-9a-f]{32}$/)
        const state = yield* Effect.promise(info)
        const after = a.data.experimental.eventStream.id()
        expect(state).toEqual({ count: 1, ids: [before!] })
        expect(onlyOwn(before, state, after)).toBe(true)
        // The read is the connection's own: the first frame the store received carried the same ID.
        const first = a.seen.find((event) => event.type === "server.connected")
        expect(first?.type === "server.connected" && first.data.experimental?.subscription).toBe(before)
      } finally {
        a.dispose()
      }
    }),
  60_000,
)

it.live(
  "with A gone and B alone the count is 1 but the one ID is not A's, so A's last sample does not qualify",
  () =>
    Effect.gen(function* () {
      const { settled, window } = yield* boot
      const a = window()
      const b = window()
      try {
        yield* Effect.promise(() =>
          until(() => a.connection.status() === "connected" && b.connection.status() === "connected"),
        )
        const sampleA = a.data.experimental.eventStream.id()
        const idB = b.data.experimental.eventStream.id()
        expect(sampleA).not.toBe(idB)

        a.dispose()
        // Stopping clears the read at once, not only once the aborted reader has finished.
        expect(a.data.experimental.eventStream.id()).toBeUndefined()
        const state = yield* Effect.promise(() => settled((value) => value.count === 1))
        // A count-only rule would offer Stop here; the ID shows the stream left is B's.
        expect(state).toEqual({ count: 1, ids: [idB!] })
        expect(onlyOwn(sampleA, state, sampleA)).toBe(false)
        expect(onlyOwn(idB, state, b.data.experimental.eventStream.id())).toBe(true)
      } finally {
        a.dispose()
        b.dispose()
      }
    }),
  60_000,
)

it.live(
  "a first frame whose ID is malformed or missing leaves the read undefined while the stream is connected",
  () =>
    Effect.gen(function* () {
      const { window } = yield* boot
      const frames: Record<string, unknown>[] = [
        { data: { experimental: { subscription: "ses_looks_like_a_session" } } },
        { data: { experimental: { subscription: `evs_${"G".repeat(32)}` } } },
        { data: {} }, // an older server's frame
        {}, // no data at all: the promise client does not validate frames, and this must not end the stream
        { data: null },
      ]
      for (const shape of frames) {
        // Only the event stream is replaced: a frame the server would never send, on an otherwise live connection.
        const a = window(async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (url.pathname !== "/api/event") return fetch(input, init)
          const frame = { id: "evt_test", created: 0, type: "server.connected", ...shape }
          // Held open after the frame, so the connection stays connected and nothing clears the read but validation.
          const body = new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)),
          })
          init?.signal?.addEventListener("abort", () => body.cancel().catch(() => undefined))
          return new Response(body, { headers: { "content-type": "text/event-stream" } })
        })
        try {
          yield* Effect.promise(() =>
            until(
              () => a.connection.status() === "connected" && a.seen.some((event) => event.type === "server.connected"),
            ),
          )
          expect(a.data.experimental.eventStream.id()).toBeUndefined()
          // Still connected a moment later: the frame did not send the connection into reconnecting.
          yield* Effect.promise(() => Bun.sleep(50))
          expect(a.connection.status()).toBe("connected")
          expect(a.connection.attempt()).toBe(0)
        } finally {
          a.dispose()
        }
      }
    }),
  60_000,
)

it.live(
  "a reconnect clears the ID until the new stream's first frame; the new ID differs and the old no longer matches",
  () =>
    Effect.gen(function* () {
      const { info, settled, window } = yield* boot
      // Hold the reconnect's event request at a gate, so the time between streams can be observed.
      let requests = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      const a = window(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.pathname === "/api/event" && ++requests > 1) await gate
        return fetch(input, init)
      })
      try {
        yield* Effect.promise(() => until(() => a.connection.status() === "connected"))
        const old = a.data.experimental.eventStream.id()
        expect(old).toMatch(/^evs_[0-9a-f]{32}$/)

        a.connection.internal.resync("test reconnect")
        yield* Effect.promise(() => until(() => requests === 2))
        // Between streams the read is cleared: a sample spanning the change cannot pair the old ID with a later read.
        expect(a.connection.status()).not.toBe("connected")
        expect(a.data.experimental.eventStream.id()).toBeUndefined()
        const between = yield* Effect.promise(() => settled((value) => value.count === 0))
        expect(onlyOwn(old, between, a.data.experimental.eventStream.id())).toBe(false)

        release()
        yield* Effect.promise(() => until(() => a.connection.status() === "connected"))
        const fresh = a.data.experimental.eventStream.id()
        expect(fresh).toMatch(/^evs_[0-9a-f]{32}$/)
        expect(fresh).not.toBe(old)

        const state = yield* Effect.promise(() => settled((value) => value.count === 1 && value.ids?.[0] === fresh))
        expect(state.ids).not.toContain(old)
        expect(onlyOwn(old, state, fresh)).toBe(false)
        expect(onlyOwn(fresh, yield* Effect.promise(info), a.data.experimental.eventStream.id())).toBe(true)
      } finally {
        a.dispose()
      }
    }),
  60_000,
)
