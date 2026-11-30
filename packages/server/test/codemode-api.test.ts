import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { CodeModeFetch } from "@opencode/core/codemode/fetch"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { noToolCalls } from "../../core/test/lib/tool"
import { createRoutes } from "../src/routes"

// ACF: the server still hands its in-process API to native callers with its own credential, as upstream does; what
// ACF refuses is model-run code reaching it through Code Mode's opencode:// bridge, even with the opencode_api flag
// on (CodeModeFetch.OPENCODE_REFUSED). The Code Mode call below gets the server's live API, as a session does when
// the flag is on, and must be refused without anything reaching the router.
it.live("refuses Code Mode opencode:// requests while the server's own API keeps answering with its credential", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-api-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const app = yield* Layer.build(
      createRoutes({
        app: { version: "test-version" },
        database: { path: ":memory:" },
        config: { project: false, directory: root.path },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "secret",
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    expect((yield* Effect.promise(() => handler(new Request("http://opencode.local/api/info")))).status).toBe(401)

    // The operator's own request, with the credential, is unaffected.
    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:secret")}` },
          // Everything is allowed, so only the bridge's refusal can stop the program's requests.
          body: JSON.stringify({
            location: { directory },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }),
        }),
      ).then((response) => response.json()),
    )
    const parent = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(created).data

    // A native in-process caller of the server's API is answered: the server adds its credential.
    const live = Context.get(app, CodeModeApi.Service)
    const info = yield* live
      .fetch(new Request("http://opencode.local/api/info"))
      .pipe(Effect.flatMap((response) => Effect.promise(() => response.json())))
    expect(Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(info).version).toBe("test-version")

    const sent: Array<string> = []
    const locations = Context.get(app, LocationServiceMap.Service)
    const result = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const api = Context.make(CodeModeApi.Service, {
        fetch: (request: Request) => Effect.suspend(() => (sent.push(request.url), live.fetch(request))),
      }).pipe(Context.add(Location.Service, yield* Location.Service))
      return yield* CodeModeTool.create(
        { tools: new Map() },
        () => Effect.die("The program calls no tools."),
        permission,
        undefined,
        api,
      ).execute(
        {
          code: `const errors = []
            for (const [url, init] of [
              ["opencode:///api/info"],
              ["opencode:///api/session/current"],
              ["opencode:///api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "child" }) }],
            ])
              try { await fetch(url, init); errors.push("sent") } catch (e) { errors.push(e.message) }
            return errors`,
        },
        {
          sessionID: parent.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_opencode_api"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
      )
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))

    expect(result.output.error, result.output.output).toBeUndefined()
    expect(JSON.parse(result.output.output)).toEqual([
      CodeModeFetch.OPENCODE_REFUSED,
      CodeModeFetch.OPENCODE_REFUSED,
      CodeModeFetch.OPENCODE_REFUSED,
    ])
    expect(sent).toEqual([])
  }),
)
