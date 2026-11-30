// ACF: CP-int-017 (V2-81), v2.4.3 merge. The wire names of an event stream's two IDs, which differ from EventFeed's
// field names on purpose: the subscription's `id` (upstream's address, #63998) goes out as the first frame's `stream`
// and is the ID experimental.space accepts; its `subscription` (ACF's evs_ ID) goes out as
// `experimental.subscription` and is the only ID server info lists. ISC's stop gate and the TUI host's
// `experimental.eventStream.id()` read the evs_ ID, so a swap of the two must fail here, not reach them.
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const authorization = `Basic ${btoa("opencode:secret")}`
const subscriptionID = /^evs_[0-9a-f]{32}$/u
const address = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const open = async (handler: (request: Request) => Promise<Response>) => {
  const response = await handler(new Request("http://opencode.local/api/event", { headers: { authorization } }))
  expect(response.status).toBe(200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  while (!buffer.includes("\n\n")) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error("event stream closed before its first frame")
    buffer += chunk.value
  }
  const first = buffer.split("\n\n")[0]!
  expect(first.startsWith("data: ")).toBe(true)
  const frame = JSON.parse(first.slice("data: ".length)) as {
    readonly id: string
    readonly type: string
    readonly data: unknown
  }
  return { frame, close: () => reader.cancel() }
}

it.live("an event stream's first frame names its address `stream` and its listed ID `experimental.subscription`", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-event-stream-ids-")).path
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      password: "secret",
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: dir, project: false, claude: false, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      headers: { authorization },
      fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const info = async () => {
      const response = await handler(new Request("http://opencode.local/api/info", { headers: { authorization } }))
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        readonly experimental?: { readonly eventStreamClients?: number; readonly eventStreamIDs?: ReadonlyArray<string> }
      }
      return { count: body.experimental?.eventStreamClients, ids: body.experimental?.eventStreamIDs }
    }

    yield* Effect.promise(async () => {
      const a = await open(handler)
      const b = await open(handler)
      // The whole frame, so a renamed, moved or added field fails here and gets a deliberate look: clients read it.
      for (const stream of [a, b])
        expect(stream.frame).toEqual({
          // The frame's own event ID, a third ID, neither of the stream's.
          id: expect.stringMatching(/^evt_/u),
          type: "server.connected",
          data: {
            stream: expect.stringMatching(address),
            experimental: { subscription: expect.stringMatching(subscriptionID) },
          },
        })
      const ids = (stream: typeof a) =>
        stream.frame.data as { readonly stream: string; readonly experimental: { readonly subscription: string } }
      expect(ids(a).stream).not.toBe(ids(b).stream)
      expect(ids(a).experimental.subscription).not.toBe(ids(b).experimental.subscription)

      // Server info lists the evs_ IDs, and never an address.
      const listed = await info()
      expect(listed.count).toBe(2)
      expect([...(listed.ids ?? [])].sort()).toEqual(
        [ids(a).experimental.subscription, ids(b).experimental.subscription].sort(),
      )

      // The address is the ID the space store attached, so an endpoint that takes a stream accepts it; the listed ID
      // is accepted by none.
      await api.experimental.space.unsubscribe({ stream: ids(a).stream, spaces: ["never"] })
      await expect(
        api.experimental.space.unsubscribe({ stream: ids(a).experimental.subscription, spaces: ["never"] }),
      ).rejects.toMatchObject({ _tag: "InvalidRequestError", kind: "stream_not_found", field: "stream" })

      await a.close()
      await b.close()
    })
  }),
)
