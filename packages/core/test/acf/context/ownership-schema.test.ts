import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionEvent } from "@opencode/schema/session-event"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextSessionTable } from "@opencode/core/acf/context/tables"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, Bus.node, SessionProjector.node])),
)

for (const legacy of [false, true])
  it.effect(`ownership schema preserves ${legacy ? "1239" : "new"} data and clears only the deleted handover FK`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const id = Session.ID.make("ses_ownership_schema")
      const directory = AbsolutePath.make("C:/cp097-p2o")
      yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: directory, sandboxes: [] }).run()
      yield* bus.publish(SessionEvent.Created, {
        sessionID: id,
        projectID: Project.ID.global,
        location: { directory },
        slug: "ownership-schema",
        version: "fixture",
      })
      const event = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "boundary" })
      const boundary = SessionMessage.ID.fromEvent(event.id)
      // SessionProjector ensures the current schema while its graph starts; replace this empty fixture table only.
      if (legacy) yield* db.run(sql`DROP TABLE _acf_context_session`)
      if (legacy)
        yield* db.run(
          sql`CREATE TABLE _acf_context_session (session_id TEXT NOT NULL PRIMARY KEY REFERENCES session_v2(id) ON DELETE CASCADE, owner TEXT, schema_version INTEGER NOT NULL, api_version INTEGER NOT NULL, revision INTEGER NOT NULL, state_version INTEGER, state TEXT, template TEXT, released_seq INTEGER, enrolled_seq INTEGER NOT NULL, fork_parent TEXT, fork_through INTEGER)`,
        )
      if (!legacy) yield* ContextStore.ensure(db)
      yield* db.run(
        sql`INSERT INTO _acf_context_session (session_id,owner,schema_version,api_version,revision,state_version,state,template,released_seq,enrolled_seq,fork_parent,fork_through)
          VALUES (${id},'icm',1,1,19,7,'false',NULL,17,11,'ses_parent',0)`,
      )
      const before = yield* db.get<Record<string, unknown>>(
        sql`SELECT session_id,owner,schema_version,api_version,revision,state_version,state,template,released_seq,enrolled_seq,fork_parent,fork_through FROM _acf_context_session`,
      )
      yield* ContextStore.ensure(db)
      yield* ContextStore.ensure(db)
      const columns = yield* db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_session)`)
      expect(columns.filter((column) => column.name === "owner_source")).toHaveLength(1)
      expect(columns.filter((column) => column.name === "handover_id")).toHaveLength(1)
      expect(columns.filter((column) => column.name === "tenure_seq")).toHaveLength(1)
      expect(yield* db.get(sql`SELECT * FROM _acf_context_session`)).toEqual({
        ...before,
        owner_source: null,
        handover_id: null,
        tenure_seq: null,
      })
      const keys = yield* db.all<{ table: string; from: string; to: string; on_delete: string }>(
        sql`PRAGMA foreign_key_list(_acf_context_session)`,
      )
      expect(keys).toContainEqual(
        expect.objectContaining({
          table: "session_message",
          from: "handover_id",
          to: "id",
          on_delete: "SET NULL",
        }),
      )
      yield* db.update(ContextSessionTable).set({ owner_source: "icm-plugin", handover_id: boundary }).run()
      expect(yield* ContextStore.session(db, id)).toMatchObject({ ownerSource: "icm-plugin", handoverID: boundary })
      yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, boundary)).run()
      expect(yield* ContextStore.session(db, id)).toMatchObject({
        ownerSource: "icm-plugin",
        state: { version: 7, blob: false },
      })
      expect((yield* ContextStore.session(db, id))?.handoverID).toBeUndefined()
      expect(
        yield* db.get(
          sql`SELECT session_id,owner,schema_version,api_version,revision,state_version,state,template,released_seq,enrolled_seq,fork_parent,fork_through FROM _acf_context_session`,
        ),
      ).toEqual(before)
      expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      expect(yield* db.get(sql`PRAGMA quick_check`)).toEqual({ quick_check: "ok" })
    }),
  )
