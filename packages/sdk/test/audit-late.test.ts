// User0545: retained data through the REAL SDK/fetch entrypoints, no provider request, socket or production state.
import { expect } from "bun:test"
import path from "node:path"
import { Database as Native } from "bun:sqlite"
import { Context, Effect } from "effect"
import { EmbeddedHost } from "../src/internal/host"
import { ServerFetch } from "../../server/src/fetch"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

for (const venue of ["sdk", "fetch"] as const)
  for (const enabled of [false, true])
    it.live(
      `V1 ${venue} retained-data ${enabled ? "explicit enabled-node positive" : "default-disabled control"}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped("late-venue-")).path
          const options = {
            database: { path: path.join(root, "native.db") },
            config: {
              directory: path.join(root, "config"),
              project: false,
              content: JSON.stringify({ experimental: { interlink: { enabled: true } } }),
            },
            models: { fetch: false },
            fs: { filewatcher: false },
          }
          const loc = Location.Ref.make({ directory: AbsolutePath.make(root) })
          const first = yield* EmbeddedHost.create(options)
          const recipient = yield* Effect.gen(function* () {
            const session = yield* first.sessions.create({ location: loc })
            const context = yield* first.runtime.contextEffect
            const database = Context.get(context, Database.Service)
            yield* InterlinkSql.ensure(database.db)
            yield* database.db
              .insert(InterlinkSql.InterlinkTable)
              .values({
                id: SessionMessage.ID.make("msg_late_retained_input"),
                schema_version: 1,
                kind: "message",
                recipient_session: session.id,
                created: false,
                admitted: "pending",
                followups: 0,
                time_created: 1,
                payload: {
                  type: "synthetic",
                  text: "retained",
                  metadata: { source: "interlink" },
                  delivery: "steer",
                  wake: false,
                },
              })
              .run()
              .pipe(Effect.orDie)
            return session.id
          }).pipe(Effect.ensuring(Effect.promise(() => first.close())))
          const statements: string[] = []
          const query = Native.prototype.query
          Native.prototype.query = function (this: Native, statement: string) {
            statements.push(statement)
            return query.call(this, statement)
          } as typeof query
          const overrides = enabled ? [AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true }))] : []
          yield* Effect.gen(function* () {
            if (venue === "sdk") {
              const host = yield* Effect.acquireRelease(EmbeddedHost.create(options, { overrides }), (host) =>
                Effect.promise(() => host.close()),
              )
              expect(Context.get(yield* host.runtime.contextEffect, AcfInterlink.Service).enabled).toBe(enabled)
              yield* host.sessions.create({ location: loc })
              expect(yield* host.sessions.inbox(recipient)).toEqual([])
            } else {
              const handler = yield* ServerFetch.make(options, { overrides })
              const created = yield* Effect.promise(() =>
                handler(
                  new Request("http://opencode.local/api/session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ location: loc }),
                  }),
                ),
              )
              expect(created.status).toBe(200)
              const response = yield* Effect.promise(() =>
                handler(new Request(`http://opencode.local/api/session/${recipient}/inbox`)),
              )
              expect(response.status).toBe(200)
              expect(yield* Effect.promise(() => response.json())).toEqual({ data: [] })
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                Native.prototype.query = query
              }),
            ),
          )
          const privateStatements = statements.filter((statement) => statement.includes("_acf_interlink"))
          const check = new Native(options.database.path)
          const state = check.query<{ admitted: string }, []>("SELECT admitted FROM _acf_interlink").get()!.admitted
          check.close()
          console.log(
            "V1",
            JSON.stringify({ venue, enabled, privateStatements: privateStatements.length, retained: state }),
          )
          expect(state).toBe("pending")
          if (enabled) expect(privateStatements.length).toBeGreaterThan(0)
          if (!enabled) expect(privateStatements).toEqual([])
        }),
      30_000,
    )
