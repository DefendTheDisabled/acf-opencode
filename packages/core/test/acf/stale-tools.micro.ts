// Explicitly invoked qualification only; no product knobs and no raw runtime log acquisition.
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { settleStaleTools } from "@opencode/core/session/runner/llm"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Project } from "@opencode/schema/project"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Money } from "@opencode/schema/money"
import { eq } from "drizzle-orm"

const out = process.argv[2]
if (
  !out ||
  !["/cp097-stale-local/micro.json", "/cp097-stale-local/micro-final.json"].some((suffix) =>
    out.replaceAll("\\", "/").endsWith(suffix),
  )
)
  throw new Error("Exact aggregate destination required")
const id = Session.ID.make("ses_micro")
const agent = Agent.ID.make("build")
const model = { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") }
const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const output = "x".repeat(8704)
const results: unknown[] = []
const graph = () =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node]), [
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Bus.node.replace(Bus.configured({ persist: true })),
  ])
for (const count of [4400, 20000])
  for (const arm of ["full", "local"] as const) {
    const reads = { full: 0, delta: 0 }
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = (yield* Database.Service).db
          const bus = yield* Bus.Service
          const store = yield* SessionStore.Service
          const select = db.select
          const observe = <T extends object>(value: T): T =>
            new Proxy(value, {
              get(target, key) {
                // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
                const method = Reflect.get(target, key, target)
                if (typeof method !== "function") return method
                return (...args: unknown[]) => {
                  if (key === "all") {
                    if (!("toSQL" in target) || typeof target.toSQL !== "function")
                      throw new Error("Missing statement formatter")
                    const formatted = target.toSQL()
                    const statement: string = formatted.sql
                    if (statement.includes("case when exists"))
                      reads[statement.includes("with candidates") ? "delta" : "full"]++
                  }
                  const result = method.apply(target, args)
                  return result &&
                    typeof result === "object" &&
                    (typeof result.from === "function" || typeof result.all === "function")
                    ? observe(result)
                    : result
                }
              },
            })
          Object.defineProperty(db, "select", {
            configurable: true,
            // oxlint-disable-next-line no-restricted-globals -- One stand-in for every overload of select forwards its arguments as given.
            value: (...args: unknown[]) => observe(Reflect.apply(select, db, args)),
          })
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => Object.defineProperty(db, "select", { configurable: true, value: select })),
          )
          const directory = AbsolutePath.make("C:/stlocal-micro")
          yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: directory, sandboxes: [] }).run()
          yield* bus.publish(SessionEvent.Created, {
            sessionID: id,
            projectID: Project.ID.global,
            location: { directory },
            slug: "micro",
            version: "fixture",
          })
          yield* db
            .transaction(() =>
              Effect.gen(function* () {
                for (const start of Array.from({ length: Math.ceil(count / 100) }, (_, i) => i * 100)) {
                  yield* db
                    .insert(SessionMessageTable)
                    .values(
                      Array.from({ length: Math.min(100, count - start) }, (_, i) => {
                        const n = start + i + 1
                        const assistant = n % 4 !== 0
                        return {
                          id: SessionMessage.ID.make(`msg_micro_${n}`),
                          session_id: id,
                          seq: n,
                          time_created: 0,
                          time_updated: 0,
                          type: assistant ? ("assistant" as const) : ("user" as const),
                          data: assistant
                            ? {
                                agent,
                                model,
                                time: { created: 0, completed: 0 },
                                content: [
                                  {
                                    type: "tool" as const,
                                    id: `call_${n}`,
                                    name: "fixture",
                                    executed: true,
                                    time: { created: 0, ran: 0, completed: 0 },
                                    state: {
                                      status: "completed" as const,
                                      input: { unique: n },
                                      content: [{ type: "text" as const, text: output }],
                                    },
                                  },
                                ],
                              }
                            : { text: `user-${n}`, time: { created: 0 } },
                        }
                      }),
                    )
                    .run()
                    .pipe(Effect.orDie)
                }
                yield* Bus.reserveSequence(db, id, count)
              }),
            )
            .pipe(Effect.orDie)
          const reader: SessionStore.Interface =
            arm === "local"
              ? store
              : {
                  ...store,
                  prepareStaleTools: (sessionID) =>
                    store.staleTools(sessionID).pipe(Effect.map((messages) => ({ messages, complete: Effect.void }))),
                }
          const run = () => settleStaleTools(reader, bus, id)
          const samples: number[] = []
          const cpu: ReturnType<typeof process.cpuUsage>[] = []
          for (const index of Array.from({ length: 17 }, (_, i) => i)) {
            // Normal logged old-row Step.Ended, including its decode/serialization, is outside the helper timer.
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: id,
              assistantMessageID: SessionMessage.ID.make("msg_micro_1"),
              finish: "stop",
              cost: Money.USD.make(0),
              tokens,
            })
            Bun.gc(true)
            const before = process.cpuUsage()
            const started = performance.now()
            yield* run()
            const elapsed = performance.now() - started
            if (reads.full !== (arm === "full" ? index + 1 : 1)) throw new Error("Unexpected full/delta path")
            if (reads.delta !== (arm === "local" ? index : 0)) throw new Error("Unexpected delta count")
            if (index >= 2) {
              samples.push(elapsed)
              cpu.push(process.cpuUsage(before))
            }
          }
          const sorted = samples.toSorted((a, b) => a - b)
          const parts = yield* db.select().from(SessionPartTable).where(eq(SessionPartTable.session_id, id)).all()
          if (parts.length !== 0 || samples.length !== 15) throw new Error("Invalid representation/sample count")
          return {
            count,
            arm,
            primes: 2,
            samples,
            p50: sorted[7],
            p95: sorted[14],
            cpu,
            reads,
            rss: process.memoryUsage().rss,
            representation: "inline; 25% user; unique per-row input; 8704-byte completed text output",
          }
        }).pipe(Effect.provide(graph())),
      ),
    )
    results.push(result)
  }
await Bun.write(
  out,
  JSON.stringify(
    {
      executable: process.execPath,
      revision: Bun.revision,
      timer: "whole settleStaleTools helper; identical full comparator; GC/writer outside",
      results,
    },
    null,
    2,
  ),
)
console.log(JSON.stringify(results))
