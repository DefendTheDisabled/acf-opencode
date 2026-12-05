import {
  CONTEXT_API_FEATURES,
  CONTEXT_API_VERSION,
  HOOK_BUDGETS,
  userOnly,
} from "../../../../plugin/src/promise/acf-context.js"
import type {
  CommitResult,
  CommitView,
  Boundary,
  ContextDomain,
  ContextOwnerConflict,
  ContextStatus,
  FloorInput,
  FloorOutcome,
  FloorResult,
  ImportCommitInput,
  LabelOrdinal,
  LabelTemplate,
  LifecycleEvent,
  OwnerState,
  PreRenderFacts,
  PreparedInput,
  ProjectInput,
  Projection,
  Reading,
  RegisterInput,
  StoredRow,
  View,
} from "../../../../plugin/src/promise/acf-context.js"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { complement, contains, omitted } from "../../../src/acf/context/intervals.js"
import { ordinals, plan } from "../../../src/acf/context/labels.js"
import { applies, lineage, metadata, present, type PresentOptions } from "../../../src/acf/context/present.js"
import {
  closure,
  decodable,
  goals,
  keepOnly,
  live,
  retirementScope,
  validate,
  type RecordEntry,
} from "../../../src/acf/context/validate.js"
import { select } from "./population.js"
import { fork, type ForkInput } from "./fork.js"
import type { WaitingEntry } from "./suite.js"
import { materialize, handovers, marking, type HandoverInput, type HandoverResult } from "./handover.js"
import { noticeInbox, type NoticeInboxSnapshot } from "./fake-inbox.js"

export interface Snapshot {
  rows: readonly StoredRow[]
  revision: number
  clock: number
  owner?: string
  enrolledSeq?: number
  tenureStart?: number
  handoverID?: SessionMessage.ID
  template: LabelTemplate | null
  /** Only projected waiting synthetics and their writer records; there is no cancellation or delivery history. */
  noticeInbox?: NoticeInboxSnapshot
  state?: OwnerState
  fork?: View["fork"]
  entries: readonly RecordEntry[]
  commits: readonly CommitView[]
  imported: readonly LabelOrdinal[]
  bindings: readonly {
    readonly assistantMessageID: SessionMessage.ID
    readonly revision: number
    readonly attempt: number
  }[]
}
export interface FakeOptions {
  readonly sessionID: Session.ID
  /** Immutable host session metadata, separate from context state and the fork-origin fact. */
  readonly parentID?: Session.ID
  readonly caller?: string
  readonly snapshot?: Snapshot
  /** False simulates a host from before the optional features, starting with cache-anchor. */
  readonly cacheAnchor?: boolean
  /** Test instrumentation only; real budgets remain HOOK_BUDGETS. */
  readonly budgets?: Partial<{ readonly [Key in keyof typeof HOOK_BUDGETS]: number }>
  /** Test invocation clock, separate from the durable session sequence. Defaults to monotonic performance.now. */
  readonly now?: () => number
  readonly invalidate?: () => Promise<void>
}

interface ProjectedAttempt extends Pick<ProjectInput, "sessionID" | "assistantMessageID" | "attempt"> {
  readonly generation: number
  readonly enrolledSeq: Snapshot["enrolledSeq"]
  answer?: Projection
}
/** Fake-driver readback only. Neither field is part of the owner's PreparedInput or its request. */
export interface PreparedAttempt extends PreparedInput {
  readonly projection?: Projection
  readonly cacheAnchor?: Projection["cacheAnchor"]
}

