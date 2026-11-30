export * as Job from "./job.js"

import { asc, eq, or, sql } from "drizzle-orm"
import {
  Array,
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Schema,
  Scope,
  SynchronizedRef,
} from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Event } from "@opencode/schema/job"
import type { Info as JobInfo } from "@opencode/schema/job"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { JobList } from "./job/list.js"
import { type Recovery, RecoverySchema } from "./job/recovery.js"
import { JobTable } from "./job/sql.js"
import { SessionMessage } from "./session/message.js"
import { SessionSchema } from "./session/schema.js"

export type { Recovery }

/** A session-wide background request releases the outer blocker; its nested waits keep their own deadlines. */
export const BlockingParent = Context.Reference<string | undefined>("@opencode/Job/BlockingParent", {
  defaultValue: () => undefined,
})

const Background = Schema.Struct({
  id: Schema.String,
  notificationID: SessionMessage.ID,
  // ACF: CP-ocp-065/083. ACF's recovery fields (shell `attach`; subagent `since`, `debt`, `recovered`) are part of
  // RecoverySchema in `job/recovery.ts`, which the job list decodes too.
  recovery: RecoverySchema,
  status: Schema.Literals(["running", "completed", "error", "cancelled"]),
  output: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  /** Deliver as a stored notice, never a turn (CP-ocp-065 C-3/C-4). */
  evidence: Schema.optionalKey(Schema.Boolean),
  /** Delivery retries were exhausted (CP-ocp-065 C-4). */
  exhausted: Schema.optionalKey(Schema.Boolean),
  /** The parent is a subagent session a crash left without its caller (CP-ocp-065 C-6). */
  abandoned: Schema.optionalKey(Schema.Boolean),
  /** Known cause of a stop, e.g. "stopped by a stop request to <session>". */
  cause: Schema.optionalKey(Schema.String),
})

export type Background = typeof Background.Type
export type Status = Background["status"]
/** Delivery dispositions carried by an entry and its durable record; every record writer preserves them. */
export type Marks = Pick<Background, "evidence" | "exhausted" | "abandoned" | "cause">

/** A durable record's marks. */
export const recordMarks = (record: Background): Marks => ({
  evidence: record.evidence,
  exhausted: record.exhausted,
  abandoned: record.abandoned,
  cause: record.cause,
})

export type SubagentReportState =
  | {
      readonly mode: "background"
      readonly notificationID: SessionMessage.ID
      readonly recovery: Extract<Recovery, { kind: "subagent" }>
      readonly startedAt: number
    }
  | { readonly mode: "none" }

export type SubagentOutboxReport = {
  readonly notificationID: SessionMessage.ID
  readonly recovery: Extract<Recovery, { kind: "subagent" }>
  readonly status: Exclude<Status, "running">
  readonly output?: string
  readonly error?: string
  readonly startedAt?: number
}

const decodeBackground = Schema.decodeUnknownResult(Background)
const COMPLETED_LIMIT = 25

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
  notificationID?: SessionMessage.ID
  /** Process-local generation number; a later start of the same id has a larger one (CP-ocp-065). */
  generation?: number
  /** Known stop cause (CP-ocp-065 C-3). */
  cause?: string
}

/**
 * Launch gate of one generation (CP-ocp-065 C-2). A generation is joinable only once ready (its run mark is
 * installed) and until sealed; reservations are joiners between joining and their prompt's admission.
 * Mutated only inside the registry's critical section; shared by every copy of the entry.
 */
type Gate = {
  ready: boolean
  readied: Deferred.Deferred<void>
  sealed: boolean
  reservations: number
  drained?: Deferred.Deferred<void>
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  backgrounded: Deferred.Deferred<Info>
  scope: Scope.Closeable
  generation: number
  blockingSessions: Map<SessionSchema.ID, number>
  isBackgrounded: boolean
  settling: boolean
  consumed: boolean
  reported: boolean
  cancelledByCaller: boolean
  recovery?: Recovery
  cancel?: Effect.Effect<void>
  // ACF: CP-ocp-065 C-2/C-4. `generation` above is numbered by the registry's synchronous counter.
  gate: Gate
  marks: Marks
}

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Active>>
  scope: Scope.Scope
}

type FinishResult = {
  info?: Info
  done?: Deferred.Deferred<Info>
  cancel?: Effect.Effect<void>
  scope?: Scope.Closeable
  generation?: Scope.Closeable
  listed?: JobInfo
  /** ACF: CP-ocp-082. A recoverable registration reached a terminal state. */
  live?: boolean
  /** ACF: CP-ocp-065 C-2. The settled generation had been admitted (its gate was open), so it may be listed. */
  admitted?: boolean
}

type BackgroundResult = {
  info?: Info
  backgrounded?: Deferred.Deferred<Info>
}

// ACF: CP-ocp-065 C-2. A running generation is joined (`begin`'s `joined`), never returned as a plain info.
type StartResult = { info: Info; job: Active; generation: number }

type BlockWait = {
  done: Deferred.Deferred<Info>
  backgrounded: Deferred.Deferred<Info>
  generation: Scope.Closeable
}

type BlockStart =
  | { type: "missing" }
  | { type: "finished"; info: Info; generation: Scope.Closeable }
  | { type: "backgrounded"; info: Info }
  | { type: "wait"; wait: BlockWait }

export type StartInput = {
  id: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  recovery?: Recovery
  notificationID?: SessionMessage.ID
  /** Registers a new generation as background from the outset, with its notice record when recoverable. */
  background?: boolean
  /** ACF: CP-ocp-065. Marks a recovered generation carries over from its record. */
  marks?: Marks
  run: Effect.Effect<string, unknown>
  // Runs when the job is cancelled (`cancel`, `cancelSession`), before its work is interrupted. Teardown, such as
  // a server shutdown, interrupts the work without it.
  cancel?: Effect.Effect<void>
}

export type WaitInput = {
  id: string
  timeout?: number
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
}

