// ACF: CP-ocp-113 K-T-C13 and K-T-C14, the statement trace (a named gate before CP-ocp-115 9.1; C13, C14, C22).
// Native's close routes run from native's parts, on a home where K is below `stored` and on one where K is `stored`.
// Every statement Core's own client sends to bun:sqlite passes `Database.prototype.query` (@effect/sql-sqlite-bun,
// configured in `database/sqlite.bun.ts`); the trace keeps those naming Interlink's tables and the transaction
// statements. Below `stored` each route's trace is byte-equal to the one this file captured at the base, the line K
// merges into without K (first acf-main-v2 7881876820; re-captured at the v2.4.3 merge line b418ce8acc, whose SQLite
// client writes its transaction statements in capitals), committed beside it as `close-statements.base.json`; at
// `stored` it is equal but for K's one marker term. This file runs unchanged at the base: it touches K only on the
// `stored` side, through a dynamic import.
// Capture (at the base only): ACF_CAPTURE_CLOSE_STATEMENTS=<absolute file> writes the fixture instead of comparing.
import { afterAll, expect } from "bun:test"
import Sqlite from "bun:sqlite"
import { Effect, Schema } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import type { SessionMessage } from "@opencode/schema/session-message"
import { InterlinkBase } from "@opencode/core/acf/interlink/base"
import { defaults } from "@opencode/core/acf/interlink/contract"
import { InterlinkGates } from "@opencode/core/acf/interlink/gates"
import { InterlinkLifecycle } from "@opencode/core/acf/interlink/lifecycle"
import { InterlinkReads } from "@opencode/core/acf/interlink/reads"
import { InterlinkRows } from "@opencode/core/acf/interlink/rows"
import { InterlinkSend } from "@opencode/core/acf/interlink/send"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { tmpdir } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"

const routes = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionExecution.node,
      SessionInbox.node,
      Instance.node,
      Project.node,
      Job.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

// ---- the recorder: every statement text Core's client prepares while a route runs ----
const proto = Sqlite.prototype as unknown as { query: (this: Sqlite, text: string) => unknown }
const original = proto.query
let recording: string[] | undefined
proto.query = function (text: string) {
  recording?.push(text)
  return original.call(this, text)
}
const kept = (text: string) =>
  /_acf_interlink/.test(text) || /^\s*(begin|commit|rollback|savepoint|release)\b/i.test(text)
const normal = (text: string) => text.replace(/\s+/g, " ").trim()
/** The route's statements, in order: Interlink's tables and the transaction statements. */
const trace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    recording = []
    return effect
  }).pipe(
    Effect.map(() => {
      const out = (recording ?? []).filter(kept).map(normal)
      recording = undefined
      return out
    }),
  )

/** K's marker term (`il/rows.ts`, from `stored`): the only difference the gate allows. */
export const unmarked = (text: string) =>
  text.replace(
    /, "owed" = CASE WHEN peer_service IS NOT NULL (?:AND kind = 'message' )?AND owed IS NULL THEN '\{"type":"report"\}' ELSE owed END/g,
    "",
  )

// ---- the fixture: captured at the base, compared everywhere else ----
const fixture = path.join(import.meta.dir, "close-statements.base.json")
const decodeFixture = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ base: Schema.String, routes: Schema.Record(Schema.String, Schema.Array(Schema.String)) }),
  ),
)
const capture = process.env.ACF_CAPTURE_CLOSE_STATEMENTS
const captured: Record<string, string[]> = {}
const base = (): Record<string, string[]> =>
  capture === undefined
    ? Object.fromEntries(
        Object.entries(decodeFixture(readFileSync(fixture, "utf8")).routes).map(([name, list]) => [name, [...list]]),
      )
    : {}
afterAll(() => {
  proto.query = original
  if (capture !== undefined)
    writeFileSync(capture, JSON.stringify({ base: "b418ce8acc", routes: captured }, null, 2) + "\n", "utf8")
})

const id = (value: string) => value as SessionMessage.ID

/** Native's parts as `service.ts` composes them; `stored` adds K's tables and readiness (never at the base). */
const parts = (stored: boolean) =>
  Effect.gen(function* () {
    const base = yield* InterlinkBase.make(defaults)
    yield* base.ensure
    if (stored) {
      const { InterlinkPeerTables } = yield* Effect.promise(() => import("@opencode/core/acf/interlink/peer/tables"))
      yield* InterlinkPeerTables.baseStep(base.db)
      yield* InterlinkPeerTables.peerTables(base.db)
      ;(base as unknown as { peer: { readiness: string } }).peer.readiness = "stored"
    }
    const rowPart = yield* InterlinkRows.make(base)
    const readPart = yield* InterlinkReads.make(base, rowPart)
    const sendPart = yield* InterlinkSend.make(base, rowPart)
    const gatePart = yield* InterlinkGates.make(base, readPart)
    const life = yield* InterlinkLifecycle.make(base, rowPart, readPart, sendPart, gatePart)
    return { base, rowPart, life }
  })

/** Two real sessions: the caller and the holder. */
const pair = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
  )
  const sessions = yield* Session.Service
  const make = sessions
    .create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      agent: Agent.ID.make("principal"),
      model: Model.Ref.parse("test/parent"),
    })
    .pipe(Effect.map((made) => made.id))
  return { caller: yield* make, holder: yield* make }
})

