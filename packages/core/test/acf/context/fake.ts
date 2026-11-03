import { CONTEXT_API_VERSION, HOOK_BUDGETS } from "../../../../plugin/src/promise/acf-context.js"
import type {
  CommitResult,
  CommitView,
  Boundary,
  ContextDomain,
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
import { closure, goals, keepOnly, live, validate, type RecordEntry } from "../../../src/acf/context/validate.js"
import { select } from "./population.js"
import { fork, type ForkInput } from "./fork.js"
import type { WaitingEntry } from "./suite.js"

export interface Snapshot {
  rows: readonly StoredRow[]
  revision: number
  clock: number
  owner?: string
  enrolledSeq?: number
  released: boolean
  template: LabelTemplate | null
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
  readonly caller?: string
  readonly snapshot?: Snapshot
  /** Test instrumentation only; real budgets remain HOOK_BUDGETS. */
  readonly budgets?: Partial<{ readonly [Key in keyof typeof HOOK_BUDGETS]: number }>
  readonly invalidate?: () => Promise<void>
}

export function createFake(rows: readonly StoredRow[], options: FakeOptions) {
  const state: Snapshot = options.snapshot
    ? { ...options.snapshot }
    : {
        rows: [...rows].sort((a, b) => a.seq - b.seq),
        revision: 0,
        clock: Math.max(0, ...rows.map((row) => row.seq)),
        released: false,
        template: null,
        entries: [],
        commits: [],
        imported: [],
        bindings: [],
      }
  const runtime = {
    bound: undefined as SessionMessage.ID | undefined,
    status: "absent",
    reconcile: false,
    floor: undefined as FloorOutcome | undefined,
  }
  const registry = new Map<string, RegisterInput>()
  const negatives = new Set<string>()
  const next = () => ++state.clock
  const active = () => (state.owner ? registry.get(state.owner) : undefined)
  const checkSession = (session: Session.ID) => {
    if (session !== options.sessionID) throw new Error("unknown fake session")
  }
  const call = async <T>(name: keyof typeof HOOK_BUDGETS, fn: () => Promise<T>): Promise<T | undefined> => {
    const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined }
    const failure = () => {
      runtime.status = "failing"
      if (name === "lifecycle") runtime.reconcile = true
      return undefined
    }
    const pending = Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      )
    const result = await Promise.race([
      pending,
      new Promise<{ ok: false }>((resolve) => {
        timer.id = setTimeout(() => resolve({ ok: false }), options.budgets?.[name] ?? HOOK_BUDGETS[name])
      }),
    ])
    if (timer.id !== undefined) clearTimeout(timer.id)
    if (!result.ok) return failure()
    runtime.status = "active"
    return result.value
  }
  const current = (settings: PresentOptions = {}, boundary?: Boundary) => {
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
  const domainFor = (caller: string): ContextDomain => ({
    async register(input) {
      if (input.api !== CONTEXT_API_VERSION) {
        runtime.status = "incompatible"
        throw { _tag: "ContextApiIncompatible", core: CONTEXT_API_VERSION, plugin: input.api }
      }
      registry.set(input.owner, input)
      negatives.clear()
      if (input.owner === state.owner) runtime.status = "active"
      return {
        async dispose() {
          const removed = registry.get(input.owner) === input
          if (removed) registry.delete(input.owner)
          negatives.clear()
          if (removed && input.owner === state.owner) runtime.status = "absent"
        },
      }
    },
    async view(session, settings) {
      checkSession(session)
      if (settings.presented && settings.boundary === undefined) throw new Error("A presented read requires a Boundary")
      const resolved = ordinals(state.rows, state.imported)
      const protecteds = keepOnly(state.rows)
      const masked = new Set(state.entries.filter((entry) => !entry.retired).flatMap((entry) => entry.supersedes))
      const rows = settings.presented ? current({}, settings.boundary) : state.rows
      return {
        revision: state.revision,
        ...(state.owner ? { owner: state.owner, enrolledSeq: state.enrolledSeq } : {}),
        released: state.released,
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
      if (state.released) return { ok: false, rejected: [{ code: "released" }] }
      const importing = input.author?.kind === "import" && state.owner === undefined
      if (state.owner !== caller && !importing) return { ok: false, rejected: [{ code: "not-owner" }] }
      if (importing && !registry.has(caller)) return { ok: false, rejected: [{ code: "not-owner" }] }
      const bound = runtime.bound
        ? state.rows.find((row) => row.message.id === runtime.bound)
        : state.rows.findLast((row) => row.message.type !== "assistant" || row.message.time.completed !== undefined)
      const result = validate(input, {
        rows: state.rows,
        entries: state.entries,
        owner: caller,
        newest: state.rows.at(-1)?.seq ?? -1,
        bound,
        goals: goals(state.rows),
        commits: state.commits.length,
      })
      if (result.rejected.length) return { ok: false, rejected: result.rejected }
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
      if (importing) state.enrolledSeq = revision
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
      if (importing && input.labels === undefined) state.template = registry.get(caller)?.labels ?? null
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
      if (input.records.length || input.retire?.length || input.supersede?.length || input.labels !== undefined)
        await options.invalidate?.()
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
    async release(session) {
      checkSession(session)
      if (state.owner === undefined && !state.released) return
      state.revision = next()
      state.released = true
      state.state = undefined
      state.template = null
      state.entries = state.entries.map((entry) => ({ ...entry, retired: { reason: "released", rev: state.revision } }))
      await drive.lifecycle({ type: "release", sessionID: session })
    },
    async reenroll(session) {
      checkSession(session)
      if (!state.released) return { ok: false, reason: "not-released" }
      state.revision = next()
      state.released = false
      state.owner = undefined
      state.enrolledSeq = undefined
      state.state = undefined
      state.template = null
      negatives.clear()
      runtime.status = "absent"
      return { ok: true }
    },
  })
  const domain = domainFor(options.caller ?? "icm")
  const drive = {
    async enroll(facts: PreRenderFacts) {
      if (state.released || state.owner !== undefined) return false
      for (const owner of registry.values()) {
        const key = JSON.stringify([owner.owner, facts.sessionID, facts.agent, facts.model])
        if (negatives.has(key)) continue
        const owns = await owner.owns(facts.sessionID, facts.agent, facts.model).catch(() => false)
        if (!owns) {
          negatives.add(key)
          continue
        }
        state.owner = owner.owner
        state.template = owner.labels ?? null
        state.revision = next()
        state.enrolledSeq = state.revision
        runtime.status = "active"
        return true
      }
      return false
    },
    async preRender(facts: PreRenderFacts, bound?: SessionMessage.ID) {
      await drive.enroll(facts)
      const owner = active()
      if (!owner || state.released) return
      runtime.bound = bound
      if (runtime.reconcile) {
        runtime.reconcile = false
        await drive.lifecycle({ type: "reconcile", sessionID: facts.sessionID })
      }
      await call("preRender", () => owner.hooks.preRender({ ...facts, revision: state.revision }))
      runtime.bound = undefined
    },
    async project(input: ProjectInput) {
      const owner = active()
      return owner && !state.released
        ? call("project", () => owner.hooks.project({ ...input, revision: state.revision }))
        : undefined
    },
    async floor(input: FloorInput) {
      const owner = active()
      const rejected: NonNullable<FloorOutcome["rejected"]>[number][] = []
      const finish = (accepted: FloorOutcome["accepted"], results: CommitResult[]) => {
        const floor: FloorOutcome = { mode: input.mode, accepted, ...(rejected.length ? { rejected } : {}) }
        runtime.floor = floor
        return { accepted: accepted === "none" ? 0 : 1, results, floor }
      }
      if (!owner || state.released) return finish("none", [])
      const result = await call<FloorResult>("floor", () => owner.hooks.floor(input))
      const results: CommitResult[] = []
      if (!result) return finish("none", results)
      const bound = state.rows.find((row) => row.seq === input.tailSeq)?.message.id
      if (!bound) return finish("none", results)
      runtime.bound = bound
      for (const [name, batch] of [
        ["commit", result.commit],
        ["fallback", result.fallback],
      ] as const) {
        if (!batch) continue
        const accepted = await domainFor(owner.owner).commit(input.sessionID, {
          ...batch,
          author: { kind: "preparation" },
        })
        results.push(accepted)
        if (accepted.ok) {
          runtime.bound = undefined
          return finish(name, results)
        }
        rejected.push({ batch: name, rejections: accepted.rejected })
      }
      runtime.bound = undefined
      return finish("none", results)
    },
    async prepared(input: Omit<PreparedInput, "population" | "intervals">) {
      if (state.owner === undefined || state.released) return
      state.bindings = [
        ...state.bindings.filter((row) => row.assistantMessageID !== input.assistantMessageID),
        { assistantMessageID: input.assistantMessageID, revision: input.revision, attempt: input.attempt },
      ]
      const owner = active()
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
      return prepared
    },
    async lifecycle(event: LifecycleEvent) {
      const owner = active()
      if ((owner && !state.released) || (owner && event.type === "release"))
        await call("lifecycle", () => owner!.hooks.lifecycle(event))
    },
    async revert(boundary: number, waiting: readonly WaitingEntry[] = []) {
      const deleted = new Set(state.rows.filter((row) => row.seq >= boundary).map((row) => row.message.id))
      const removed = new Set(
        state.commits.filter((commit) => deleted.has(commit.authorMessageID)).map((commit) => commit.revision),
      )
      const assistants = state.rows
        .filter((row) => deleted.has(row.message.id) && row.message.type === "assistant")
        .map((row) => row.message.id)
      const dropped = waiting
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
        droppedSyntheticIDs: dropped,
      })
    },
    fork(input: ForkInput) {
      return fork(state, options.sessionID, input)
    },
    /** Models a target-content mismatch detected by Core, not an owner retirement. */
    async retire(ids: readonly string[]) {
      const reached = new Set([...ids, ...closure(state.entries, ids, { units: true })])
      const retired = new Set(
        state.entries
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
      return { rows, labels: plan(rows, ordinals(state.rows, state.imported), state.template) }
    },
    bound(messageID: SessionMessage.ID | undefined) {
      runtime.bound = messageID
    },
    status() {
      return state.released ? "released" : state.owner && !registry.has(state.owner) ? "absent" : runtime.status
    },
    snapshot(): Snapshot {
      return {
        ...state,
        rows: [...state.rows],
        entries: [...state.entries],
        commits: [...state.commits],
        imported: [...state.imported],
        bindings: [...state.bindings],
      }
    },
  }
  return { domain, asOwner: domainFor, drive }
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