export type BlockInput = {
  id: string
  sessionID: SessionSchema.ID
  /** Blocks on this generation only; returns undefined when the slot holds another (CP-ocp-065 M3). */
  generation?: number
}

export type BlockResult = { type: "finished"; info: Info } | { type: "backgrounded"; info: Info }

export type BackgroundAllInput = {
  sessionID: SessionSchema.ID
  type?: string
}

/**
 * Outcome of `attach` (CP-ocp-065 C-2): `started` registered a new generation that is not yet ready;
 * `joined` reserved an admission on a ready, unsealed generation; `wait` means retry after `until`, outside
 * the registry lock (a generation still installing its run mark, or sealed and settling).
 */
export type Attach =
  | { readonly type: "started"; readonly info: Info; readonly generation: number; readonly outcome: Effect.Effect<Info> }
  | {
      readonly type: "joined"
      readonly info: Info
      readonly generation: number
      readonly outcome: Effect.Effect<Info>
      /** Whether the joined generation runs in the background (its caller is not blocked on it). */
      readonly background: boolean
    }
  | { readonly type: "wait"; readonly until: Effect.Effect<void> }

/** A live generation for Stop's census (CP-ocp-065 C-3): running, or settled with its notice not yet acknowledged. */
export type Live = {
  readonly id: string
  readonly generation: number
  readonly status: Status
  readonly recovery: Recovery
  readonly notificationID?: SessionMessage.ID
  /** This generation's settled outcome, also once its slot is replaced or its entry acknowledged. */
  readonly outcome: Effect.Effect<Info>
}

