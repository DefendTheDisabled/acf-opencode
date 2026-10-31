// In-process HttpApi routes, no listener, model request, credentials or production database.
import { expect } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { Session } from "@opencode/core/session"
import { Bus } from "@opencode/core/bus"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Database } from "@opencode/core/database/database"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { SessionEvent } from "@opencode/schema/session-event"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

const status = Schema.Struct({
  data: Schema.Struct({ enrolled: Schema.Boolean, released: Schema.Boolean, status: Schema.String }),
})
const outcome = Schema.Struct({
  data: Schema.Struct({ ok: Schema.Boolean, reason: Schema.optionalKey(Schema.String) }),
})
const decode = <S extends Schema.Top>(schema: S, response: Response) =>
  Effect.promise(() => response.json().then((value: unknown) => value)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
  )

it.live("context routes are explicit, session-located and available without an owner; raw context stays raw", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-context-api-")
    const context = yield* Layer.build(
      createRoutes({
        password: "test-only",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: { directory: tmp.path, project: false },
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const sessions = Context.get(context, Session.Service)
    const bus = Context.get(context, Bus.Service)
    const db = Context.get(context, Database.Service).db
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      model: { providerID: Provider.ID.make("not-configured"), id: Model.ID.make("missing") },
    })
    yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "raw transcript" })
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const request = (method: "GET" | "POST", path: string, body?: unknown) =>
      Effect.promise((signal) =>
        handler(
          new Request(`http://opencode.local${path}`, {
            method,
            signal,
            headers: {
              authorization: `Basic ${btoa("opencode:test-only")}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        ),
      )
    const path = `/api/experimental/session/${session.id}/context`
    const raw = yield* request("GET", `/api/session/${session.id}/context`).pipe(
      Effect.flatMap((reply) => Effect.promise(() => reply.text())),
    )
    expect((yield* decode(status, yield* request("GET", `${path}/status`))).data).toEqual({
      enrolled: false,
      released: false,
      status: "absent",
    })
    expect((yield* decode(outcome, yield* request("POST", `${path}/reenroll`))).data).toEqual({
      ok: false,
      reason: "not-released",
    })
    yield* bus.publish(AcfContextEvent.Enrolled, {
      sessionID: session.id,
      owner: "unloaded-owner",
      api: 1,
      template: null,
    })
    const before = yield* ContextStore.session(db, session.id)
    expect((yield* request("POST", `${path}/release`, {})).status).toBe(400)
    expect((yield* request("POST", `${path}/release`, { mode: "preview" })).status).toBe(400) // explicitly unconfigured model, never a fallback model call
    expect(yield* ContextStore.session(db, session.id)).toEqual(before)
    const confirmed = yield* request("POST", `${path}/release`, { mode: "confirm" })
    expect(confirmed.status).toBe(200)
    expect((yield* decode(status, yield* request("GET", `${path}/status`))).data).toEqual({
      enrolled: true,
      released: true,
      status: "released",
    })
    expect((yield* decode(outcome, yield* request("POST", `${path}/reenroll`))).data).toEqual({ ok: true })
    expect((yield* decode(outcome, yield* request("POST", `${path}/reenroll`))).data).toEqual({
      ok: false,
      reason: "not-released",
    })
    expect(
      yield* request("GET", `/api/session/${session.id}/context`).pipe(
        Effect.flatMap((reply) => Effect.promise(() => reply.text())),
      ),
    ).toBe(raw)
    expect((yield* request("GET", "/api/experimental/session/ses_missing/context/status")).status).toBe(404)
  }),
)