export function createFake(rows: readonly StoredRow[], options: FakeOptions) {
  const state: Snapshot = options.snapshot
    ? { ...options.snapshot }
    : {
        rows: [...rows].sort((a, b) => a.seq - b.seq),
        revision: 0,
        clock: Math.max(0, ...rows.map((row) => row.seq)),
        template: null,
        entries: [],
        commits: [],
        imported: [],
        bindings: [],
      }
  const runtime = {
    bound: undefined as SessionMessage.ID | undefined,
    status: "absent" as ContextStatus["status"],
    reconcile: false,
    floor: undefined as FloorOutcome | undefined,
    floorWindow: false,
    projected: undefined as ProjectedAttempt | undefined,
    conflicts: [] as ContextOwnerConflict[],
    warnings: [] as { readonly hook: keyof typeof HOOK_BUDGETS; readonly budget: number }[],
    gate: false,
  }
  // One fake models one Location and one session; asOwner supplies its distinct plugin bindings.
  const registry = new Map<string, { readonly input: RegisterInput; readonly generation: number }>()
  const generation = { value: 0 }
  const incompatible = new Set<string>()
  const decisions = new Map<string, boolean>()
  // One fake is one session. Like the host's old failure set, counts belong to the runtime registration,
  // never the durable snapshot. Owns retains the existing base status/gate policy outside these five hooks.
  const failures = new Map<Exclude<keyof typeof HOOK_BUDGETS, "owns">, number>()
  const next = () => ++state.clock
  const now = options.now ?? (() => performance.now())
  const parent = options.parentID
  const inbox = noticeInbox(state, options.sessionID)
  const features: readonly string[] = options.cacheAnchor === false ? Object.freeze([]) : CONTEXT_API_FEATURES
  const active = () => (state.owner ? registry.get(state.owner)?.input : undefined)
  const checkSession = (session: Session.ID) => {
    if (session !== options.sessionID) throw new Error("unknown fake session")
  }
  const readable = () => state.entries.every((entry) => decodable(entry.record) && decodable(entry.effective))
  const compatible = () => {
    if (readable()) return
    runtime.status = "incompatible"
    throw new Error("Stored context record is incompatible; presentation was refused")
  }
  const call = async <T>(
    name: keyof typeof HOOK_BUDGETS,
    fn: () => T | Promise<T>,
    valid: () => boolean = () => true,
    late = false,
  ): Promise<T | undefined> => {
    const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined }
    const budget = options.budgets?.[name] ?? HOOK_BUDGETS[name]
    const started = name === "owns" ? now() : 0
    const failure = () => {
      if (name === "owns") runtime.status = "failing"
      if (name !== "owns") failures.set(name, Math.min(2, (failures.get(name) ?? 0) + 1))
      if (name === "lifecycle") runtime.reconcile = true
      return undefined
    }
    const pending = Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ kind: "returned" as const, value }),
        () => ({ kind: "failed" as const }),
      )
    const result = await Promise.race([
      pending,
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer.id = setTimeout(() => resolve({ kind: "timeout" }), budget)
      }),
    ])
    if (timer.id !== undefined) clearTimeout(timer.id)
    if (!valid()) return undefined
    const expired = name === "owns" && result.kind === "returned" && now() - started > budget
    if (result.kind === "timeout" || expired) {
      runtime.warnings.push({ hook: name, budget })
    }
    if (result.kind === "timeout" || (expired && !late)) {
      if (name !== "owns" && name !== "preRender" && name !== "prepared" && name !== "floor") return failure()
      return undefined
    }
    if (result.kind === "failed") return failure()
    if (name !== "owns") failures.delete(name)
    runtime.status = "active"
    return result.value
  }
  const current = (settings: PresentOptions = {}, boundary?: Boundary) => {
    compatible()
    if (state.handoverID !== undefined) {
      const selected = select(state.rows, boundary ?? "local")
      const range = settings.population ?? { lo: selected.boundary, hi: Number.MAX_SAFE_INTEGER }
      const floor = state.rows.find((row) => row.message.id === state.handoverID)?.seq ?? 0
      return state.rows.filter(
        (row) =>
          !userOnly(row.message) &&
          row.seq >= Math.max(floor, range.lo) &&
          row.seq <= range.hi &&
          !selected.skipped.includes(row.seq),
      )
    }
    if (settings.population) return present(state.rows, state.entries, { ...settings, template: state.template })
    if (boundary === undefined) return present(state.rows, state.entries, { ...settings, template: state.template })
    const population = select(state.rows, boundary)
    const skipped = new Set(population.skipped)
    return present(
      state.rows.filter((row) => !skipped.has(row.seq)),
      state.entries,
      {
        ...settings,
        population: { lo: population.boundary, hi: Number.MAX_SAFE_INTEGER },
        template: state.template,
      },
    )
  }
  const domainFor = (caller: string, floor?: { readonly bound: SessionMessage.ID }): ContextDomain => ({
    api: Object.freeze({ major: CONTEXT_API_VERSION, features }),
    async register(input) {
      if (input.owner !== caller) throw { _tag: "ContextOwnerMismatch", caller, owner: input.owner }
      const missing = (input.requires ?? []).filter((feature) => !features.includes(feature))
      if (input.api !== CONTEXT_API_VERSION || missing.length) {
        incompatible.add(input.owner)
        throw {
          _tag: "ContextApiIncompatible",
          core: CONTEXT_API_VERSION,
          plugin: input.api,
          ...(input.api === CONTEXT_API_VERSION ? { missing } : {}),
        }
      }
      const current = registry.keys().next().value
      if (current !== undefined && current !== input.owner) {
        const error: ContextOwnerConflict = { _tag: "ContextOwnerConflict", owner: input.owner, current }
        // The fake's diagnostic log has no filesystem or process-wide console side effect.
        runtime.conflicts.push(error)
        throw error
      }
      const registration = { input, generation: ++generation.value }
      registry.set(input.owner, registration)
      incompatible.delete(input.owner)
      decisions.clear()
      failures.clear()
      runtime.gate = false
      if (state.owner === undefined || input.owner === state.owner) runtime.status = "active"
      return {
        async dispose() {
          const removed = registry.get(input.owner) === registration
          if (removed) registry.delete(input.owner)
          if (removed) decisions.clear()
          if (removed) failures.clear()
          if (removed) runtime.gate = false
          if (removed && input.owner === state.owner) runtime.status = "absent"
        },
      }
    },
    async view(session, settings) {
      checkSession(session)
      compatible()
      if (settings.presented && settings.boundary === undefined) throw new Error("A presented read requires a Boundary")
      const resolved = ordinals(state.rows, state.imported)
      const protecteds = keepOnly(state.rows)
      const masked = new Set(state.entries.filter((entry) => !entry.retired).flatMap((entry) => entry.supersedes))
      const rows = settings.presented ? current({}, settings.boundary) : state.rows
      return {
        revision: state.revision,
        ...(state.owner ? { owner: state.owner, enrolledSeq: state.enrolledSeq } : {}),
        ...(state.tenureStart === undefined ? {} : { tenureStart: state.tenureStart }),
        ...(state.fork ? { fork: state.fork } : {}),
        ...(settings.boundary === undefined ? {} : { population: select(state.rows, settings.boundary) }),
        rows: rows.map((row) => {
          const id = row.message.id
          const ordinal = id.startsWith("ctx_") ? undefined : resolved.get(id as SessionMessage.ID)
          return {
            seq: row.seq,
            id,
            type: row.message.type,
            keepOnly: protecteds.has(id as SessionMessage.ID),
            ...(userOnly(row.message) ? { userOnly: true as const } : {}),
            ...(ordinal === undefined ? {} : { ordinal }),
          }
        }),
        records: state.entries.map((entry) => ({
          id: entry.record.id,
          kind: entry.record.kind,
          targets: targets(entry.effective, state.rows),
          ...(entry.record.kind === "replace" && entry.record.recoverable
            ? {}
            : {
                authorMessageID: entry.authorMessageID,
                authorSeq: entry.authorSeq,
              }),
          createdSeq: entry.createdSeq,
          supersedes: entry.supersedes,
          masked: masked.has(entry.record.id),
          ...(entry.anchorSeq === undefined ? {} : { anchorSeq: entry.anchorSeq }),
          ...(entry.unit === undefined ? {} : { unit: entry.unit }),
          ...(entry.retired ? { retired: entry.retired } : {}),
          ...(entry.record.meta === undefined ? {} : { meta: entry.record.meta }),
          ...(settings.bodies ? { record: entry.record } : {}),
        })),
        commits: state.commits.filter((entry) => settings.since === undefined || entry.revision > settings.since),
        template: state.template,
        ...(state.state ? { state: state.state } : {}),
      } satisfies View
    },
    async bodies(session, ids, settings) {
      checkSession(session)
      if (settings.presented && settings.boundary === undefined) throw new Error("A presented read requires a Boundary")
      const rows = settings.presented ? current({}, settings.boundary) : state.rows
      return rows
        .filter((row) => ids === undefined || ids.some((id) => id === row.message.id))
        .map((row) => row.message)
    },
    async commit(session, input): Promise<CommitResult> {
      checkSession(session)
      if (input.base !== state.revision) return { ok: false, rejected: [{ code: "stale-base" }] }
      const importing = input.author?.kind === "import" && state.owner === undefined
      if (state.owner !== caller && !importing) return { ok: false, rejected: [{ code: "not-owner" }] }
      if (importing && !registry.has(caller)) return { ok: false, rejected: [{ code: "not-owner" }] }
      if (state.handoverID !== undefined) return { ok: false, rejected: [{ code: "handed-over" }] }
      const binding = floor?.bound ?? runtime.bound
      const bound = binding
        ? state.rows.find(
            (row) =>
              row.message.id === binding &&
              !userOnly(row.message) &&
              (row.message.type !== "assistant" || row.message.time.completed !== undefined),
          )
        : state.rows.findLast(
            (row) =>
              !userOnly(row.message) && (row.message.type !== "assistant" || row.message.time.completed !== undefined),
          )
      const result = validate(input, {
        rows: state.rows,
        entries: state.entries,
        owner: caller,
        tenureStart: state.tenureStart,
        newest: state.rows.at(-1)?.seq ?? -1,
        bound,
        goals: goals(state.rows),
        commits: state.commits.length,
      })
      const changing = Boolean(
        input.records?.length || input.retire?.length || input.supersede?.length || input.labels !== undefined,
      )
      const rejected = [
        ...(runtime.floorWindow && !floor && changing ? [{ code: "floor-window" as const }] : []),
        ...result.rejected,
      ]
      if (rejected.length) return { ok: false, rejected }
      const imported = input.author.kind === "import" ? (input as ImportCommitInput) : undefined
      if (imported?.dryRun)
        return { ok: true, revision: state.revision, normalized: result.normalized, closure: result.closure }
      const revision = next()
      const authorID =
        input.author.kind === "tool-call"
          ? input.author.messageID
          : input.author.kind === "import"
            ? input.author.anchor
            : bound!.message.id
      const author = state.rows.find((row) => row.message.id === authorID)!
      state.owner = caller
      state.revision = revision
      if (importing) {
        state.enrolledSeq = revision
        decisions.clear()
      }
      const retired = new Set(result.retire)
      const authors = new Map(state.commits.map((commit) => [commit.revision, commit.authorSeq]))
      state.entries = [...state.entries, ...result.records.map((entry) => ({ ...entry, createdSeq: revision }))].map(
        (entry) => {
          if (!retired.has(entry.record.id)) return entry
          if (entry.retired && ["released", "content-changed"].includes(entry.retired.reason)) return entry
          // Owner/closure stamps name surviving commits; compare author order, not event/revision order.
          if (entry.retired && authors.get(entry.retired.rev)! <= author.seq) return entry
          return {
            ...entry,
            retired: {
              rev: revision,
              reason: input.retire?.includes(entry.record.id) ? ("owner" as const) : ("closure" as const),
            },
          }
        },
      )
      if (input.state !== undefined) state.state = input.state
      if (input.labels !== undefined) state.template = input.labels
      if (importing && input.labels === undefined) state.template = registry.get(caller)?.input.labels ?? null
      if (imported?.labelMap !== undefined) state.imported = imported.labelMap
      state.commits = [
        ...state.commits,
        {
          revision,
          authorKind: input.author.kind,
          authorMessageID: authorID,
          authorSeq: author.seq,
          ...(input.delta === undefined ? {} : { delta: input.delta }),
          deltaStale: result.normalized.length > 0,
          normalized: result.normalized,
        },
      ]
      if (changing) await options.invalidate?.()
      return { ok: true, revision, normalized: result.normalized, closure: result.closure }
    },
    async readings(session, settings) {
      checkSession(session)
      const bindings = new Map(state.bindings.map((binding) => [binding.assistantMessageID, binding]))
      return state.rows.flatMap((row): Reading[] => {
        const message = row.message
        if (message.type !== "assistant" || message.tokens === undefined) return []
        const binding = bindings.get(message.id)
        const reading: Reading = {
          assistantMessageID: message.id,
          seq: row.seq,
          tokens: message.tokens,
          ...(binding ? { revision: binding.revision, attempt: binding.attempt } : {}),
        }
        return settings.since === undefined || reading.seq > settings.since ? [reading] : []
      })
    },
  })
  const domain = domainFor(options.caller ?? "icm")
  const drive = {
    pendingSynthetics: inbox.pending,
    deliverStepBoundary: inbox.stepBoundary,
    deliverBetweenAttempts: inbox.betweenAttempts,
    stageRevert: inbox.stageRevert,
    clearRevert: inbox.clearRevert,
    async enroll(facts: PreRenderFacts, input: Pick<HandoverInput, "resuming"> = {}): Promise<boolean> {
      for (const registration of registry.values()) {
        const owner = registration.input
        const previous = state.owner
        const handover = state.handoverID
        const base = state.revision
        const enrollment = state.enrolledSeq
        const takeover = previous !== undefined && previous !== owner.owner
        const authorized = () => {
          if (previous === undefined || handover === undefined) return false
          const row = state.rows.find((row) => row.message.id === handover)?.message
          if (row?.type !== "compaction" || row.status !== "completed" || row.native?.messages !== undefined)
            return false
          const mark = marking(row)
          return mark?.copyOf === undefined && mark?.handover?.owner === previous
        }
        if (takeover) {
          checkSession(facts.sessionID)
          if (!features.includes("owner-takeover") || input.resuming || !authorized()) continue
        }
        const valid = () =>
          registry.get(owner.owner) === registration &&
          state.enrolledSeq === enrollment &&
          (!takeover ||
            (state.owner === previous && state.handoverID === handover && state.revision === base && authorized()))
        const late = !takeover && (previous === undefined || handover !== undefined)
        const key = JSON.stringify([registration.generation, facts.sessionID, facts.agent, facts.model])
        const owns =
          decisions.has(key) && (!takeover || decisions.get(key) === false)
            ? decisions.get(key)
            : await call(
                "owns",
                async () => {
                  const value = await owner.owns(facts.sessionID, facts.agent, facts.model, { parentID: parent })
                  if (typeof value !== "boolean") throw new Error("owns must return a boolean")
                  return value
                },
                valid,
                late,
              )
        if (!valid()) return takeover ? false : drive.enroll(facts, input)
        runtime.gate = state.owner === undefined && owns === undefined
        if (owns === undefined) return false
        decisions.set(key, owns)
        if (owns === false) {
          if (state.owner !== undefined && state.handoverID === undefined) await drive.handover({}, facts)
          return false
        }
        if (takeover) {
          // Synchronous test-state transition, not a model of the real transactional event or activation.
          const revision = next()
          state.entries = state.entries.map((entry) =>
            entry.retired?.reason === "released" || entry.retired?.reason === "content-changed"
              ? entry
              : { ...entry, retired: { reason: "released", rev: revision } },
          )
          state.owner = owner.owner
          state.revision = revision
          state.enrolledSeq = revision
          state.tenureStart = revision
          state.handoverID = undefined
          state.template = owner.labels ?? null
          state.state = undefined
          failures.clear()
          runtime.reconcile = false
          runtime.projected = undefined
          runtime.status = "active"
          return true
        }
        if (state.handoverID !== undefined) return drive.returned()
        if (state.owner !== undefined) return false
        state.owner = owner.owner
        state.template = owner.labels ?? null
        state.revision = next()
        state.enrolledSeq = state.revision
        runtime.status = "active"
        return true
      }
      return false
    },
    /** Host driver: removal/decline has already been established by the caller or enroll's current false answer. */
    async handover(input: HandoverInput = {}, facts?: PreRenderFacts): Promise<HandoverResult | undefined> {
      if (input.resuming || state.owner === undefined || state.handoverID !== undefined) return undefined
      const source = current({}, "local")
      const revision = next()
      const model = facts?.model ?? ({ id: "model", providerID: "test" } as PreRenderFacts["model"])
      const copied = materialize(source, {
        owner: state.owner,
        seq: revision,
        eventID: input.eventID ?? `evt_handover_${revision}`,
        model,
      })
      state.rows = [...state.rows, copied.boundary, ...copied.copies]
      state.handoverID = copied.boundary.message.id
      state.revision = revision
      state.clock = copied.copies.at(-1)?.seq ?? revision
      await options.invalidate?.()
      return {
        boundary: { id: copied.boundary.message.id, seq: revision },
        copies: copied.copies.map((row) => row.message.id),
      }
    },
    /** Host driver after the returning owner accepted; K-8 and the stored template are deliberately retained. */
    async returned() {
      if (state.handoverID === undefined) return false
      state.handoverID = undefined
      state.revision = next()
      state.enrolledSeq = state.revision
      runtime.status = "active"
      await options.invalidate?.()
      return true
    },
    async preRender(facts: PreRenderFacts, bound?: SessionMessage.ID) {
      await drive.enroll(facts)
      const owner = active()
      if (!owner || state.handoverID !== undefined || !readable()) return
      runtime.bound = bound
      if (runtime.reconcile) {
        runtime.reconcile = false
        await drive.lifecycle({ type: "reconcile", sessionID: facts.sessionID })
      }
      await call("preRender", () => owner.hooks.preRender({ ...facts, revision: state.revision }))
      runtime.bound = undefined
    },
    async project(input: ProjectInput) {
      const projected: ProjectedAttempt = {
        sessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        attempt: input.attempt,
        generation: generation.value,
        enrolledSeq: state.enrolledSeq,
      }
      // Each render, even one that gives no answer, supersedes the previous one. The driver prepares only the final render.
      runtime.projected = projected
      const owner = active()
      const result =
        owner && state.handoverID === undefined && readable()
          ? await call("project", () => owner.hooks.project({ ...input, revision: state.revision }))
          : undefined
      // The floor is no longer needed: reset only its count, without recording a floor success.
      if (result?.overTrigger === false) failures.delete("floor")
      projected.answer = result
      return result
    },
    async floor(input: FloorInput) {
      const owner = active()
      const rejected: NonNullable<FloorOutcome["rejected"]>[number][] = []
      const finish = (accepted: FloorOutcome["accepted"], results: CommitResult[]) => {
        if (input.mode === "prepare" && accepted === "none") runtime.floorWindow = false
        const floor: FloorOutcome = { mode: input.mode, accepted, ...(rejected.length ? { rejected } : {}) }
        runtime.floor = floor
        return { accepted: accepted === "none" ? 0 : 1, results, floor }
      }
      if (!owner || state.handoverID !== undefined || !readable()) return finish("none", [])
      if (input.mode === "prepare") runtime.floorWindow = true
      const result = await call<FloorResult>("floor", () => owner.hooks.floor(input))
      const results: CommitResult[] = []
      if (!result) return finish("none", results)
      const bound = state.rows.find((row) => row.seq === input.tailSeq)?.message.id
      if (!bound) return finish("none", results)
      for (const [name, batch] of [
        ["commit", result.commit],
        ["fallback", result.fallback],
      ] as const) {
        if (!batch) continue
        // Only these returned floor batches receive the private exemption, never concurrent public commits.
        const accepted = await domainFor(owner.owner, { bound })
          .commit(input.sessionID, { ...batch, author: { kind: "preparation" } })
          .catch((error) => {
            if (input.mode === "prepare") runtime.floorWindow = false
            throw error
          })
        results.push(accepted)
        if (accepted.ok) {
          return finish(name, results)
        }
        rejected.push({ batch: name, rejections: accepted.rejected })
      }
      return finish("none", results)
    },
    async prepared(input: Omit<PreparedInput, "population" | "intervals">): Promise<PreparedAttempt | undefined> {
      const projected = runtime.projected
      runtime.projected = undefined
      return (async () => {
        if (state.owner === undefined || state.handoverID !== undefined || !readable()) return
        state.bindings = [
          ...state.bindings.filter((row) => row.assistantMessageID !== input.assistantMessageID),
          { assistantMessageID: input.assistantMessageID, revision: input.revision, attempt: input.attempt },
        ]
        const owner = active()
        const projection =
          owner &&
          projected?.sessionID === input.sessionID &&
          projected.assistantMessageID === input.assistantMessageID &&
          projected.attempt === input.attempt &&
          projected.generation === generation.value &&
          projected.enrolledSeq === state.enrolledSeq
            ? projected.answer
            : undefined
        const cacheAnchor = projection?.cacheAnchor
        const population = select(state.rows, input.boundary)
        const range = { lo: population.boundary, hi: Number.MAX_SAFE_INTEGER }
        const resolved = lineage(state.entries.map(metadata), range)
        const seqs = new Map(state.rows.map((row) => [row.message.id, row.seq]))
        const omissions = omitted(
          live(state.entries)
            .filter((entry) => applies(entry, range, resolved))
            .flatMap((entry) =>
              entry.effective.kind === "omit"
                ? [
                    {
                      intervals: entry.effective.intervals,
                      keep: (entry.effective.keep ?? []).flatMap((id) => (seqs.has(id) ? [seqs.get(id)!] : [])),
                    },
                  ]
                : [],
            ),
        )
        const prepared: PreparedInput = {
          ...input,
          population,
          intervals: complement(omissions, population.boundary, state.rows.at(-1)?.seq ?? -1),
          ...((input.floor ?? runtime.floor) ? { floor: input.floor ?? runtime.floor } : {}),
        }
        runtime.floor = undefined
        if (owner) await call("prepared", () => owner.hooks.prepared(prepared))
        if (projection === undefined) return prepared
        return {
          ...prepared,
          projection,
          ...(cacheAnchor === undefined ? {} : { cacheAnchor }),
        }
      })().finally(() => {
        runtime.floorWindow = false
      })
    },
    async lifecycle(event: LifecycleEvent) {
      const owner = active()
      if (owner && state.handoverID === undefined && readable())
        await call("lifecycle", () => owner.hooks.lifecycle(event))
    },
    async revert(boundary: number, waiting: readonly WaitingEntry[] = []) {
      const unit = handovers(state.rows).find((unit) => unit.from <= boundary && boundary <= unit.to)
      boundary = unit?.from ?? boundary
      const deleted = new Set(state.rows.filter((row) => row.seq >= boundary).map((row) => row.message.id))
      const removed = new Set(
        state.commits.filter((commit) => deleted.has(commit.authorMessageID)).map((commit) => commit.revision),
      )
      const assistants = state.rows
        .filter((row) => deleted.has(row.message.id) && row.message.type === "assistant")
        .map((row) => row.message.id)
      // Legacy explicit waiting fixtures are additional inputs, not a replay of the modeled inbox.
      const dropped = [...waiting, ...inbox.revert(boundary)]
        .filter((entry) => entry.type === "synthetic" && entry.enqueuedSeq >= boundary)
        .toSorted((a, b) => a.enqueuedSeq - b.enqueuedSeq)
        .map((entry) => entry.id)
      state.entries = state.entries
        .filter((entry) =>
          entry.record.kind === "replace" && entry.record.recoverable
            ? !deleted.has(entry.record.target.messageID)
            : !deleted.has(entry.authorMessageID),
        )
        .map((entry) =>
          entry.retired && ["owner", "closure"].includes(entry.retired.reason) && removed.has(entry.retired.rev)
            ? { ...entry, retired: undefined }
            : entry,
        )
      state.rows = state.rows.filter((row) => !deleted.has(row.message.id))
      if (state.handoverID !== undefined && deleted.has(state.handoverID)) state.handoverID = undefined
      state.commits = state.commits.filter((commit) => !removed.has(commit.revision))
      state.imported = state.imported.filter((label) => !deleted.has(label.messageID))
      state.bindings = state.bindings.filter((reading) =>
        state.rows.some((row) => row.message.id === reading.assistantMessageID),
      )
      state.revision = next()
      await drive.lifecycle({
        type: "revert",
        sessionID: options.sessionID,
        boundary,
        deletedAssistantIDs: assistants,
        droppedSyntheticIDs: [...new Set(dropped)],
      })
    },
    fork(input: ForkInput) {
      return fork(state, options.sessionID, input)
    },
    /** Models a target-content mismatch detected by Core, not an owner retirement. */
    async retire(ids: readonly string[]) {
      const scope = retirementScope(state.entries, ids, state.tenureStart)
      const reached = new Set([...scope.ids, ...closure(scope.entries, scope.ids, { units: true })])
      const retired = new Set(
        scope.entries
          .filter(
            (entry) =>
              reached.has(entry.record.id) && !["released", "content-changed"].includes(entry.retired?.reason ?? ""),
          )
          .map((entry) => entry.record.id),
      )
      state.revision = next()
      state.entries = state.entries.map((entry) =>
        retired.has(entry.record.id)
          ? { ...entry, retired: { reason: "content-changed", rev: state.revision } }
          : entry,
      )
      await options.invalidate?.()
      await drive.lifecycle({
        type: "retired",
        sessionID: options.sessionID,
        ids: [...retired],
        reason: "content-changed",
      })
    },
    append(row: StoredRow) {
      if (row.seq <= state.clock) throw new Error("An appended row must advance the session durable sequence")
      state.rows = [...state.rows, row].sort((a, b) => a.seq - b.seq)
      state.clock = Math.max(state.clock, row.seq)
    },
    /** Relevant stored-state projection of reused session.step.started (message-updater.ts:217-236).
     * No body changes: this exercises the fork's non-monotone assistant settledness, not event replay. */
    reopen(id: SessionMessage.ID) {
      if (!state.rows.some((row) => row.message.id === id && row.message.type === "assistant"))
        throw new Error("Reopening requires an existing assistant row")
      state.rows = state.rows.map((row) =>
        row.message.id === id && row.message.type === "assistant"
          ? { ...row, message: { ...row.message, time: { ...row.message.time, completed: undefined } } }
          : row,
      )
    },
    /** Stored-state projection of a terminal assistant update, not full event/usage replay. */
    complete(id: SessionMessage.ID) {
      const row = state.rows.find((row) => row.message.id === id)
      if (
        row?.message.type !== "assistant" ||
        row.message.content.some((part) => part.type === "tool" && !["completed", "error"].includes(part.state.status))
      )
        throw new Error("Completing requires an assistant with no unfinished tools")
      state.rows = state.rows.map((row) =>
        row.message.id === id && row.message.type === "assistant"
          ? {
              ...row,
              message: {
                ...row.message,
                time: { ...row.message.time, completed: state.rows.at(-1)!.message.time.created },
              },
            }
          : row,
      )
    },
    reading(reading: Omit<Reading, "revision" | "attempt" | "seq">) {
      const row = state.rows.find(
        (row) => row.message.id === reading.assistantMessageID && row.message.type === "assistant",
      )
      if (!row) throw new Error("A reading requires its actual assistant row")
      state.rows = state.rows.map((row) =>
        row.message.id === reading.assistantMessageID && row.message.type === "assistant"
          ? { ...row, message: { ...row.message, tokens: reading.tokens } }
          : row,
      )
    },
    /** Test-only presentation; named boundaries use the upstream-history mirror in population.ts. */
    present(settings: PresentOptions = {}, boundary?: Boundary) {
      const rows = current(settings, boundary)
      return {
        rows,
        labels: plan(
          rows,
          ordinals(state.rows, state.imported),
          state.handoverID === undefined ? state.template : null,
        ),
      }
    },
    bound(messageID: SessionMessage.ID | undefined) {
      runtime.bound = messageID
    },
    status(): ContextStatus {
      const status = !readable()
        ? "incompatible"
        : state.owner && !registry.has(state.owner)
          ? incompatible.has(state.owner)
            ? "incompatible"
            : "absent"
          : [...failures.values()].some((count) => count >= 2)
            ? "failing"
            : runtime.status
      return {
        enrolled: state.owner !== undefined,
        ...(state.owner === undefined ? {} : { owner: state.owner }),
        status,
        mode:
          state.owner === undefined
            ? runtime.gate
              ? "managed"
              : "native"
            : state.handoverID === undefined
              ? "managed"
              : "native",
      }
    },
    diagnostics(): readonly ContextOwnerConflict[] {
      return [...runtime.conflicts]
    },
    warnings(): readonly { readonly hook: keyof typeof HOOK_BUDGETS; readonly budget: number }[] {
      return [...runtime.warnings]
    },
    snapshot(): Snapshot {
      const saved = inbox.snapshot()
      return {
        ...state,
        ...(saved === undefined ? {} : { noticeInbox: saved }),
        rows: [...state.rows],
        entries: [...state.entries],
        commits: [...state.commits],
        imported: [...state.imported],
        bindings: [...state.bindings],
      }
    },
  }
  return { domain, asOwner: (owner: string) => domainFor(owner), asPlugin: inbox.byPlugin, drive }
}

function targets(record: RecordEntry["record"], rows: readonly StoredRow[]) {
  if (record.kind === "omit")
    return rows
      .filter((row) => contains(record.intervals, row.seq) && !record.keep?.includes(row.message.id))
      .map((row) => row.message.id)
  if (record.kind === "carrier") return [record.anchor]
  if (record.kind === "replace" || record.kind === "dropItem") return [record.target.messageID]
  return []
}