/** A native row from caller to holder (a sender, no K column). */
const row = (
  base: InterlinkBase.Part,
  value: {
    id: string
    kind: "task" | "message"
    caller: Session.ID
    holder: Session.ID
    admitted?: InterlinkSql.Admitted
    state?: InterlinkSql.TaskState
    owed?: InterlinkSql.Owed
  },
) =>
  base.db
    .insert(InterlinkSql.InterlinkTable)
    .values({
      id: id(value.id),
      schema_version: 1,
      kind: value.kind,
      sender_session: value.caller,
      recipient_session: value.holder,
      created: false,
      admitted: value.admitted ?? "admitted",
      followups: 0,
      time_created: 1,
      ...(value.kind === "task" ? { state: value.state ?? "open" } : {}),
      ...(value.owed === undefined ? {} : { owed: value.owed }),
    })
    .run()
    .pipe(Effect.orDie)

type Ready = Effect.Success<ReturnType<typeof parts>> & { caller: Session.ID; holder: Session.ID }
/** Each native close route: its rows, then the one call the trace records. */
const scenarios = {
  "reply-tool loss": ({ base, life, caller, holder }: Ready) =>
    row(base, { id: "msg_fixture_reply", kind: "task", caller, holder }).pipe(
      Effect.andThen(trace(life.replyTool(holder, false))),
    ),
  "undo close": ({ base, life, caller, holder }: Ready) =>
    row(base, { id: "msg_fixture_undo", kind: "task", caller, holder, admitted: "read" }).pipe(
      Effect.andThen(trace(life.reconcile(holder))),
    ),
  "recipient deletion": ({ base, life, caller, holder }: Ready) =>
    Effect.all([
      row(base, { id: "msg_fixture_del_task", kind: "task", caller, holder }),
      row(base, { id: "msg_fixture_del_message", kind: "message", caller, holder }),
    ]).pipe(Effect.andThen(trace(life.deleted(holder)))),
  "Stop's closure": ({ base, life, caller, holder }: Ready) =>
    row(base, { id: "msg_fixture_stop", kind: "task", caller, holder }).pipe(
      Effect.andThen(
        trace(
          life
            .captureStop(holder)
            .pipe(Effect.flatMap((closure) => (closure === undefined ? Effect.void : closure.commit))),
        ),
      ),
    ),
  "user withdrawal finisher": ({ base, life, caller, holder }: Ready) =>
    row(base, {
      id: "msg_fixture_withdrawn",
      kind: "task",
      caller,
      holder,
      admitted: "withdrawn",
      state: "cancelled",
      owed: { type: "withdrawal", seq: 1 },
    }).pipe(Effect.andThen(trace(life.withdrawn(id("msg_fixture_withdrawn"))))),
  failure: ({ base, life, caller, holder }: Ready) =>
    row(base, { id: "msg_fixture_failed", kind: "task", caller, holder }).pipe(
      Effect.andThen(
        trace(life.failed(holder, { seq: 10, error: { type: "api", message: "down", status: 503 } as never })),
      ),
    ),
  undeliverable: ({ base, rowPart, caller, holder }: Ready) =>
    row(base, { id: "msg_fixture_undeliverable", kind: "message", caller, holder, admitted: "pending" }).pipe(
      Effect.andThen(trace(rowPart.undeliverable(id("msg_fixture_undeliverable"), "deleted"))),
    ),
  "the boot stage": ({ base, life, caller, holder }: Ready) =>
    Effect.all([
      row(base, { id: "msg_fixture_stage_task", kind: "task", caller, holder }),
      row(base, { id: "msg_fixture_stage_message", kind: "message", caller, holder, admitted: "pending" }),
    ]).pipe(Effect.andThen(trace(life.stage(new Set(), Number.MAX_SAFE_INTEGER)))),
}

type Route = keyof typeof scenarios
/** The routes whose statements close a task or settle a message undeliverable, and so carry K's term at `stored`. */
const closing = new Set<Route>([
  "reply-tool loss",
  "undo close",
  "recipient deletion",
  "Stop's closure",
  "undeliverable",
  "the boot stage",
])
const run = (name: Route, stored: boolean) =>
  Effect.gen(function* () {
    const made = yield* parts(stored)
    const sessions = yield* pair
    return yield* scenarios[name]({ ...made, ...sessions })
  })

if (capture === undefined)
  routes.live(
    "K-T-C13/C14's confusable negative: one changed statement on one route fails the comparison, and only K's exact marker term is ever removed",
    () =>
      run("Stop's closure", false).pipe(
        Effect.map((statements) => {
          const expected = base()["Stop's closure"]
          expect(statements).toEqual(expected)
          const at = statements.findIndex((text) => text.startsWith("update"))
          const changed = statements.map((text, index) =>
            index === at ? text.replace('"state" = ?', '"state" <> ?') : text,
          )
          expect(changed).not.toEqual(expected)
          // Another CASE on `owed`, or K's term in another position, is a change the comparison sees.
          const other = `${statements[at]}, "owed" = CASE WHEN peer_service IS NOT NULL AND owed IS NULL THEN '{"type":"cancel"}' ELSE owed END`
          expect(unmarked(other)).toBe(other)
        }),
      ),
  )

for (const name of Object.keys(scenarios) as Route[]) {
  if (capture !== undefined) {
    routes.live(`capture at the base: ${name}`, () =>
      run(name, false).pipe(
        Effect.map((statements) => {
          expect(statements.length).toBeGreaterThan(0)
          captured[name] = statements
        }),
      ),
    )
    continue
  }
  routes.live(`K-T-C13/C14 below \`stored\`: ${name} is byte-equal to the base`, () =>
    run(name, false).pipe(Effect.map((statements) => expect(statements).toEqual(base()[name]))),
  )
  routes.live(`K-T-C13/C14 at \`stored\`: ${name} is the base's but for K's marker term`, () =>
    run(name, true).pipe(
      Effect.map((statements) => {
        expect(statements.map(unmarked)).toEqual(base()[name])
        // The term is really there wherever the route closes a task or settles a message undeliverable.
        expect(statements.some((text) => text !== unmarked(text))).toBe(closing.has(name))
      }),
    ),
  )
}