export interface Interface {
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly start: (input: StartInput) => Effect.Effect<Info>
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly block: (input: BlockInput) => Effect.Effect<BlockResult | undefined>
  /** With `generation`, backgrounds that generation only (a replaced slot is untouched). */
  readonly background: (id: string, options?: { readonly generation?: number }) => Effect.Effect<Info | undefined>
  readonly backgroundAll: (input: BackgroundAllInput) => Effect.Effect<Info[]>
  /** Cancels the running generation; with `generation`, only that generation (a replaced slot is untouched). */
  readonly cancel: (id: string, options?: { readonly generation?: number }) => Effect.Effect<Info | undefined>
  readonly cancelSession: (sessionID: SessionSchema.ID) => Effect.Effect<Info[]>
  readonly pendingBackground: Effect.Effect<readonly Background[]>
  readonly runningBackground: Effect.Effect<readonly Recovery[]>
  readonly backgroundJobs: Effect.Effect<readonly JobList.Item[]>
  readonly completeBackground: (notificationID: SessionMessage.ID) => Effect.Effect<void>
  /** Starts a gated generation, joins a ready one with a reservation, or asks the caller to wait (CP-ocp-065 C-2). */
  readonly attach: (input: StartInput) => Effect.Effect<Attach>
  /**
   * Installs the run mark (position and launch debt), writes a background generation's record, then opens the
   * generation to joiners. A failed write leaves it closed. Idempotent.
   */
  readonly ready: (
    id: string,
    generation: number,
    since: number | undefined,
    debt?: ReadonlyArray<string>,
  ) => Effect.Effect<void>
  /** Releases one joiner's reservation. Call exactly once per join. */
  readonly release: (id: string, generation: number) => Effect.Effect<void>
  /** Stops joins to the generation and waits, outside the lock, until its reservations are released. */
  readonly seal: (id: string, generation: number) => Effect.Effect<void>
  /** Merges marks into a generation's entry and durable record, keyed by job id or notificationID. */
  readonly mark: (key: { readonly id: string; readonly generation?: number } | { readonly notificationID: SessionMessage.ID }, marks: Marks) => Effect.Effect<void>
  /** Marks of a generation's entry, by job id or notificationID. */
  readonly marks: (key: { readonly id: string; readonly generation?: number } | { readonly notificationID: SessionMessage.ID }) => Effect.Effect<Marks | undefined>
  /**
   * Whether `id` runs an admitted generation: running, not settling, and open (`ready`), not a slot only reserved for
   * a launch still awaiting its admission, which may yet fail (review B5).
   */
  readonly admitted: (id: string) => Effect.Effect<boolean>
  /** Every recoverable generation that is running or awaits notice acknowledgement. */
  readonly live: Effect.Effect<readonly Live[]>
  /** `live` read synchronously from the committed state, for a decision that must not act on an earlier read (CP-ocp-116). */
  readonly liveNow: () => readonly Live[]
  /** Recoverable registrations and terminal transitions, independent of delivery changes (CP-ocp-082). */
  readonly liveVersion: () => number
  readonly liveChanged: (since: number) => Effect.Effect<void>
  /** Monotonic process-local counter of background-record and delivery changes (CP-ocp-065 C-1). Synchronous. */
  readonly version: () => number
  /** Resolves once `version` exceeds `since`. */
  readonly changed: (since: number) => Effect.Effect<void>
  /** Records a delivery change that wrote no record (an admitted notice). */
  readonly bump: Effect.Effect<void>
  /** Generation number most recently assigned; a Stop's epoch. */
  readonly generations: Effect.Effect<number>
  /** Whether an explicit caller cancellation stopped this job (not shutdown teardown). */
  readonly isCancelled: (id: string) => Effect.Effect<boolean>
  readonly currentGeneration: (
    id: string,
  ) => Effect.Effect<{ readonly generation: number; readonly running: boolean } | undefined>
  // ACF: CP-ocp-065. The three subagent-report operations below serve upstream's per-idle report path
  // (`session/execution/subagent-report.ts`, #63209), which ACF's subagent protocol does not wire; nothing in
  // ACF's delegation calls them, so `settling` and `reported` stay false.
  readonly prepareSubagentReport: (id: string, boundGeneration?: number) => Effect.Effect<SubagentReportState>
  readonly recordSubagentReport: (report: SubagentOutboxReport) => Effect.Effect<void>
  readonly deleteBackgroundRow: (notificationID: SessionMessage.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Job") {}

function snapshot(job: Active): Info {
  return {
    ...job.info,
    ...(job.info.metadata ? { metadata: { ...job.info.metadata } } : {}),
  }
}

function ownerSessionID(recovery: Recovery): SessionSchema.ID {
  return recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
}

function recoveryTitle(job: Active, recovery: Recovery): string | null {
  if (job.info.title !== undefined) return job.info.title
  if (recovery.kind === "shell") return recovery.command
  if (recovery.kind === "subagent") return recovery.description
  if (recovery.kind === "codemode") return "Code Mode script"
  return recovery.path
}

/**
 * A record's stored recipe (M0): the job table is the only durable authority, so ACF's delivery marks ride in
 * `recovery._acf`, present keys only; `false` is kept and absence is never written.
 */
function stored(recovery: Recovery, marks: Marks) {
  const acf: Marks = {
    ...(marks.evidence !== undefined ? { evidence: marks.evidence } : {}),
    ...(marks.exhausted !== undefined ? { exhausted: marks.exhausted } : {}),
    ...(marks.abandoned !== undefined ? { abandoned: marks.abandoned } : {}),
    ...(marks.cause !== undefined ? { cause: marks.cause } : {}),
  }
  return Object.keys(acf).length === 0 ? recovery : { ...recovery, _acf: acf }
}

/** A stored row's public record: its `_acf` marks return to their outer fields, and decoding drops `_acf`. */
function decodeRow(row: typeof JobTable.$inferSelect) {
  return decodeBackground({
    id: row.id,
    notificationID: row.notification_id,
    recovery: row.recovery,
    status: row.status,
    ...(row.output !== null ? { output: row.output } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...row.recovery._acf,
  })
}

function matchesSession(job: Active, sessionID: SessionSchema.ID) {
  if (job.info.metadata?.sessionID === sessionID) return true
  if (job.blockingSessions.has(sessionID)) return true
  if (!job.recovery) return false
  if (job.recovery.kind === "subagent")
    return job.recovery.parentSessionID === sessionID || job.recovery.childSessionID === sessionID
  return job.recovery.sessionID === sessionID
}

function errorText(cause: Cause.Cause<unknown>) {
  const render = (error: Error): string => {
    const message = error.message || error.name || "Unknown error"
    if (!(error.cause instanceof Error)) return message
    const detail = render(error.cause)
    return detail === message || detail.startsWith(`${message}\n`) ? detail : `${message}\nCaused by: ${detail}`
  }
  return Cause.prettyErrors(cause).map(render).join("\n") || "Unknown error"
}

function incrementSession(input: Map<SessionSchema.ID, number>, sessionID: SessionSchema.ID) {
  return new Map(input).set(sessionID, (input.get(sessionID) ?? 0) + 1)
}

function decrementSession(input: Map<SessionSchema.ID, number>, sessionID: SessionSchema.ID) {
  const count = input.get(sessionID)
  if (count === undefined) return input
  const next = new Map(input)
  if (count <= 1) next.delete(sessionID)
  else next.set(sessionID, count - 1)
  return next
}

/**
 * Makes one scoped, process-local registry backed by the durable SQLite `job` table for
 * backgrounded work until its completion notification is admitted.
 */
export const make = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const state: State = {
    jobs: yield* SynchronizedRef.make(new Map()),
    scope: yield* Scope.Scope,
  }
  // ACF: CP-ocp-065: a change counter with a one-shot signal per value, and generation numbering.
  const counter = { version: 0, signal: Deferred.makeUnsafe<void>(), generations: 0 }
  const bumpUnsafe = () => {
    counter.version++
    const signal = counter.signal
    counter.signal = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(signal, Exit.void)
  }
  const bump = Effect.sync(bumpUnsafe)
  const changed = (since: number): Effect.Effect<void> =>
    Effect.suspend(() =>
      counter.version > since ? Effect.void : Deferred.await(counter.signal).pipe(Effect.andThen(changed(since))),
    )
  const liveness = { version: 0, signal: Deferred.makeUnsafe<void>() }
  const changedLive = () => {
    liveness.version++
    const signal = liveness.signal
    liveness.signal = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(signal, Exit.void)
  }
  const liveChanged = (since: number): Effect.Effect<void> =>
    Effect.suspend(() =>
      liveness.version > since ? Effect.void : Deferred.await(liveness.signal).pipe(Effect.andThen(liveChanged(since))),
    )
  const gate = (ready: boolean): Gate => ({ ready, readied: Deferred.makeUnsafe<void>(), sealed: false, reservations: 0 })
  const openGate = (gate: Gate) => {
    if (gate.ready) return
    gate.ready = true
    Deferred.doneUnsafe(gate.readied, Exit.void)
  }
  // ACF: CP-ocp-065 C-2 and audit F11. A generation that ends before its initial admission wakes the callers waiting
  // on its gate, which retry against the settled slot, but its gate stays unready: it was never admitted work, so it
  // writes no record, is never listed and publishes no update (review S3).
  const wakeGate = (gate: Gate) => {
    Deferred.doneUnsafe(gate.readied, Exit.void)
  }
  const bus = Option.getOrUndefined(yield* Effect.serviceOption(Bus.Service))

  // Clients follow listed jobs through this instead of polling the list.
  const updated = (listed: JobInfo | undefined) =>
    bus && listed ? bus.publish(Event.Updated, { info: listed }).pipe(Effect.asVoid) : Effect.void
  const listed = (info: Info, recovery: Recovery | undefined) => (recovery ? JobList.item(info, recovery) : undefined)

  const consume = (id: string, generation: Scope.Closeable) =>
    SynchronizedRef.update(state.jobs, (jobs) => {
      const job = jobs.get(id)
      if (!job || job.scope !== generation || job.info.status === "running" || job.consumed) return jobs
      const next = new Map(jobs)
      // Order history by first consumption, not by start time or subsequent reads.
      next.delete(id)
      next.set(id, { ...job, consumed: true })
      const completed = [...next].filter(([, job]) => job.consumed && !job.info.notificationID)
      for (const [id] of completed.slice(0, -COMPLETED_LIMIT)) next.delete(id)
      return next
    })

  // A generation whose initial prompt is not yet admitted (an unready gate) has no recoverable record: restart
  // must never run a task that was never admitted (CP-ocp-065 audit F11). `ready` writes the record.
  const persistBackground = Effect.fnUntraced(function* (job: Active, opening = false) {
    if (!job.recovery || !job.info.notificationID || !(job.gate.ready || opening)) return
    const now = yield* Clock.currentTimeMillis
    const values = {
      notification_id: job.info.notificationID,
      id: job.info.id,
      session_id: ownerSessionID(job.recovery),
      child_session_id: job.recovery.kind === "subagent" ? job.recovery.childSessionID : null,
      kind: job.recovery.kind,
      title: recoveryTitle(job, job.recovery),
      status: job.info.status,
      output: job.info.output ?? null,
      error: job.info.error ?? null,
      recovery: stored(job.recovery, job.marks),
      time_created: job.info.started_at,
      time_updated: now,
    }
    yield* db
      .insert(JobTable)
      .values(values)
      .onConflictDoUpdate({
        target: JobTable.notification_id,
        set: {
          status: values.status,
          output: values.output,
          error: values.error,
          recovery: values.recovery,
          time_updated: now,
        },
      })
      .run()
      .pipe(Effect.orDie)
    bumpUnsafe()
  })

  const settle = Effect.fnUntraced(function* (id: string, active: Active, exit: Exit.Exit<string, unknown>) {
    const completed_at = yield* Clock.currentTimeMillis
    const status: Exclude<Status, "running"> = Exit.isSuccess(exit)
      ? "completed"
      : Cause.hasInterruptsOnly(exit.cause)
        ? "cancelled"
        : "error"
    const output = Exit.isSuccess(exit) ? exit.value : undefined
    const error = Exit.isFailure(exit) ? errorText(exit.cause) : undefined
    const terminal = (job: Active): Active => ({
      ...job,
      blockingSessions: new Map<SessionSchema.ID, number>(),
      info: {
        ...job.info,
        status,
        completed_at,
        ...(output !== undefined ? { output } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    })
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs): Effect.fn.Return<readonly [FinishResult, Map<string, Active>]> {
        const job = jobs.get(id)
        // Teardown (this registry closing) is not a terminal outcome: leave the job and its durable row running for
        // the next server. The scope's own finalizer interrupts its observers. A cancel has already settled the job
        // as cancelled before interrupting its work.
        if (status === "cancelled" && active.scope.state._tag === "Closed") return [{}, jobs]
        // A newer generation may already have replaced this one in the registry. Its waiters still
        // need their deferred resolved and its scope closed, so never drop the settlement on the floor.
        if (!job || job.scope !== active.scope) {
          return [
            {
              info: snapshot(terminal(active)),
              done: active.done,
              scope: active.scope,
              admitted: active.gate.ready,
            },
            jobs,
          ]
        }
        if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
        const next = terminal(job)
        // ACF: CP-ocp-065 C-2. Waiters on an unready gate retry against the settled slot; an unadmitted generation
        // stays unready, so it is neither recorded nor listed (review S3).
        wakeGate(job.gate)
        const admitted = job.gate.ready
        // ACF: CP-ocp-082. A recoverable registration's terminal transition.
        const live = job.recovery !== undefined
        if (job.consumed) {
          const remaining = new Map(jobs)
          remaining.delete(id)
          return [{ info: snapshot(next), done: job.done, scope: job.scope, live, admitted }, remaining]
        }
        // A consumed job's notification row is gone; persisting here would resurrect it.
        // A settling generation's row belongs to the settlement commit; leaving it alone keeps
        // conflict-retained markers and late settlements consistent.
        if (status !== "cancelled" && !job.settling && !job.consumed) yield* persistBackground(next)
        return [
          { info: snapshot(next), done: job.done, scope: job.scope, live, admitted },
          new Map(jobs).set(id, next),
        ]
      }),
    ).pipe(
      Effect.tap((result) => result.live ? Effect.sync(changedLive) : Effect.void),
      Effect.uninterruptible,
    )
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info)
    // ACF: a generation that was never admitted publishes nothing (review S3).
    if (result.done && result.info && result.admitted) yield* updated(listed(result.info, active.recovery))
    if (result.scope) {
      yield* Scope.close(result.scope, Exit.void).pipe(Effect.forkIn(state.scope, { startImmediately: true }))
    }
    return result.info
  })

