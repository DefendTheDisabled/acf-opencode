// CP-ocp-097 section 3.14 through the production wiring: real routes, host, plugin adapter and Session.shell, with an
// Effect plugin and a Promise plugin both observing `create.before`. The routes run in process through the web handler:
// no socket, in-memory database, no network or credentials.
import { expect, test } from "bun:test"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Plugin } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Shell } from "@opencode/schema/shell"
import { Context, Effect, Layer, Schedule, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

// A client claiming to be the agent shell tool, in the shape `ShellCreateBefore["source"]` has.
const forged = { type: "tool", sessionID: "ses_forged", messageID: "msg_forged", callID: "call_forged" }

interface Seen {
  readonly source: unknown
  readonly present: boolean
}

// The replies this test reads, validated rather than cast. Decoding drops keys a schema does not list, so the shell
// reply lists `source` as optional and unknown: a reply that echoed a client's field would carry it into the check
// below instead of having it stripped first.
const ShellReply = Schema.Struct({
  data: Schema.Struct({ id: Shell.ID, status: Shell.Status, source: Schema.optionalKey(Schema.Unknown) }),
})
const SessionReply = Schema.Struct({ data: Schema.Struct({ id: Session.ID }) })
const MessagesReply = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: SessionMessage.ID, type: Schema.String })),
})
const decodeShellReply = Schema.decodeUnknownEffect(ShellReply)
const decodeSessionReply = Schema.decodeUnknownEffect(SessionReply)
const decodeMessagesReply = Schema.decodeUnknownEffect(MessagesReply)

// `Response.json()` is untyped; the body stays `unknown` until a schema above has decoded it.
const jsonBody = (response: Response) => Effect.promise(() => response.json().then((value: unknown) => value))
const shellReply = (response: Response) => jsonBody(response).pipe(Effect.flatMap(decodeShellReply))
const sessionReply = (response: Response) => jsonBody(response).pipe(Effect.flatMap(decodeSessionReply))
const messagesReply = (response: Response) => jsonBody(response).pipe(Effect.flatMap(decodeMessagesReply))

const boot = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-shell-source-")
  const effectSaw: Seen[] = []
  const promiseSaw: Seen[] = []
  const context = yield* Layer.build(
    createRoutes({
      password: "secret",
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false },
    }).pipe(Layer.provide(HttpServer.layerServices)),
  )
  const sdk = Context.get(context, SdkPlugins.Service)
  yield* sdk.register(
    Plugin.define({
      id: "shell-source-effect",
      effect: (ctx) =>
        ctx.shell
          .hook("create.before", (event) =>
            Effect.sync(() => void effectSaw.push({ source: event.source, present: "source" in event })),
          )
          .pipe(Effect.asVoid),
    }),
  )
  yield* sdk.register(
    fromPromise({
      id: "shell-source-promise",
      async setup(ctx) {
        await ctx.shell.hook("create.before", (event) => {
          promiseSaw.push({ source: event.source, present: "source" in event })
        })
      },
    }),
  )

  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  const request = (method: "GET" | "POST", route: string, body?: unknown) =>
    Effect.promise((signal) => {
      const url = new URL(route, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return handler(
        new Request(url, {
          method,
          headers: {
            authorization: `Basic ${btoa("opencode:secret")}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
        }),
      )
    })
  const settle = (id: string) =>
    request("GET", `/api/shell/${id}`).pipe(
      Effect.flatMap(shellReply),
      Effect.repeat({ until: (reply) => reply.data.status !== "running", schedule: Schedule.spaced("25 millis") }),
      Effect.timeout("10 seconds"),
    )

  // The shell route does not wait for plugin activation, but the agent list does: the hooks are registered by then.
  expect((yield* request("GET", "/api/agent")).status).toBe(200)
  return { tmp, request, settle, effectSaw, promiseSaw }
})

test("the shell reply schema keeps a stray source, so the route test's absence check on a reply can fail", () => {
  const decode = Schema.decodeUnknownSync(ShellReply)
  expect(decode({ data: { id: "sh_stray", status: "exited", source: forged } }).data).toHaveProperty("source", forged)
  expect(decode({ data: { id: "sh_clean", status: "exited" } }).data).not.toHaveProperty("source")
})

it.live(
  "the HTTP shell route leaves create.before's source absent, even when a client sends one",
  () =>
    Effect.gen(function* () {
      const { request, settle, effectSaw, promiseSaw } = yield* boot

      const plain = yield* request("POST", "/api/shell", { command: "echo ok" })
      expect(plain.status).toBe(200)
      yield* settle((yield* shellReply(plain)).data.id)

      const claimed = yield* request("POST", "/api/shell", { command: "echo ok", source: forged })
      expect(claimed.status).toBe(200)
      const created = (yield* shellReply(claimed)).data
      // The client's field is not part of the created shell's record either.
      expect(created).not.toHaveProperty("source")
      yield* settle(created.id)

      // One hook call per request, none carrying a source, in both plugin forms.
      expect(effectSaw).toEqual([
        { present: false, source: undefined },
        { present: false, source: undefined },
      ])
      expect(promiseSaw).toEqual(effectSaw)
    }),
  30_000,
)

it.live(
  "a ! shell run through the session route reaches both plugin forms with its session and its row's message ID",
  () =>
    Effect.gen(function* () {
      const { tmp, request, effectSaw, promiseSaw } = yield* boot

      const created = yield* request("POST", "/api/session", {
        title: "shell source",
        location: { directory: tmp.path },
      })
      expect(created.status).toBe(200)
      const session = (yield* sessionReply(created)).data
      const supplied = SessionMessage.ID.make("msg_http_supplied")
      // The route answers when the shell has ended, so each hook call is complete before the next request.
      for (const body of [{ command: "echo ok" }, { id: supplied, command: "echo ok" }]) {
        expect((yield* request("POST", `/api/session/${session.id}/shell`, body)).status).toBe(204)
      }

      const listed = yield* request("GET", `/api/session/${session.id}/message?order=asc`)
      expect(listed.status).toBe(200)
      const rows = (yield* messagesReply(listed)).data
      expect(rows.map((row) => row.type)).toEqual(["shell", "shell"])
      expect(rows[1]?.id).toBe(supplied)

      // Each hook saw the ID its message row then received: the generated one, and the client-supplied one.
      const expected = rows.map((row) => ({
        present: true,
        source: { type: "session", sessionID: session.id, messageID: row.id },
      }))
      expect(effectSaw).toEqual(expected)
      expect(promiseSaw).toEqual(expected)
    }),
  30_000,
)
