export * as CodeModeFetch from "./fetch.js"

import { Extension } from "@opencode/codemode"
import { isRecord } from "@opencode/util/record"
import { Effect } from "effect"
import { Permission } from "../permission.js"
import { CodeModeExecution } from "./execution.js"

const TIMEOUT_MS = 30_000

type Init = {
  readonly method?: string
  readonly headers?: Record<string, string> | Array<[string, string]>
  readonly body?: string | Uint8Array<ArrayBuffer> | URLSearchParams
}

const fetch = (input: string | URL, init: Init = {}) =>
  Effect.gen(function* () {
    // Rules match the URL as written. The fragment is never sent, and would keep a rule for the exact URL from
    // matching.
    const url = String(input).split("#")[0]
    const parsed = URL.parse(url)
    if (parsed?.protocol === "file:")
      return yield* Effect.fail(new Error("fetch cannot be used for filesystem access."))
    // Rules match the URL, so `https://user@evil.com` would slip past a rule for `https://evil.com/*`.
    if (parsed?.username || parsed?.password)
      return yield* Effect.fail(new TypeError("fetch cannot be used with credentials in the URL."))
    const execution = yield* CodeModeExecution.Service
    const permission = yield* Permission.Service
    const source = { type: "tool" as const, messageID: execution.messageID, id: execution.id }
    // The same rules as the webfetch tool, so a URL denied there is denied here.
    yield* permission
      .assert({
        action: "webfetch",
        resources: [url],
        save: Permission.site(url),
        metadata: display([input, init]),
        sessionID: execution.sessionID,
        agent: execution.agent,
        source,
      })
      .pipe(
        // The feedback is the user talking to the model, so it must reach the program as the error's message.
        Effect.catchTag("Permission.CorrectedError", (error) =>
          Effect.fail(new Error(`The user rejected fetching ${url}: ${error.feedback}`)),
        ),
      )
    // ACF: upstream-early #60502. Redirects are followed here so each new URL meets the same deny rules as the
    // webfetch tool's hops. Unlike upstream, only the init's method, headers and body reach globalThis.fetch (as
    // before), and a redirect response's body is cancelled (upstream's a8dde001d3 does that too).
    const check = (next: string) =>
      permission.assertNotDenied({
        action: "webfetch",
        resources: [next],
        metadata: { ...display([next, init]), redirectedFrom: url },
        sessionID: execution.sessionID,
        agent: execution.agent,
        source,
      })
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const follow = (
      target: string,
      request: Init,
      redirects: number,
    ): Effect.Effect<{ response: Response; url: string; redirects: number }, unknown> =>
      Effect.tryPromise({
        try: () =>
          globalThis.fetch(target, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            redirect: "manual",
            signal,
          }),
        catch: (error) => error,
      }).pipe(
        Effect.flatMap((response) => {
          const location = response.headers.get("location")
          if (!redirectStatuses.has(response.status) || location === null)
            return Effect.succeed({ response, url: target, redirects })
          return Effect.tryPromise({ try: async () => response.body?.cancel(), catch: (error) => error }).pipe(
            Effect.andThen(() => {
              if (redirects >= MAX_REDIRECTS)
                return Effect.fail(new Error(`Too many redirects (more than ${MAX_REDIRECTS})`))
              const next = new URL(location, target)
              if (next.protocol !== "http:" && next.protocol !== "https:")
                return Effect.fail(new Error(`fetch cannot follow a redirect to ${next.protocol} URLs.`))
              if (next.username || next.password)
                return Effect.fail(new Error("fetch cannot follow a redirect with credentials in the URL."))
              next.hash = ""
              return check(next.href).pipe(
                Effect.andThen(follow(next.href, redirected(request, response.status, target, next), redirects + 1)),
              )
            }),
          )
        }),
      )
    const result = yield* follow(url, init, 0)
    return yield* Effect.tryPromise({ try: () => read(result), catch: (error) => error })
  })

export const MAX_REDIRECTS = 20
const redirectStatuses = new Set([301, 302, 303, 307, 308])

// The request a browser sends after a redirect: 303, and 301/302 after a POST, become a GET without a body, and
// credentials are not sent to another origin.
const redirected = (request: Init, status: number, from: string, to: URL): Init => {
  const method = request.method?.toUpperCase() ?? "GET"
  const toGet = status === 303 ? method !== "HEAD" : (status === 301 || status === 302) && method === "POST"
  const headers = new Headers(request.headers)
  if (toGet)
    ["content-type", "content-length", "content-encoding", "content-language", "content-location"].forEach((name) =>
      headers.delete(name),
    )
  if (new URL(from).origin !== to.origin)
    ["authorization", "cookie", "proxy-authorization"].forEach((name) => headers.delete(name))
  return {
    method: toGet ? "GET" : request.method,
    headers: Array.from(headers),
    body: toGet ? undefined : request.body,
  }
}

const read = async (result: { response: Response; url: string; redirects: number }) => {
  const response = result.response
  const bytes = await response.bytes()
  const headers = Object.fromEntries(response.headers)
  const text = () => new TextDecoder().decode(bytes)
  return {
    // ACF: the URL fetch itself reports for the response, as before redirects were followed here; only the rules see
    // the URL as written. A response that reports none (one not made by fetch) keeps the URL it was requested with.
    url: response.url || result.url,
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    redirected: result.redirects > 0,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
      has: (name: string) => name.toLowerCase() in headers,
      entries: () => Object.entries(headers),
    },
    text: async () => text(),
    json: async () => JSON.parse(text()) as unknown,
    bytes: async () => bytes,
  }
}

export const extension = Extension.make({ name: "fetch", globals: { fetch: Extension.async(fetch) } })

/** What to show for a fetch call: its method and URL. */
export const display = (args: ReadonlyArray<unknown>) => {
  const [input, init] = args
  const method = isRecord(init) && typeof init.method === "string" ? init.method.toUpperCase() : "GET"
  return { method, url: String(input) }
}
