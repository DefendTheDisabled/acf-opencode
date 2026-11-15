export * as V1Database from "./v1-database.js"

import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Layer, Scope } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { AppNodeBuilder } from "../../src/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { EffectDrizzleSqlite } from "../../src/database/drizzle"
import { Database } from "../../src/database/database"
import { DatabaseMigration } from "../../src/database/migration"
import { migrations } from "../../src/database/migration.gen"
import type { V1Migration } from "../../src/database/v1-migration"
import { Project } from "../../src/project"
import { Session } from "../../src/session"
import { Bus } from "../../src/bus"
import { SessionProjector } from "../../src/session/projector"
import { SessionTransfer } from "../../src/session/transfer"
import { SessionExecution } from "../../src/session/execution"
import { LocationServiceMap } from "../../src/location-service-map"
import { promptLocationNode } from "./prompt-location"
import { offlineModels } from "./models"

export type Source = {
  session: V1Migration.TransformInput["session"]
  messages: ReadonlyArray<V1Migration.SourceMessage>
  parts: ReadonlyArray<V1Migration.SourcePart>
  profile?: unknown
}

/** Actual pre-split migrations, then synthetic rows. No destination schema is preinstalled. */
export function build(
  filename: string,
  directory: string,
  sources: ReadonlyArray<Source>,
  project: { worktree: string; sandboxes: ReadonlyArray<string>; vcs?: string } = {
    worktree: directory,
    sandboxes: [],
  },
) {
  const body = Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    yield* DatabaseMigration.applyOnly(db, migrations.slice(0, 38))
    yield* db.run(sql`ALTER TABLE session ADD task_model_profile text`)
    yield* db.run(sql`CREATE TABLE cache_diagnostic (id TEXT PRIMARY KEY, evidence TEXT NOT NULL)`)
    yield* db.run(sql`INSERT INTO cache_diagnostic VALUES ('fixture', '{"retained":"all bytes"}')`)
    for (const id of new Set(sources.map((source) => source.session.project_id)))
      yield* db.run(
        sql`INSERT INTO project (id, worktree, vcs, time_created, time_updated, sandboxes) VALUES (${id}, ${project.worktree}, ${project.vcs ?? null}, 1, 1, ${JSON.stringify(project.sandboxes)})`,
      )
    for (const source of sources) {
      const value = source.session
      yield* db.run(
        sql`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, metadata, revert, permission, agent, model, task_model_profile, time_created, time_updated, time_archived) VALUES (${value.id}, ${value.project_id}, ${value.parent_id}, ${value.slug}, ${directory}, ${value.title}, '1', ${JSON.stringify(value.metadata)}, ${value.revert === null ? null : JSON.stringify(value.revert)}, ${JSON.stringify(value.permission)}, ${value.agent}, ${value.model === null ? null : JSON.stringify(value.model)}, ${source.profile === undefined ? null : JSON.stringify(source.profile)}, ${value.time_created}, ${value.time_updated}, ${value.time_archived})`,
      )
      for (const row of source.messages)
        yield* db.run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (${row.id}, ${value.id}, ${row.time_created}, ${row.time_updated}, ${row.data})`,
        )
      for (const row of source.parts)
        yield* db.run(
          sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (${row.id}, ${row.message_id}, ${value.id}, ${row.time_created}, ${row.time_updated}, ${row.data})`,
        )
    }
    const native = yield* db.get<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE name = 'session_v2'`)
    if (native) throw new Error("Fixture unexpectedly has the destination session table")
  })
  return Effect.runPromise(
    Effect.scoped(
      body.pipe(
        Effect.provide(SqliteClient.layer({ filename, disableWAL: true })),
        Effect.provideService(Global.Service, Global.make({ data: directory, config: path.join(directory, "config") })),
      ),
    ),
  )
}

export function run<A, E>(
  filename: string,
  directory: string,
  effect: Effect.Effect<
    A,
    E,
    | Database.Service
    | Project.Service
    | Global.Service
    | FSUtil.Service
    | Session.Service
    | SessionTransfer.Service
    | Bus.Service
    | Scope.Scope
  >,
  real = false,
) {
  const global = Global.layerWith({ data: directory, config: path.join(directory, "config") })
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      Global.node,
      Database.node,
      Project.node,
      FSUtil.node,
      Session.node,
      SessionTransfer.node,
      SessionProjector.node,
      Bus.node,
    ]),
    [
      Global.node.replace(global),
      Database.node.replace(Database.layer({ path: filename }).pipe(Layer.provide(global))),
      Bus.node.replace(Bus.configured({ persist: true })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      ...(real ? [] : [LocationServiceMap.node.replace(promptLocationNode)]),
      offlineModels,
    ],
  )
  return Effect.runPromise(Effect.scoped(effect.pipe(Effect.provide(layer))))
}