  const get: Interface["get"] = Effect.fn("Job.get")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job) return undefined
    return snapshot(job)
  })

  // One registry step: join a running generation (`join` decides how), or register a new generation.
  const begin = <J>(
    input: StartInput,
    options: { readonly ready: boolean; readonly join: (existing: Active) => J },
  ): Effect.Effect<
    { readonly joined: J } | { readonly info: Info; readonly generation: number; readonly outcome: Effect.Effect<Info> }
  > =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const started_at = yield* Clock.currentTimeMillis
        const done = yield* Deferred.make<Info>()
        const backgrounded = yield* Deferred.make<Info>()
        const result = yield* SynchronizedRef.modifyEffect(
          state.jobs,
          Effect.fnUntraced(function* (jobs): Effect.fn.Return<
            readonly [{ joined: J } | StartResult, Map<string, Active>]
          > {
            const existing = jobs.get(input.id)
            // A settling generation is already reporting; new work starts a fresh generation.
            // ACF: CP-ocp-065 C-2. `join` decides how a caller joins the running generation.
            if (existing?.info.status === "running" && !existing.settling) {
              return [{ joined: options.join(existing) }, jobs]
            }
            const scope = yield* Scope.fork(state.scope, "parallel")
            // Closing the registry interrupts the work without settling it; interrupt its observers too.
            yield* Scope.addFinalizer(scope, Deferred.interrupt(done))
            const notificationID =
              input.notificationID ?? (input.background && input.recovery ? SessionMessage.ID.create() : undefined)
            // ACF: CP-ocp-065. Numbered synchronously, so `generations` and `liveNow` read it without yielding.
            const generation = ++counter.generations
            const job: Active = {
              info: {
                id: input.id,
                type: input.type,
                title: input.title,
                status: "running" as const,
                started_at,
                metadata: input.metadata,
                ...(notificationID ? { notificationID } : {}),
                // ACF: CP-ocp-065 C-3.
                ...(input.marks?.cause !== undefined ? { cause: input.marks.cause } : {}),
                generation,
              },
              done,
              backgrounded,
              scope,
              generation,
              blockingSessions: new Map<SessionSchema.ID, number>(),
              isBackgrounded: input.background === true,
              settling: false,
              consumed: false,
              reported: false,
              cancelledByCaller: false,
              recovery: input.recovery,
              cancel: input.cancel,
              // ACF: CP-ocp-065 C-2/C-4.
              gate: gate(options.ready),
              marks: input.marks ?? {},
            }
            // Background work becomes durable before its run is forked, so no drain can observe
            // an unmarked period. ACF: an unready gate defers the record to `ready` (audit F11).
            if (job.isBackgrounded) yield* persistBackground(job)
            return [{ info: snapshot(job), job, generation }, new Map(jobs).set(input.id, job)]
          }),
        )
        if ("joined" in result) return result
        // ACF: CP-ocp-082. Publish only after the registry mutation, and before the new generation can execute.
        if (input.recovery) changedLive()
        // ACF: CP-ocp-065 C-2. A gated generation is listed from `ready`, once its initial admission wrote its record:
        // before that it is not yet startable work a client could act on (a failed admission never appears).
        if (result.job.isBackgrounded && result.job.gate.ready) yield* updated(listed(result.info, result.job.recovery))
        yield* restore(input.run).pipe(
          Effect.exit,
          Effect.flatMap((exit) => settle(input.id, result.job, exit)),
          Effect.asVoid,
          Effect.forkIn(result.job.scope, { startImmediately: true }),
        )
        return { info: result.info, generation: result.generation, outcome: Deferred.await(done) }
      }),
    )

  const start: Interface["start"] = Effect.fnUntraced(function* (input) {
    const result = yield* begin(input, { ready: true, join: snapshot })
    return "joined" in result ? result.joined : result.info
  })

  const attach: Interface["attach"] = Effect.fn("Job.attach")(function* (input) {
    const result = yield* begin(input, {
      ready: false,
      join: (existing): Attach => {
        // A gate created by plain `start` (restart recovery) is ready from the outset.
        if (!existing.gate.ready) return { type: "wait", until: Deferred.await(existing.gate.readied) }
        if (existing.gate.sealed) return { type: "wait", until: Deferred.await(existing.done).pipe(Effect.asVoid) }
        existing.gate.reservations++
        return {
          type: "joined",
          info: snapshot(existing),
          generation: existing.generation,
          outcome: Deferred.await(existing.done),
          background: existing.isBackgrounded,
        }
      },
    })
    if ("joined" in result) return result.joined
    return { type: "started" as const, info: result.info, generation: result.generation, outcome: result.outcome }
  })

  const find = (jobs: Map<string, Active>, id: string, generation: number) => {
    const job = jobs.get(id)
    return job?.generation === generation ? job : undefined
  }

  const ready: Interface["ready"] = Effect.fn("Job.ready")(function* (id, generation, since, debt) {
    const opened = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs): Effect.fn.Return<readonly [JobInfo | undefined, Map<string, Active>]> {
        const job = find(jobs, id, generation)
        if (!job) return [undefined, jobs]
        // ACF: a generation that already ended before its admission was confirmed stays unadmitted: its issuing call
        // reports the outcome, and restart must find no record of it (review S3).
        if (!job.gate.ready && job.info.status !== "running") {
          wakeGate(job.gate)
          return [undefined, jobs]
        }
        const opening = !job.gate.ready
        const next =
          job.recovery?.kind !== "subagent" || (since === undefined && debt === undefined)
            ? job
            : {
                ...job,
                recovery: {
                  ...job.recovery,
                  ...(since === undefined ? {} : { since }),
                  ...(debt === undefined ? {} : { debt: [...debt] }),
                },
              }
        // The record a background generation could not write before its initial admission; the gate opens only
        // once it is written (confirmation N1).
        if (opening || next !== job) yield* persistBackground(next, opening)
        openGate(job.gate)
        const item = opening && next.isBackgrounded ? listed(snapshot(next), next.recovery) : undefined
        return [item, next === job ? jobs : new Map(jobs).set(id, next)]
      }),
    )
    // The listing `begin` held back for this gated generation.
    yield* updated(opened)
  })

  const release: Interface["release"] = Effect.fn("Job.release")(function* (id, generation) {
    yield* SynchronizedRef.update(state.jobs, (jobs) => {
      const job = find(jobs, id, generation)
      if (!job || job.gate.reservations === 0) return jobs
      job.gate.reservations--
      if (job.gate.reservations === 0 && job.gate.drained) Deferred.doneUnsafe(job.gate.drained, Exit.void)
      return jobs
    })
  })

  const seal: Interface["seal"] = Effect.fn("Job.seal")(function* (id, generation) {
    const drained = yield* SynchronizedRef.modify(state.jobs, (jobs) => {
      const job = find(jobs, id, generation)
      if (!job) return [undefined, jobs] as const
      job.gate.sealed = true
      openGate(job.gate)
      if (job.gate.reservations === 0) return [undefined, jobs] as const
      job.gate.drained ??= Deferred.makeUnsafe<void>()
      return [job.gate.drained, jobs] as const
    })
    if (drained) yield* Deferred.await(drained)
  })

  const keyed = (
    jobs: Map<string, Active>,
    key: { readonly id: string; readonly generation?: number } | { readonly notificationID: SessionMessage.ID },
  ) => {
    if (!("id" in key)) return [...jobs.values()].find((job) => job.info.notificationID === key.notificationID)
    const job = jobs.get(key.id)
    return key.generation === undefined || job?.generation === key.generation ? job : undefined
  }

  const mark: Interface["mark"] = Effect.fn("Job.mark")(function* (key, marks) {
    yield* SynchronizedRef.updateEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs) {
        const job = keyed(jobs, key)
        if (job) {
          const next = {
            ...job,
            marks: { ...job.marks, ...marks },
            info: { ...job.info, ...(marks.cause !== undefined ? { cause: marks.cause } : {}) },
          }
          yield* persistBackground(next)
          return new Map(jobs).set(job.info.id, next)
        }
        if ("id" in key) return jobs
        // A record recovered from an earlier process may have no entry here: merge the marks into its row alone,
        // within this critical section. Status, output and recipe are not rewritten; an acknowledged row stays gone.
        const merged = yield* db
          .update(JobTable)
          .set({
            recovery: sql`json_set(${JobTable.recovery}, '$._acf', json_patch(coalesce(json_extract(${JobTable.recovery}, '$._acf'), '{}'), json(${JSON.stringify(marks)})))`,
            time_updated: yield* Clock.currentTimeMillis,
          })
          .where(eq(JobTable.notification_id, key.notificationID))
          .returning({ notificationID: JobTable.notification_id })
          .get()
          .pipe(Effect.orDie)
        if (merged !== undefined) bumpUnsafe()
        return jobs
      }),
    )
  })

  const marksOf: Interface["marks"] = Effect.fn("Job.marks")(function* (key) {
    const entry = keyed(yield* SynchronizedRef.get(state.jobs), key)
    if (entry !== undefined || "id" in key) return entry?.marks
    // A record recovered from an earlier process has no entry here: its durable marks.
    const row = yield* db
      .select()
      .from(JobTable)
      .where(eq(JobTable.notification_id, key.notificationID))
      .get()
      .pipe(Effect.orDie)
    if (row === undefined) return undefined
    const decoded = decodeRow(row)
    if (!Result.isSuccess(decoded)) return undefined
    return recordMarks(decoded.success)
  })

  const liveNow: Interface["liveNow"] = () =>
    [...SynchronizedRef.getUnsafe(state.jobs).values()].flatMap((job): Live[] =>
      job.recovery && (job.info.status === "running" || job.info.notificationID !== undefined)
        ? [
            {
              id: job.info.id,
              generation: job.generation,
              status: job.info.status,
              recovery: job.recovery,
              ...(job.info.notificationID ? { notificationID: job.info.notificationID } : {}),
              outcome: Deferred.await(job.done),
            },
          ]
        : [],
    )
  const live: Interface["live"] = Effect.sync(liveNow).pipe(Effect.withSpan("Job.live"))

  const admitted: Interface["admitted"] = (id) =>
    SynchronizedRef.get(state.jobs).pipe(
      Effect.map((jobs) => {
        const job = jobs.get(id)
        return job !== undefined && job.info.status === "running" && !job.settling && job.gate.ready
      }),
    )

  const wait: Interface["wait"] = Effect.fn("Job.wait")(function* (input) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(input.id)
    if (!job) return { timedOut: false }
    return yield* Effect.gen(function* () {
      if (job.info.status !== "running") return { info: snapshot(job), timedOut: false }
      if (input.timeout === undefined) return { info: yield* Deferred.await(job.done), timedOut: false }
      if (input.timeout <= 0) return { info: snapshot(job), timedOut: true }
      const info = yield* Deferred.await(job.done).pipe(Effect.timeoutOption(input.timeout))
      if (info._tag === "Some") return { info: info.value, timedOut: false }
      return { info: snapshot(job), timedOut: true }
    }).pipe(
      // Recoverable wait -> background is a supported handoff, even after failure.
      Effect.tap((result) =>
        result.info?.status === "running" || job.recovery ? Effect.void : consume(input.id, job.scope),
      ),
    )
  })

  // Bound to the blocked generation: a replacement slot keeps its own callers' blocks (CP-ocp-065 audit F1).
  const removeBlock = Effect.fnUntraced(function* (input: BlockInput, generation: Scope.Closeable) {
    yield* SynchronizedRef.update(state.jobs, (jobs) => {
      const job = jobs.get(input.id)
      if (!job || job.scope !== generation || job.info.status !== "running" || job.isBackgrounded) return jobs
      return new Map(jobs).set(input.id, {
        ...job,
        blockingSessions: decrementSession(job.blockingSessions, input.sessionID),
      })
    })
  })

  const block: Interface["block"] = Effect.fnUntraced(function* (input) {
    const parent = yield* BlockingParent
    const tracksSession = parent === undefined || parent === input.id
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [BlockStart, Map<string, Active>] => {
      const job = jobs.get(input.id)
      if (!job || (input.generation !== undefined && job.generation !== input.generation)) return [{ type: "missing" }, jobs]
      if (job.info.status !== "running") return [{ type: "finished", info: snapshot(job), generation: job.scope }, jobs]
      if (job.isBackgrounded) return [{ type: "backgrounded", info: snapshot(job) }, jobs]
      return [
        { type: "wait", wait: { done: job.done, backgrounded: job.backgrounded, generation: job.scope } },
        tracksSession
          ? new Map(jobs).set(input.id, {
              ...job,
              blockingSessions: incrementSession(job.blockingSessions, input.sessionID),
            })
          : jobs,
      ]
    })
    if (result.type === "missing") return undefined
    if (result.type === "finished") {
      yield* consume(input.id, result.generation)
      return { type: "finished", info: result.info }
    }
    if (result.type === "backgrounded") return { type: "backgrounded", info: result.info }
    return yield* Effect.raceFirst(
      Deferred.await(result.wait.done).pipe(Effect.map((info) => ({ type: "finished" as const, info }))),
      Deferred.await(result.wait.backgrounded).pipe(Effect.map((info) => ({ type: "backgrounded" as const, info }))),
    ).pipe(
      Effect.tap((outcome) => (outcome.type === "finished" ? consume(input.id, result.wait.generation) : Effect.void)),
      Effect.ensuring(tracksSession ? removeBlock(input, result.wait.generation) : Effect.void),
    )
  })

  const markBackground = Effect.fnUntraced(function* (job: Active) {
    const next = {
      ...job,
      isBackgrounded: true,
      blockingSessions: new Map<SessionSchema.ID, number>(),
      info: {
        ...job.info,
        ...(job.recovery ? { notificationID: job.info.notificationID ?? SessionMessage.ID.create() } : {}),
      },
    }
    yield* persistBackground(next)
    return next
  })

  const background: Interface["background"] = Effect.fn("Job.background")(function* (id, options) {
    let moved: JobInfo | undefined
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs): Effect.fn.Return<readonly [BackgroundResult, Map<string, Active>]> {
        const job = jobs.get(id)
        if (job && options?.generation !== undefined && job.generation !== options.generation) return [{}, jobs]
        // Recoverable work may finish before the caller backgrounds it.
        if (!job || (job.info.status !== "running" && !job.recovery)) return [{}, jobs]
        if (job.isBackgrounded) return [{ info: snapshot(job) }, jobs]
        const next = yield* markBackground(job)
        moved = listed(next.info, next.recovery)
        return [{ info: snapshot(next), backgrounded: job.backgrounded }, new Map(jobs).set(id, next)]
      }),
    )
    if (result.info && result.backgrounded) yield* Deferred.succeed(result.backgrounded, result.info)
    yield* updated(moved)
    return result.info
  })

  const backgroundAll: Interface["backgroundAll"] = Effect.fn("Job.backgroundAll")(function* (input) {
    const moved: (JobInfo | undefined)[] = []
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs): Effect.fn.Return<
        readonly [Required<BackgroundResult>[], Map<string, Active>]
      > {
        const results: Required<BackgroundResult>[] = []
        const next = new Map(jobs)
        for (const [id, job] of jobs) {
          if (job.info.status !== "running") continue
          if (job.isBackgrounded) continue
          if (input.type !== undefined && job.info.type !== input.type) continue
          if (!job.blockingSessions.has(input.sessionID)) continue
          const updated = yield* markBackground(job)
          results.push({ info: snapshot(updated), backgrounded: job.backgrounded })
          moved.push(listed(updated.info, updated.recovery))
          next.set(id, updated)
        }
        return [results, next]
      }),
    )
    yield* Effect.forEach(result, (item) => Deferred.succeed(item.backgrounded, item.info), { discard: true })
    yield* Effect.forEach(moved, updated, { discard: true })
    return result.map((item) => item.info)
  })

  // Shared by generation-aware `cancel` and session deletion, which persists nothing (its rows are being deleted).
  const cancelInternal = Effect.fnUntraced(function* (
    id: string,
    options?: { readonly generation?: number },
    persist = true,
  ) {
    const completed_at = yield* Clock.currentTimeMillis
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs): Effect.fn.Return<readonly [FinishResult, Map<string, Active>]> {
        const job = jobs.get(id)
        if (!job) return [{}, jobs]
        if (options?.generation !== undefined && job.generation !== options.generation) return [{}, jobs]
        if (job.info.status !== "running") return [{ info: snapshot(job), generation: job.scope }, jobs]
        const next = {
          ...job,
          blockingSessions: new Map<SessionSchema.ID, number>(),
          cancelledByCaller: persist,
          info: {
            ...job.info,
            status: "cancelled" as const,
            completed_at,
          },
        }
        // Settling work owns its outbox row: the settlement commit writes or deletes it.
        if (persist && !job.settling) yield* persistBackground(next)
        // ACF: CP-ocp-065 C-2. Waiters retry; an unadmitted generation stays unready and unlisted (review S3).
        wakeGate(job.gate)
        return [
          {
            info: snapshot(next),
            done: job.done,
            scope: job.scope,
            generation: job.scope,
            cancel: job.cancel,
            listed: job.gate.ready ? listed(next.info, job.recovery) : undefined,
            // ACF: CP-ocp-082.
            live: job.recovery !== undefined,
          },
          new Map(jobs).set(id, next),
        ]
      }),
    ).pipe(
      Effect.tap((result) => result.live ? Effect.sync(changedLive) : Effect.void),
      Effect.uninterruptible,
    )
    if (result.cancel) yield* result.cancel
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info)
    if (result.done) yield* updated(result.listed)
    if (result.scope) yield* Scope.close(result.scope, Exit.void)
    if (result.generation) yield* consume(id, result.generation)
    return result.info
  })

  const cancel: Interface["cancel"] = Effect.fn("Job.cancel")((id, options) => cancelInternal(id, options))

  const cancelSession: Interface["cancelSession"] = Effect.fn("Job.cancelSession")(function* (sessionID) {
    const ids = [...(yield* SynchronizedRef.get(state.jobs)).values()]
      .filter((job) => job.info.status === "running" && matchesSession(job, sessionID))
      .map((job) => job.info.id)
    const cancelled = yield* Effect.forEach(ids, (id) => cancelInternal(id, undefined, false))
    const removed = yield* db
      .delete(JobTable)
      .where(or(eq(JobTable.session_id, sessionID), eq(JobTable.child_session_id, sessionID)))
      .returning({ notificationID: JobTable.notification_id })
      .all()
      .pipe(Effect.orDie)
    // Removed records are a delivery change: a hold waiting on an owed result re-reads (CP-ocp-065 C-1).
    if (removed.length > 0) bumpUnsafe()
    yield* SynchronizedRef.update(state.jobs, (jobs) => {
      const next = new Map(jobs)
      for (const [id, job] of jobs) {
        if (matchesSession(job, sessionID)) next.delete(id)
      }
      return next
    })
    return cancelled.filter((info): info is Info => info !== undefined)
  })

  const pendingBackground: Interface["pendingBackground"] = Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(JobTable)
      .orderBy(asc(JobTable.time_created), asc(JobTable.notification_id))
      .all()
      .pipe(Effect.orDie)
    return Array.filterMap(rows, decodeRow)
  }).pipe(Effect.withSpan("Job.pendingBackground"))

  const runningBackground: Interface["runningBackground"] = SynchronizedRef.get(state.jobs).pipe(
    Effect.map((jobs) =>
      [...jobs.values()].flatMap((job) =>
        job.isBackgrounded && job.info.status === "running" && !job.settling && !job.consumed && job.recovery
          ? [job.recovery]
          : [],
      ),
    ),
    Effect.withSpan("Job.runningBackground"),
  )

  const completeBackground: Interface["completeBackground"] = Effect.fn("Job.completeBackground")((notificationID) =>
    SynchronizedRef.updateEffect(state.jobs, (jobs) =>
      Effect.gen(function* () {
        yield* db.delete(JobTable).where(eq(JobTable.notification_id, notificationID)).run().pipe(Effect.orDie)
        bumpUnsafe()
        const entry = [...jobs].find(([, job]) => job.info.notificationID === notificationID)
        if (!entry) return jobs
        // Still-running work keeps its entry, but must not persist its row again when it settles.
        if (entry[1].info.status === "running") return new Map(jobs).set(entry[0], { ...entry[1], consumed: true })
        const next = new Map(jobs)
        next.delete(entry[0])
        return next
      }),
    ),
  )

  const currentGeneration: Interface["currentGeneration"] = Effect.fn("Job.currentGeneration")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job) return undefined
    return { generation: job.generation, running: job.info.status === "running" && !job.settling }
  })

  const isCancelled: Interface["isCancelled"] = Effect.fn("Job.isCancelled")(function* (id) {
    return (yield* SynchronizedRef.get(state.jobs)).get(id)?.cancelledByCaller === true
  })

  const prepareSubagentReport: Interface["prepareSubagentReport"] = Effect.fn("Job.prepareSubagentReport")(
    function* (id, boundGeneration) {
      return yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [SubagentReportState, Map<string, Active>] => {
        const job = jobs.get(id)
        // A generation reports at most once, even when an earlier attempt only observed a cancel.
        if (!job?.isBackgrounded || job.reported || !job.info.notificationID || job.recovery?.kind !== "subagent") {
          return [{ mode: "none" }, jobs]
        }
        const live = job.info.status === "running" && !job.settling
        // A cancel within this busy period already consumed the live entry, but it still belongs
        // here. A creation-tick interruption never bound a generation, so any cancel matches.
        const cancelled =
          job.info.status === "cancelled" && (boundGeneration === undefined || job.generation === boundGeneration)
        if (!live && !cancelled) return [{ mode: "none" }, jobs]
        const updated: Active = {
          ...job,
          reported: true,
          ...(job.info.status === "running" ? { settling: true } : {}),
        }
        const next = new Map(jobs).set(id, updated)
        return [
          {
            mode: "background",
            notificationID: job.info.notificationID,
            recovery: job.recovery,
            startedAt: job.info.started_at,
          },
          next,
        ]
      })
    },
  )

  // Called from inside Bus.publish's BEGIN IMMEDIATE commit callback: pure SQL only, never state.jobs.
  const recordSubagentReport: Interface["recordSubagentReport"] = Effect.fn("Job.recordSubagentReport")(
    function* (report) {
      const now = yield* Clock.currentTimeMillis
      yield* db
        .insert(JobTable)
        .values({
          notification_id: report.notificationID,
          id: report.recovery.childSessionID,
          session_id: report.recovery.parentSessionID,
          child_session_id: report.recovery.childSessionID,
          kind: "subagent",
          title: report.recovery.description,
          status: report.status,
          output: report.output ?? null,
          error: report.error ?? null,
          recovery: report.recovery,
          time_created: report.startedAt ?? now,
          time_updated: now,
        })
        .onConflictDoUpdate({
          target: JobTable.notification_id,
          set: {
            status: report.status,
            output: report.output ?? null,
            error: report.error ?? null,
            recovery: report.recovery,
            time_updated: now,
          },
        })
        .run()
        .pipe(Effect.orDie)
    },
  )

  const deleteBackgroundRow: Interface["deleteBackgroundRow"] = Effect.fn("Job.deleteBackgroundRow")((notificationID) =>
    db.delete(JobTable).where(eq(JobTable.notification_id, notificationID)).run().pipe(Effect.orDie, Effect.asVoid),
  )

  return Service.of({
    get,
    start,
    wait,
    block,
    background,
    backgroundAll,
    cancel,
    cancelSession,
    pendingBackground,
    runningBackground,
    // ACF: CP-ocp-065 C-2. Lists only generations whose gate is open: a gated one has no record until `ready`.
    backgroundJobs: SynchronizedRef.get(state.jobs).pipe(
      Effect.flatMap((jobs) => SynchronizedRef.make(new Map([...jobs].filter(([, job]) => job.gate.ready)))),
      Effect.flatMap((jobs) => JobList.read(db, jobs)),
    ),
    completeBackground,
    // ACF: CP-ocp-065/082/116.
    attach,
    ready,
    release,
    seal,
    mark,
    marks: marksOf,
    admitted,
    live,
    liveNow,
    liveVersion: () => liveness.version,
    liveChanged,
    version: () => counter.version,
    changed,
    bump,
    generations: Effect.sync(() => counter.generations),
    isCancelled,
    currentGeneration,
    prepareSubagentReport,
    recordSubagentReport,
    deleteBackgroundRow,
  })
})

const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })
