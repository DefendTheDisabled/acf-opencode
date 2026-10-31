export * as ContextFixture from "./fixture.js"

import { DateTime, Effect, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { OwnerHooks, RegisterInput, StoredRow } from "@opencode/plugin/effect/acf-context"
import { Bus, reserveSequence } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionBlob } from "@opencode/core/session/blob"
import { SessionStored } from "@opencode/core/session/stored"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextStore } from "@opencode/core/acf/context/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"

export const layer = AppNodeBuilder.build(
  LayerNode.group([Global.node, Database.node, Bus.node, SessionProjector.node, SessionStore.node, ContextStore.node]),
)
export const agent = Agent.ID.make("build")
export const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
export const hooks: OwnerHooks = {
  preRender: () => Effect.void,
  project: () => Effect.succeed({ figure: 0, overTrigger: false }),
  floor: () => Effect.succeed({}),
  prepared: () => Effect.void,
  lifecycle: () => Effect.void,
}
export const registration = (input: Partial<RegisterInput> = {}): RegisterInput => ({
  owner: "icm",
  api: 1,
  owns: () => Effect.succeed(true),
  hooks,
  ...input,
})

export const seed = Effect.fn(function* (id = Session.ID.make("ses_service")) {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* ContextStore.Service
  const raw = yield* SessionStore.Service
  const owners = yield* ContextOwners.make()
  const directory = AbsolutePath.make("C:/cp097")
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID: id,
    projectID: Project.ID.global,
    location: { directory },
    slug: "fixture",
    version: "fixture",
  })
  const first = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "target" })
  const second = yield* bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "author" })
  return { id, db, bus, store, raw, owners, first, second, input: { sessionID: id, agent, model } }
})

/** Seed the actual split-part format, using native externalization/codecs and the native sequence reservation.
 * Fidelity is checked by callers through the real raw reader; a schema-valid wrong part must fail that check.
 */
export const rows = Effect.fn(function* (sessionID: Session.ID, input: readonly StoredRow[], blobs = false) {
  const db = (yield* Database.Service).db
  for (const row of input) {
    const stored = yield* SessionBlob.externalize(db, row.message)
    const encoded =
      stored.type === "user"
        ? Schema.encodeSync(SessionStored.User)(stored)
        : Schema.encodeSync(SessionMessage.Info)(stored)
    const { type, ...dataWithID } = encoded
    const { id: _, ...data } = dataWithID
    const id = row.message.id
    // Use Core's real flag-independent stored-row externalizer for the media-on fixture, not invented refs.
    const payload = blobs ? yield* SessionBlob.externalizeRow(db, data) : data
    const parts = type === "assistant" ? (payload as Extract<typeof payload, { content: unknown }>) : undefined
    yield* db
      .insert(SessionMessageTable)
      .values({
        id,
        type,
        session_id: sessionID,
        seq: row.seq,
        data: parts ? { ...parts, content: [] } : payload,
        time_created: DateTime.toEpochMillis(row.message.time.created),
        time_updated: DateTime.toEpochMillis(row.message.time.created),
      })
      .run()
    if (parts)
      for (const [ordinal, item] of parts.content.entries()) {
        yield* db
          .insert(SessionPartTable)
          .values({
            message_id: id,
            session_id: sessionID,
            ordinal,
            type: item.type,
            call_id: item.type === "tool" ? item.id : null,
            data: item,
            time_created: DateTime.toEpochMillis(row.message.time.created),
            time_updated: DateTime.toEpochMillis(row.message.time.created),
          })
          .run()
      }
  }
  yield* reserveSequence(db, sessionID, Math.max(-1, ...input.map((row) => row.seq)))
})

export const enroll = Effect.fn(function* (fixture: Effect.Success<ReturnType<typeof seed>>, caller = "plugin") {
  yield* fixture.owners.register(caller, registration())
  const state = yield* fixture.owners.enroll(fixture.input)
  if (!state) throw new Error("Fixture enrollment failed")
  return state
})

export const release = (fixture: Effect.Success<ReturnType<typeof seed>>) =>
  fixture.bus.publish(AcfContextEvent.Released, { sessionID: fixture.id, owner: "icm" })
