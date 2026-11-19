// CP-ocp-109: the subscription usage route, its query, and what a client sees from a server without it.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const server = Effect.gen(function* () {
  const dir = (yield* tmpdirScoped("opencode-usage-subscription-")).path
  const global = path.join(dir, "global")
  yield* Effect.promise(() => fs.mkdir(global))
  const handler = yield* ServerFetch.make({
    database: { path: ":memory:" },
    config: { directory: global },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  return { dir, handler }
})

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("answers the subscription state without a sign-in and validates the refresh flag", () =>
  Effect.gen(function* () {
    const { dir, handler } = yield* server
    const get = (route: string) =>
      Effect.promise(async () => {
        const url = new URL(route, "http://opencode.local")
        url.searchParams.set("location[directory]", dir)
        const response = await handler(new Request(url))
        return { status: response.status, body: (await response.json()) as { data?: unknown } }
      })

    for (const query of ["", "?refresh=true", "?refresh=false"]) {
      const result = yield* get(`/api/experimental/usage/subscription/openai${query}`)
      expect(result.status).toBe(200)
      expect(result.body.data).toEqual({ state: "not_signed_in", windows: [], sampledAt: 0 })
    }
    expect((yield* get("/api/experimental/usage/subscription/anthropic?refresh=true")).body.data).toMatchObject({
      state: "unsupported",
      windows: [],
    })
    expect((yield* get("/api/experimental/usage/subscription/openai?refresh=maybe")).status).toBe(400)

    const api = client(handler)
    const answer = yield* Effect.promise(() =>
      api.experimental.usage.subscription({ providerID: "openai", refresh: true, location: { directory: dir } }),
    )
    expect(answer.data).toEqual({ state: "not_signed_in", windows: [], sampledAt: 0 })
  }),
)

it.live("a server without the route answers a bare 404, which the client reports with its status", () =>
  Effect.gen(function* () {
    const { dir, handler } = yield* server
    // A Core without CP-ocp-109 has no such route: it answers exactly as this server answers any unknown path.
    const old = (request: Request) => {
      const url = new URL(request.url)
      url.pathname = url.pathname.replace("/usage/subscription/", "/usage/absent/")
      return handler(new Request(url, request))
    }
    const url = new URL("/api/experimental/usage/absent/openai", "http://opencode.local")
    url.searchParams.set("location[directory]", dir)
    const response = yield* Effect.promise(() => old(new Request(url)))
    expect({
      status: response.status,
      type: response.headers.get("content-type"),
      body: yield* Effect.promise(() => response.text()),
    }).toEqual({ status: 404, type: null, body: "" })

    const failure = (fetch: (request: Request) => Promise<Response>) =>
      Effect.promise(() =>
        client(fetch)
          .experimental.usage.subscription({ providerID: "openai", location: { directory: dir } })
          .then(
            () => undefined,
            (cause: unknown) => cause,
          ),
      )
    // The 404 is a declared status (an unknown location also answers 404, with a JSON body), but this one has no
    // JSON body, so the client reports the status itself. Earlier clients read the empty body and failed with a
    // detail-less "UnsupportedContentType"; a consumer that detects an older Core should accept either signature.
    expect(yield* failure(old)).toMatchObject({
      name: "ClientError",
      reason: "UnexpectedStatus",
      message: "UnexpectedStatus: 404",
      cause: { status: 404 },
    })
    // Something else answering for a present seam, such as a proxy's HTML page, names its content type.
    const proxy = async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } })
    expect(yield* failure(proxy)).toMatchObject({
      name: "ClientError",
      reason: "UnsupportedContentType",
      message: "UnsupportedContentType: text/html",
    })
  }),
)
