export * as ContextProjector from "./projector.js"

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { Array, DateTime, Effect, Schema } from "effect"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { ContextRecord } from "@opencode/plugin/effect/acf-context"
import type { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { ContextStore } from "./store.js"
import { ContextLabelMap } from "./label-map.js"
import { ContextHandoverProjector } from "./handover-projector.js"
import { ContextTakeover } from "./takeover.js"
import { ContextCommitTable, ContextLabelTable, ContextRecordTable, ContextSessionTable } from "./tables.js"

export class ContextStaleBase extends Schema.TaggedError<ContextStaleBase>()("ContextStaleBase", {
  base: Schema.Int,
  revision: Schema.optional(Schema.Int),
}) {}

// A later owner/closure retirement must not make an irreversible retirement revertible.
const reversible = or(
  isNull(ContextRecordTable.retired_reason),
  inArray(ContextRecordTable.retired_reason, ["owner", "closure"]),
)

// Registered in the session-projector's scope. Bus invokes these in its publishing transaction.
export const register = Effect.fn("ContextProjector.register")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
) {
  yield* ContextStore.ensure(db)
  yield* ContextHandoverProjector.register(db, bus)
  // The same enrollment writer serves normal enrollment and the atomic import transaction.
  const enroll = (
    sessionID: typeof AcfContextEvent.Enrolled.data.Type.sessionID,
    enrollment: Omit<typeof AcfContextEvent.Enrolled.data.Type, "sessionID">,
    seq: number,
  ) =>
    Effect.gen(function* () {
      const current = yield* ContextStore.session(db, sessionID)
      if (current?.owner !== undefined && current.owner !== enrollment.owner) return
      if (current?.owner !== undefined) {
        // Return keeps records, template and opaque owner state. Source refresh alone is not a new enrollment.
        yield* db
          .update(ContextSessionTable)
          .set({
            owner_source: enrollment.source === undefined ? current.ownerSource : enrollment.source,
            revision: seq,
            ...(current.handoverID === undefined ? {} : { handover_id: null, enrolled_seq: seq }),
          })
          .where(eq(ContextSessionTable.session_id, sessionID))
          .run()
          .pipe(Effect.orDie)
        return
      }
      yield* db
        .insert(ContextSessionTable)
        .values({
          session_id: sessionID,
          owner: enrollment.owner,
          owner_source: enrollment.source,
          schema_version: ContextStore.CONTEXT_SCHEMA_VERSION,
          api_version: enrollment.api,
          revision: seq,
          template: enrollment.template,
          enrolled_seq: seq,
        })
        .onConflictDoUpdate({
          target: ContextSessionTable.session_id,
          set: {
            owner: enrollment.owner,
            owner_source: enrollment.source,
            schema_version: ContextStore.CONTEXT_SCHEMA_VERSION,
            api_version: enrollment.api,
            revision: seq,
            template: enrollment.template,
            enrolled_seq: seq,
          },
          where: isNull(ContextSessionTable.owner),
        })
        .run()
        .pipe(Effect.orDie)
    })
  yield* bus.project(AcfContextEvent.Enrolled, (event) => enroll(event.data.sessionID, event.data, event.durable.seq))

  yield* bus.project(AcfContextEvent.TakenOver, (event) =>
    Effect.gen(function* () {
      const { sessionID, previousOwner, handoverID, base, enrollment } = event.data
      const current = yield* ContextStore.session(db, sessionID)
      if (
        current?.owner !== previousOwner ||
        current.handoverID !== handoverID ||
        current.revision !== base ||
        enrollment.owner === previousOwner ||
        !(yield* ContextTakeover.matches(db, sessionID, handoverID, previousOwner))
      )
        return yield* Effect.die(new ContextTakeover.Stale())
      const seq = event.durable.seq
      yield* db
        .update(ContextRecordTable)
        .set({ retired_rev: seq, retired_reason: "released" })
        .where(and(eq(ContextRecordTable.session_id, sessionID), reversible))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(ContextSessionTable)
        .set({
          owner: enrollment.owner,
          owner_source: enrollment.source ?? null,
          schema_version: ContextStore.CONTEXT_SCHEMA_VERSION,
          api_version: enrollment.api,
          template: enrollment.template,
          handover_id: null,
          enrolled_seq: seq,
          revision: seq,
          tenure_seq: seq,
          state: null,
          state_version: null,
        })
        .where(eq(ContextSessionTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
    }),
  )

  yield* bus.project(AcfContextEvent.Committed, (event) =>
    Effect.gen(function* () {
      const data = event.data
      const current = yield* ContextStore.session(db, data.sessionID)
      if ((current?.revision ?? 0) !== data.base || (!current?.owner && !data.enrollment))
        return yield* Effect.die(new ContextStaleBase({ base: data.base, revision: current?.revision }))
      const revision = event.durable.seq
      if (data.enrollment) yield* enroll(data.sessionID, data.enrollment, revision)
      const normalized = new Map(data.normalized.map((item) => [item.record, item.kept]))
      const supersedes = new Map<string, string[]>()
      for (const link of data.supersede) supersedes.set(link.by, [...(supersedes.get(link.by) ?? []), ...link.ids])
      const rows = data.records.map((item, ordinal) => {
        // The internal event is emitted only after C0 validation, not a second policy validator.
        const record = item.body as ContextRecord
        const withholding = record.kind === "replace" && record.recoverable === true
        const keep =
          record.kind === "omit"
            ? [...new Set([...(record.keep ?? []), ...(normalized.get(item.id) ?? [])])]
            : undefined
        return {
          session_id: data.sessionID,
          id: item.id,
          owner: data.owner,
          kind: item.kind,
          targets: item.targets,
          omission: item.omission,
          body: {
            record,
            ...(keep ? { keep } : {}),
            ...(withholding ? { authorMessageID: item.authorMessageID } : {}),
          },
          author_message_id: withholding ? null : item.authorMessageID,
          author_seq: item.authorSeq,
          created_seq: revision,
          commit_rev: revision,
          ordinal,
          anchor_seq: item.anchorSeq,
          anchor_time: item.anchorTime === undefined ? undefined : DateTime.toEpochMillis(item.anchorTime),
          unit: item.unit,
          supersedes: supersedes.get(item.id) ?? [],
          target_message_id: withholding ? record.target.messageID : item.targets.length === 1 ? item.targets[0] : null,
          content_hash: item.contentHash,
          meta: record.meta === undefined ? null : { value: record.meta },
        }
      })
      for (const chunk of Array.chunksOf(rows, 500))
        yield* db.insert(ContextRecordTable).values(chunk).run().pipe(Effect.orDie)
      // No new attribution column: the existing composite commit PK resolves the prior retiring author.
      // Strictly earlier wins; equal authors leave the existing reason/revision untouched.
      const earlier = or(
        isNull(ContextRecordTable.retired_rev),
        sql`(SELECT author_seq FROM _acf_context_commit AS retiring
          WHERE retiring.session_id = ${ContextRecordTable.session_id}
            AND retiring.revision = ${ContextRecordTable.retired_rev}) > ${data.author.seq}`,
      )
      const retiring = new Set(data.retire)
      for (const [ids, reason] of [
        [data.retire, "owner"],
        [data.closure.filter((id) => !retiring.has(id)), "closure"],
      ] as const) {
        for (const chunk of Array.chunksOf(ids, 500))
          yield* db
            .update(ContextRecordTable)
            .set({ retired_rev: revision, retired_reason: reason })
            .where(
              and(
                eq(ContextRecordTable.session_id, data.sessionID),
                inArray(ContextRecordTable.id, chunk),
                reversible,
                earlier,
              ),
            )
            .run()
            .pipe(Effect.orDie)
      }
      yield* db
        .insert(ContextCommitTable)
        .values({
          session_id: data.sessionID,
          revision,
          author_kind: data.author.kind,
          author_message_id: data.author.messageID,
          author_seq: data.author.seq,
          delta: data.delta === undefined ? null : { value: data.delta },
          delta_stale: data.normalized.length > 0,
          normalized: data.normalized,
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(ContextSessionTable)
        .set({
          revision,
          ...(data.state === undefined ? {} : { state_version: data.state.version, state: data.state.blob }),
          ...(data.labels === undefined ? {} : { template: data.labels }),
        })
        .where(eq(ContextSessionTable.session_id, data.sessionID))
        .run()
        .pipe(Effect.orDie)
      if (data.labelMap !== undefined) {
        yield* db
          .delete(ContextLabelTable)
          .where(eq(ContextLabelTable.session_id, data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* ContextLabelMap.write(db, data.sessionID, data.labelMap)
      }
    }),
  )

  // Reversible owner/closure attribution belongs to Committed, whose revision names an author-bearing commit.
  // The standalone lifecycle path is for content-changed retirement; retain the CP's wider internal reason schema.
  yield* bus.project(AcfContextEvent.Retired, (event) =>
    Effect.gen(function* () {
      for (const chunk of Array.chunksOf(event.data.ids, 500))
        yield* db
          .update(ContextRecordTable)
          .set({ retired_rev: event.durable.seq, retired_reason: event.data.reason })
          .where(
            and(
              eq(ContextRecordTable.session_id, event.data.sessionID),
              inArray(ContextRecordTable.id, chunk),
              reversible,
            ),
          )
          .run()
          .pipe(Effect.orDie)
      yield* db
        .update(ContextSessionTable)
        .set({ revision: event.durable.seq })
        .where(eq(ContextSessionTable.session_id, event.data.sessionID))
        .run()
        .pipe(Effect.orDie)
    }),
  )
})
