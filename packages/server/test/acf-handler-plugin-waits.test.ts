// ACF (e2): integration.list, rpc.call and vcs.init wait for the Location's plugins before reading what plugins
// register. Upstream removed these handler waits (#62796); ACF keeps them, unbounded as they were before v2.4.3. While
// readiness is held, each request stays pending without acting, while a control request without a wait, sent to the
// same Location after it, completes; once readiness is released, the request completes and acts. A handler without the
// wait fails this (checked by removing the wait from rpc.ts and vcs.ts).
import { existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { expect } from "bun:test"
import { Integration } from "@opencode/core/integration"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Location } from "@opencode/schema/location"
import { Rpc } from "@opencode/schema/rpc"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const Echo = Rpc.define({
  id: "acf-wait-echo",
  methods: { echo: { input: Schema.String, output: Schema.String } },
  events: {},
})

const cases = {
  "integration.list": { method: "GET", pathname: "/api/integration", status: 200 },
  "rpc.call": { method: "POST", pathname: "/api/rpc/acf-wait-echo/echo", status: 200 },
  "vcs.init": { method: "POST", pathname: "/api/vcs/init", status: 204 },
} as const

for (const [name, request] of Object.entries(cases))
  it.live(`${name} waits for the Location's plugins`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const calls: string[] = []
      // What each request does once past its wait; integration.list only reads, so its proof is the control alone.
      const acted = () =>
        name === "rpc.call" ? calls.length > 0 : name === "vcs.init" ? existsSync(path.join(tmp.path, ".git")) : undefined
      const server = yield* serveRoutes(
        {
          database: { path: ":memory:" },
          config: { directory: path.join(tmp.path, "config") },
          fs: { filewatcher: false },
          models: { fetch: false },
        },
        [
          SdkPlugins.node.replace(
            Layer.succeed(
              SdkPlugins.Service,
              SdkPlugins.Service.of({
                register: () => Effect.void,
                all: () => [
                  {
                    id: "acf-wait-echo",
                    revision: "test",
                    effect: (ctx) =>
                      ctx.rpc
                        .register(Echo, { echo: (input) => Effect.sync(() => calls.push(input)).pipe(Effect.as(input)) })
                        .pipe(Effect.asVoid, Effect.orDie),
                  },
                ],
              }),
            ),
          ),
        ],
      )
      yield* server.pluginsLoaded(tmp.path)
      const plugins = yield* Plugin.Service.pipe(
        Effect.provide(
          Context.get(server.context, LocationServiceMap.Service).get(
            Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }),
          ),
        ),
      )
      const url = new URL(request.pathname, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const send = () =>
        server.fetch(
          url,
          name === "rpc.call"
            ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hi" }) }
            : { method: request.method },
        )

      const release = yield* plugins.hold()
      yield* Effect.addFinalizer(() => release)
      const completed: Response[] = []
      const pending = yield* Effect.promise(send).pipe(
        Effect.tap((response) => Effect.sync(() => completed.push(response))),
        Effect.forkChild({ startImmediately: true }),
      )
      // The control (vcs.get has no readiness wait) reaches the same Location after the held request and completes, so
      // the Location is serving requests; the held request has neither completed nor acted.
      const control = new URL("/api/vcs", "http://opencode.local")
      control.searchParams.set("location[directory]", tmp.path)
      expect((yield* Effect.promise(() => server.fetch(control, { method: "GET" }))).status).toBe(200)
      yield* Effect.sleep("500 millis")
      expect(completed).toEqual([])
      if (acted() !== undefined) expect(acted()).toBe(false)
      yield* release
      const response = yield* Fiber.join(pending)
      expect(response.status).toBe(request.status)
      if (acted() !== undefined) expect(acted()).toBe(true)
      if (name === "rpc.call") expect(yield* Effect.promise(() => response.json())).toEqual({ output: "hi" })
    }),
  )

// ACF (e2): the operator logout route waits, at most 5 s, for the global config Location's plugins, so a sign-in
// method that registers during activation can still revoke; past the bound the row is removed anyway (204, no 503).
// The fixture plugin registers its revocable method only once `gate` opens, so its activation is genuinely pending.
for (const opened of [true, false])
  it.live(
    `credential.remove ${opened ? "waits for a sign-in method that registers during activation" : "removes the row after the 5 s bound, without a 503"}`,
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const config = path.join(tmp.path, "config")
        mkdirSync(config, { recursive: true })
        const gate = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined))
        const revoked: string[] = []
        const integrationID = "acf-revoke-fixture"
        const server = yield* serveRoutes(
          {
            database: { path: ":memory:" },
            config: { directory: config },
            fs: { filewatcher: false },
            models: { fetch: false },
          },
          [
            SdkPlugins.node.replace(
              Layer.succeed(
                SdkPlugins.Service,
                SdkPlugins.Service.of({
                  register: () => Effect.void,
                  all: () => [
                    {
                      id: "acf-revoke-fixture",
                      revision: "test",
                      effect: (ctx) =>
                        Deferred.await(gate).pipe(
                          Effect.andThen(
                            ctx.integration.transform((editor) =>
                              editor.method.update({
                                integrationID: Integration.ID.make(integrationID),
                                method: { id: Integration.MethodID.make("sign-in"), type: "oauth", label: "Sign in" },
                                authorize: () => Effect.die("unused authorize"),
                                revoke: (value) => Effect.sync(() => revoked.push(value.refresh)),
                              }),
                            ),
                          ),
                          Effect.asVoid,
                          Effect.orDie,
                        ),
                    },
                  ],
                }),
              ),
            ),
          ],
        )
        const api = (pathname: string, init?: RequestInit) =>
          Effect.promise(() => server.fetch(new URL(pathname, "http://opencode.local"), init))
        // Creating the row provisions the global config Location (its policy check), which starts activation.
        const created = yield* api("/api/credential", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            integrationID,
            value: { type: "oauth", methodID: "sign-in", access: "access", refresh: "refresh-1", expires: 1 },
          }),
        })
        expect(created.status).toBe(200)
        const id = ((yield* Effect.promise(() => created.json())) as { data: { id: string } }).data.id
        const listed = () =>
          api("/api/credential").pipe(
            Effect.flatMap((response) => Effect.promise(() => response.json() as Promise<{ data: { id: string }[] }>)),
            Effect.map((body) => body.data.map((entry) => entry.id)),
          )
        const started = Date.now()
        const completed: Response[] = []
        const pending = yield* api(`/api/credential/${id}`, { method: "DELETE" }).pipe(
          Effect.tap((response) => Effect.sync(() => completed.push(response))),
          Effect.forkChild({ startImmediately: true }),
        )
        // Control: credential.list has no wait and answers while activation is pending; the removal has not run.
        yield* Effect.sleep("500 millis")
        expect(yield* listed()).toEqual([id])
        expect(completed).toEqual([])
        expect(revoked).toEqual([])
        if (opened) yield* Deferred.succeed(gate, undefined)
        const response = yield* Fiber.join(pending)
        expect(response.status).toBe(204)
        expect(yield* listed()).toEqual([])
        expect(revoked).toEqual(opened ? ["refresh-1"] : [])
        if (!opened) expect(Date.now() - started).toBeGreaterThanOrEqual(4_500)
      }),
    20_000,
  )
