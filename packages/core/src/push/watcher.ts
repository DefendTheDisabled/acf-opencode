export * as PushWatcher from "./watcher.js"

import { Effect, Layer, Option, Schema, Semaphore, Stream } from "effect"
import { Form } from "@opencode/schema/form"
import { Permission } from "@opencode/schema/permission"
import { SessionError } from "@opencode/schema/session-error"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionBackground } from "../session/background.js"
import { SubagentJob } from "../session/subagent-job.js"
import { PushList } from "./list.js"
import { PushSender } from "./sender.js"

// A client with the session already open reports the view the moment the turn ends, whether or not anyone is
// looking. Only a later view counts as the user having seen it.
const viewedAfter = 5_000

const bodies = {
  succeeded: "Finished",
  failed: "Failed",
}

// The tool call a question form was asked from, as the question tool records it.
const Tool = Schema.Struct({ messageID: Schema.String, id: Schema.String })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const subagents = yield* SubagentJob.Service
    const list = yield* PushList.Service
    const sender = yield* PushSender.Service
    const stepped = new Set<Session.ID>()
    // Permission requests each session is waiting on. An interrupted request gets no reply, so the end of the
    // session's execution clears its notification instead.
    const asking = new Map<Session.ID, Set<string>>()
    // ACF: V2-17. Finished turns held for an owed subagent report (`finished`): sent if the report arrives passive.
    const held = new Map<
      Session.ID,
      { readonly ran: boolean; readonly time: number; readonly idleMessageID: SessionMessage.ID; readonly seq: number }
    >()
    // Sessions in an execution (between its start and end events, read in the order they were published). A held turn
    // is reconsidered when that execution ends, so the end of one without a model step cannot leave it unsent.
    const executing = new Set<Session.ID>()
    // Holding, releasing and sending a finished turn are decided one at a time across the inbox and execution events,
    // and so are the clears a new prompt, a view, an archive or a deletion sends: a push and its clear go out in order.
    const serial = Semaphore.makeUnsafe(1)
    // ACF: V2-17 (review CR-03). Per session, the stored position (durable event seq) of the newest event that makes an
    // earlier finished turn's push stale: a new prompt, a view, an archive, a deletion or a newer turn's model step. A
    // finished turn, identified by its end event's position, is dropped whenever it is older than that: when its push
    // would be held, when it is released, and just before it is sent, whatever order the events are handled in.
    const superseded = new Map<Session.ID, number>()
    const supersede = (sessionID: Session.ID, seq: number | undefined) => {
      if (seq !== undefined && seq > (superseded.get(sessionID) ?? -1)) superseded.set(sessionID, seq)
    }
    const stale = (sessionID: Session.ID, seq: number) => seq < (superseded.get(sessionID) ?? -1)

    const topLevel = Effect.fn("PushWatcher.topLevel")(function* (sessionID: Session.ID) {
      let session = yield* sessions.get(sessionID)
      while (session.parentID) session = yield* sessions.get(session.parentID)
      return session
    })

    const finished = Effect.fn("PushWatcher.finished")(function* (
      sessionID: Session.ID,
      outcome: keyof typeof bodies,
      ran: boolean,
      time: number,
      idleMessageID: SessionMessage.ID,
      seq: number,
      error?: SessionError.Error,
    ) {
      held.delete(sessionID)
      if (stale(sessionID, seq)) return
      if (!(yield* list.hasDevices())) return
      const session = yield* sessions.get(sessionID)
      if (session.parentID) return
      // ACF: V2-17. A report owed to this session by its async subagent run wakes it for another turn, so this one
      // isn't the last; it is held until that report arrives (`release`). Only such a report holds the push: a child
      // driven on its own owes the session nothing, a reserved run is not yet admitted, and a passive result wakes
      // nothing. Running shells don't hold the push either, or a session with a dev server running would never send
      // one.
      if (outcome === "succeeded" && (yield* SessionBackground.waking(jobs, sessionID)).length > 0) {
        if (!stale(sessionID, seq)) held.set(sessionID, { ran, time, idleMessageID, seq })
        return
      }
      const running = yield* SessionBackground.outstanding(
        jobs,
        { get: (id) => sessions.get(id).pipe(Effect.option, Effect.map(Option.getOrUndefined)) },
        sessionID,
        yield* sessions.active,
      )
      const background = running.reduce<Record<string, number>>(
        (counts, job) => ({ ...counts, [job.kind]: (counts[job.kind] ?? 0) + 1 }),
        {},
      )
      // The newest assistant message is the turn's last step, so only read it when this turn ran one.
      const [last] = ran ? yield* sessions.messages({ sessionID, type: "assistant", order: "desc", limit: 1 }) : []
      const text = Array.from(
        (last?.type === "assistant" ? last.content : [])
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n")
          .trim(),
      )
        .slice(-500)
        .join("")
      if (stale(sessionID, seq)) return
      yield* sender.send({
        id: sessionID,
        type: "turn",
        sessionID,
        directory: session.location.directory,
        time,
        title: session.title || "OpenCode",
        body: bodies[outcome],
        data: {
          outcome,
          ...(last && { messageID: last.id }),
          idleMessageID,
          ...(text && { text }),
          ...(error && {
            error: {
              type: error.type,
              message: error.message || undefined,
              status: error.status,
              retryAfterMs: error.retryAfterMs,
            },
          }),
          ...(running.length > 0 && { background }),
        },
        attention: false,
      })
    })

    // ACF: V2-17. An owed report admitted without a wake (a stored notice, or a stop or a staged revert that blocked
    // its wake) starts no turn, so the held finished turn is the last one: sent now, unless another owed report can
    // still wake the session. A report that wakes it is followed by a turn whose end decides anew. While the session
    // is in an execution, the decision waits for that execution's end: a model step in it supersedes the held turn,
    // and an execution without one (a move, a revert, a manual compaction, a stop) reconsiders it as it ends.
    const release = Effect.fn("PushWatcher.release")(function* (sessionID: Session.ID) {
      const pending = held.get(sessionID)
      if (pending === undefined) return
      if (executing.has(sessionID)) return
      if ((yield* SessionBackground.waking(jobs, sessionID)).length > 0) return
      yield* finished(sessionID, "succeeded", pending.ran, pending.time, pending.idleMessageID, pending.seq)
    })

    const question = Effect.fn("PushWatcher.question")(function* (form: Form.Info, time: number) {
      const kind = form.metadata?.kind
      if (kind !== "question") return
      const sessionID = Schema.decodeUnknownOption(Session.ID)(form.sessionID)
      if (Option.isNone(sessionID)) return
      if (!(yield* list.hasDevices())) return
      const session = yield* topLevel(sessionID.value)
      const field = form.fields[0]
      const choices = field.type === "string" || field.type === "multiselect" ? field : undefined
      const options = choices?.options ?? []
      const tool = Schema.decodeUnknownOption(Tool)(form.metadata?.tool)
      yield* sender.send({
        id: form.id,
        type: "form",
        sessionID: session.id,
        directory: session.location.directory,
        time,
        title: session.title || "OpenCode",
        body: field.description || field.title || form.title,
        // The top-level session is the one to open and the one bells apply to; the form belongs to this one.
        data: {
          formID: form.id,
          replySessionID: sessionID.value,
          kind,
          fieldCount: form.fields.length,
          ...(choices && form.fields.length === 1 && { inlineReply: true }),
          ...(Option.isSome(tool) && { source: { type: "tool", ...tool.value } }),
          fields: [
            {
              key: field.key,
              type: field.type,
              ...(field.title && { title: field.title }),
              ...(field.description && { description: field.description }),
              ...(choices?.custom && { custom: true }),
              ...(options.length > 0 && {
                options: options.map((option) => ({
                  label: option.label,
                  ...(option.value !== option.label && { value: option.value }),
                  ...(option.description && { description: option.description }),
                })),
              }),
            },
          ],
        },
        attention: true,
      })
    })

    const permission = Effect.fn("PushWatcher.permission")(function* (request: Permission.Request, time: number) {
      if (!(yield* list.hasDevices())) return
      const session = yield* topLevel(request.sessionID)
      asking.set(request.sessionID, (asking.get(request.sessionID) ?? new Set()).add(request.id))
      yield* sender.send({
        id: request.id,
        type: "permission",
        sessionID: session.id,
        directory: session.location.directory,
        time,
        title: session.title || "OpenCode",
        body: `Needs permission: ${request.action}`,
        // A reply has to name the session that asked, which may be a subagent's.
        data: {
          requestID: request.id,
          replySessionID: request.sessionID,
          action: request.action,
          resources: request.resources,
          ...(request.save?.length && { save: request.save }),
          decisions: request.save?.length ? ["once", "always", "reject"] : ["once", "reject"],
          message: request.message,
          source: request.source,
        },
        attention: true,
      })
    })

    yield* bus.subscribe([Form.Event.Created, Permission.Event.Asked]).pipe(
      Stream.runForEach((event) => {
        const notify =
          event.type === "form.created"
            ? question(event.data.form, event.created)
            : permission(event.data, event.created)
        return notify.pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" }))
      }),
      Effect.forkScoped({ startImmediately: true }),
    )

    // An answer on any client makes the notification stale, and so does a new prompt or a view for a finished turn.
    // A deleted session has nothing left to open, and an archived one has been dealt with.
    yield* bus
      .subscribe([
        Permission.Event.Replied,
        Form.Event.Replied,
        Form.Event.Cancelled,
        SessionEvent.InboxEnqueued,
        SessionEvent.Viewed,
        SessionEvent.Deleted,
        SessionEvent.Archived,
      ])
      .pipe(
        Stream.runForEach((event) => {
          // ACF: V2-17 (review CR-03). Recorded at once, before anything waits: an earlier finished turn is stale now.
          if (
            event.type === "session.archived" ||
            event.type === "session.deleted" ||
            (event.type === "session.viewed" && event.created - event.data.idle >= viewedAfter) ||
            (event.type === "session.inbox.enqueued" && event.data.item.type === "user")
          )
            supersede(event.data.sessionID, event.durable?.seq)
          return serial.withPermit(
            Effect.suspend(() => {
              if (event.type === "session.archived") {
                held.delete(event.data.sessionID)
                return sender.clearSession(event.data.sessionID, event.created)
              }
              if (event.type === "session.deleted") {
                stepped.delete(event.data.sessionID)
                asking.delete(event.data.sessionID)
                held.delete(event.data.sessionID)
                return sender.clearSession(event.data.sessionID, event.created)
              }
              if (event.type === "permission.replied") {
                asking.get(event.data.sessionID)?.delete(event.data.requestID)
                return sender.clear([event.data.requestID], event.created)
              }
              if (event.type === "session.viewed") {
                if (event.created - event.data.idle < viewedAfter) return Effect.void
                // A held finished turn has now been seen.
                held.delete(event.data.sessionID)
                return sender.clear([event.data.sessionID], event.created)
              }
              if (event.type !== "session.inbox.enqueued") return sender.clear([event.data.id], event.created)
              const item = event.data.item
              if (item.type !== "user") return Effect.void
              // A new prompt: the held turn is not the last one.
              held.delete(event.data.sessionID)
              return sender.clear([event.data.sessionID], event.created)
            }),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    // ACF: V2-17 (review CR-03). A subagent result admitted without waking its parent (a stored notice, or a stop or a
    // staged revert that blocked the wake) starts no turn, so a finished turn held for it is reconsidered now. A result
    // that wakes the parent is followed by a turn whose end decides.
    yield* subagents.unwoken.pipe(
      Stream.runForEach((sessionID) =>
        serial
          .withPermit(release(sessionID))
          .pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" })),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // A busy period without a model step (a move, a revert, a manual compaction) is not a finished turn.
    yield* bus
      .subscribe([
        SessionEvent.Execution.Started,
        SessionEvent.Step.Started,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
      ])
      .pipe(
        Stream.runForEach((event) => {
          const sessionID = event.data.sessionID
          if (event.type === "session.execution.started") {
            executing.add(sessionID)
            return Effect.void
          }
          if (event.type === "session.step.started") {
            stepped.add(sessionID)
            // ACF: V2-17. Another turn has started: its end decides the push, and an earlier turn's is stale.
            held.delete(sessionID)
            supersede(sessionID, event.durable?.seq)
            return Effect.void
          }
          executing.delete(sessionID)
          const ran = stepped.delete(sessionID)
          const unanswered = Array.from(asking.get(sessionID) ?? [])
          asking.delete(sessionID)
          const notify = (effect: Effect.Effect<void, unknown>) =>
            sender
              .clear(unanswered, event.created)
              .pipe(Effect.andThen(effect), Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" }))
          // A shutdown leaves a held turn to the restart, which drops it (the hold is this process's).
          if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown")
            return sender.clear(unanswered, event.created)
          // ACF: V2-17. An interrupted execution, or one without a model step, is not a finished turn, and it does not
          // supersede a held one: whatever arrived while it ran (a report a stop made passive, say) is reconsidered now.
          if (event.type === "session.execution.interrupted" || (event.type === "session.execution.succeeded" && !ran))
            return notify(serial.withPermit(release(sessionID)))
          const outcome = event.type === "session.execution.succeeded" ? "succeeded" : "failed"
          const error = event.type === "session.execution.failed" ? event.data.error : undefined
          return notify(
            serial.withPermit(
              finished(
                sessionID,
                outcome,
                ran,
                event.created,
                SessionMessage.ID.fromEvent(event.id),
                event.durable?.seq ?? Number.MAX_SAFE_INTEGER,
                error,
              ),
            ),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
)

export const node = makeGlobalNode({
  name: "push-watcher",
  layer,
  deps: [Bus.node, Job.node, PushList.node, PushSender.node, Session.node, SubagentJob.node],
})
