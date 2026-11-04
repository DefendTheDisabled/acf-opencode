import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("context status stays readable while release and re-enroll routes return 404", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      ),
    )
    expect(created.status).toBe(200)
    const session = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.toEncoded(Session.Info) }))(
      yield* Effect.promise(() => created.json()),
    ).data
    const status = yield* Effect.promise(() =>
      handler(new Request(`http://opencode.local/api/experimental/session/${session.id}/context/status`)),
    )
    expect(status.status).toBe(200)
    expect(yield* Effect.promise(() => status.json())).toMatchObject({ data: { enrolled: false, status: "absent" } })
    for (const [route, body] of [
      ["release", { mode: "preview" }],
      ["release", { mode: "confirm" }],
      ["reenroll", {}],
    ] as const) {
      const response = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local/api/experimental/session/${session.id}/context/${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      )
      expect(response.status).toBe(404)
    }
  }).pipe(Effect.scoped),
)
