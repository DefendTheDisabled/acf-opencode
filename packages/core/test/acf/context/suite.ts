import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type {
  CommitInput,
  ImportCommitInput,
  Boundary,
  ContextDomain,
  ContextNoticePolicy,
  ContextStatus,
  FloorInput,
  FloorResult,
  FloorOutcome,
  LifecycleEvent,
  Reading,
  PreparedInput,
  PresentedMessage,
  PreRenderFacts,
  StoredRow,
} from "../../../../plugin/src/promise/acf-context.js"
import type { PresentOptions } from "../../../src/acf/context/present.js"
import type { LabelPlan } from "../../../src/acf/context/labels.js"
import type { ForkInput } from "./fork.js"
import type { HandoverInput, HandoverResult } from "./handover.js"
import { userOnly } from "../../../../plugin/src/promise/acf-context.js"
import fixtures from "./fixtures.json" with { type: "json" }
import audit from "./audit-fixtures.json" with { type: "json" }
import consumer from "./consumer-fixtures.json" with { type: "json" }
import reaudit from "./reaudit-fixtures.json" with { type: "json" }

export const SESSION = "ses_contract" as Session.ID
export const facts = (revision = 0, sessionID = SESSION): PreRenderFacts => ({
  sessionID,
  agent: "build" as PreRenderFacts["agent"],
  model: { id: "model", providerID: "test" } as PreRenderFacts["model"],
  apiModelID: "model",
  revision,
  notices: { requestOnly: "allow", source: "default" },
  capacity: { context: 100000, input: 90000, output: 10000, auto: false, buffer: 2000, ceiling: 95000 },
})
export const template = fixtures.template
export const tokens = (input = 0): Reading["tokens"] => ({
  input,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
})

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter((entry) => entry[1] !== undefined)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map((entry) => `${JSON.stringify(entry[0])}:${canonical(entry[1])}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "undefined"
}
export function equal(actual: unknown, expected: unknown, context: string) {
  if (canonical(actual) !== canonical(expected))
    throw new Error(`${context}\nExpected ${canonical(expected)}\nActual   ${canonical(actual)}`)
}
/** Expected objects are deliberate projections; array length/order and every named field are exact. */
export function match(actual: unknown, expected: unknown, context: string) {
  if (expected === "absent") {
    equal(actual, undefined, context)
    return
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) throw new Error(`${context}: expected array`)
    equal(actual.length, expected.length, `${context}.length`)
    expected.forEach((value, index) => match(actual[index], value, `${context}[${index}]`))
    return
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") throw new Error(`${context}: expected object`)
    for (const [key, value] of Object.entries(expected))
      match((actual as Record<string, unknown>)[key], value, `${context}.${key}`)
    return
  }
  equal(actual, expected, context)
}
/** Decode AND lossless roundtrip: an invented excess field cannot silently disappear during decoding. */
export function decodeRow(input: unknown): SessionMessage.Info {
  const decoded = Schema.decodeUnknownSync(SessionMessage.Info)(input)
  equal(Schema.encodeSync(SessionMessage.Info)(decoded), input, "stored row roundtrip")
  return decoded
}
/** One session-shaped shared pool: every range or ID selection inherits unique seqs and IDs.
 * Optional encoded input exercises this same decode/identity boundary in regression controls. */
export const fixtureRows = (
  input: readonly { readonly seq: number; readonly message: unknown }[] = [
    ...fixtures.rows,
    ...audit.rows,
    ...consumer.rows,
    ...reaudit.rows,
  ],
): StoredRow[] => {
  const rows = input.map((row) => ({
    seq: row.seq,
    message: decodeRow(row.message),
  }))
  equal(
    { seqs: new Set(rows.map((row) => row.seq)).size, ids: new Set(rows.map((row) => row.message.id)).size },
    { seqs: rows.length, ids: rows.length },
    "fixture pool requires unique seqs and IDs",
  )
  return rows
}

/** Minimal waiting-inbox metadata for revert drivers, not an encoded stored message row.
 * enqueuedSeq orders enqueue events and is unique per session. */
export interface WaitingEntry {
  readonly id: SessionMessage.ID
  readonly type: SessionInbox.Info["type"]
  readonly enqueuedSeq: number
}

export interface Harness {
  readonly sessionID: Session.ID
  readonly domain: ContextDomain
  readonly asOwner: (owner: string) => ContextDomain
  readonly scriptFloor: (value: FloorResult) => void
  readonly invalidations: () => number
  readonly events: () => readonly LifecycleEvent[]
  readonly notices: () => readonly ContextNoticePolicy[]
  readonly drive: {
    readonly configure: (input: RegistrationInput) => Promise<void>
    readonly status: () => ContextStatus | Promise<ContextStatus>
    readonly handover: (input?: HandoverInput) => Promise<HandoverResult | undefined>
    readonly returned: () => Promise<boolean>
    readonly enroll: (facts: PreRenderFacts) => Promise<boolean>
    readonly bound: (id: SessionMessage.ID | undefined) => void
    readonly revert: (boundary: number, waiting?: readonly WaitingEntry[]) => Promise<void>
    readonly retire: (ids: readonly string[]) => Promise<void>
    readonly fork: (input: ForkInput) => Promise<Harness>
    readonly preRender: (facts: PreRenderFacts) => Promise<void>
    readonly reading: (input: Omit<Reading, "revision" | "attempt" | "seq">) => void
    readonly append: (row: StoredRow) => void
    /** Simulate reused session.step.started clearing an assistant's time.completed. */
    readonly reopen: (id: SessionMessage.ID) => void
    /** Stored-state projection of an assistant terminal update; does not create a new row. */
    readonly complete: (id: SessionMessage.ID) => void
    readonly floor: (input: FloorInput) => Promise<{ readonly accepted: number; readonly floor: FloorOutcome }>
    readonly prepared: (input: Omit<PreparedInput, "population" | "intervals">) => Promise<PreparedInput | undefined>
    readonly present: (
      options?: PresentOptions,
      boundary?: Boundary,
    ) => {
      readonly rows: readonly { readonly seq: number; readonly message: PresentedMessage }[]
      readonly labels: readonly LabelPlan[]
    }
  }
}
export interface RegistrationInput {
  readonly owner?: string
  readonly caller?: string
  readonly api?: number
  readonly requires?: readonly string[]
  /** overrun-false moves the invocation clock past owns' budget on its first synchronous call and returns false.
   * If asked again it returns true: enrollment caches the decline; an enrolled session discards it and retries. */
  readonly owns?: boolean | "throw" | "timeout" | "overrun-false"
}
export interface ContractAdapter {
  readonly create: (rows: readonly StoredRow[], enroll: boolean) => Promise<Harness>
  readonly restart: (host: Harness) => Promise<Harness>
}
interface Step {
  readonly op: string
  readonly id?: string
  readonly ids?: readonly string[]
  readonly input?: unknown
  readonly base?: number
  readonly caller?: string
  readonly expect?: unknown
  readonly expectCodes?: readonly string[]
  readonly bodies?: boolean
  readonly population?: { readonly lo: number; readonly hi: number }
  readonly boundary?: number | Boundary
  readonly mode?: "prepare" | "late"
  readonly unchanged?: boolean
  readonly presented?: boolean
  readonly since?: number
  readonly notices?: ContextNoticePolicy
  readonly waiting?: readonly WaitingEntry[]
  readonly expectError?: unknown
}
interface Fixture {
  readonly name: string
  readonly slice?: string
  readonly rows: readonly string[]
  readonly enroll?: boolean
  readonly steps: readonly unknown[]
}

export function summarize(message: PresentedMessage) {
  return {
    id: message.id,
    metadata: message.metadata,
    text:
      message.type === "assistant"
        ? message.content
            .filter((item) => item.type !== "tool")
            .map((item) => item.text)
            .join("")
        : "text" in message
          ? message.text
          : message.type === "shell"
            ? message.output?.output
            : undefined,
    ...(message.type === "compaction" && message.status === "completed"
      ? {
          summary: message.summary,
          native: message.native,
        }
      : {}),
    ...(message.type === "user" && message.skills !== undefined ? { skills: message.skills } : {}),
    ...(message.type === "assistant"
      ? {
          tokens: message.tokens,
          cost: message.cost,
          snapshot: message.snapshot,
          proof: message.content.filter((item) => item.type === "text").map((item) => item.native ?? null),
          tools: message.content.flatMap((item) =>
            item.type === "tool"
              ? [
                  {
                    id: item.id,
                    input: item.state.input,
                    status: item.state.status,
                    content: "content" in item.state ? item.state.content : undefined,
                    error: "error" in item.state ? item.state.error : undefined,
                  },
                ]
              : [],
          ),
        }
      : {}),
  }
}

/** No runner APIs: a real Core adapter supplies the same domain and its fixture-driving boundaries. */
export async function runContracts(
  adapter: ContractAdapter,
  slice?: string,
  cases: readonly Fixture[] = [...fixtures.cases, ...audit.cases, ...consumer.cases, ...reaudit.cases],
) {
  const rows = fixtureRows()
  const passed: string[] = []
  const codes = new Set<string>()
  for (const fixture of cases) {
    if (slice && fixture.slice !== slice) continue
    const selected = rows.filter((row) => fixture.rows.includes("*") || fixture.rows.includes(row.message.id))
    const state = {
      host: await adapter.create(selected, fixture.enroll !== false),
      watermark: undefined as number | undefined,
      reservation: undefined as number | undefined,
      enrollment: undefined as number | undefined,
      retirements: new Map<string, unknown>(),
    }
    for (const [index, step] of (fixture.steps as readonly Step[]).entries()) {
      const name = `${fixture.name}/${index}:${step.op}`
      const host = state.host
      const session = host.sessionID
      if (step.op === "api") {
        match(host.domain.api, step.expect, name)
        continue
      }
      if (step.op === "configure") {
        const action = host.drive.configure(step.input as RegistrationInput)
        if (step.expectError === undefined) await action
        if (step.expectError !== undefined) {
          const error = await action.then(
            () => undefined,
            (error: unknown) => error,
          )
          match(error, step.expectError, name)
        }
        continue
      }
      if (step.op === "status") {
        match(await host.drive.status(), step.expect, name)
        continue
      }
      if (step.op === "handover") {
        const result = await host.drive.handover(step.input as HandoverInput | undefined)
        if (step.expect !== undefined) match(result, step.expect, name)
        continue
      }
      if (step.op === "return") {
        match(await host.drive.returned(), step.expect, name)
        continue
      }
      if (step.op === "bind") {
        const view = await host.domain.view(session, { presented: false })
        const bodies = new Map<string, SessionMessage.Info>(
          (await host.domain.bodies(session, undefined, { presented: false })).map((message) => {
            if (!Schema.is(SessionMessage.Info)(message))
              throw new Error(`${name}: fixture or adapter defect: binding requires decoded stored bodies`)
            return [message.id, message]
          }),
        )
        const bound = view.rows
          .filter((row) => {
            const message = bodies.get(row.id)
            if (!message) throw new Error(`${name}: fixture or adapter defect: missing raw body for binding`)
            return !userOnly(message) && (message.type !== "assistant" || message.time.completed !== undefined)
          })
          .reduce<(typeof view.rows)[number] | undefined>(
            (previous, row) => (!previous || row.seq > previous.seq ? row : previous),
            undefined,
          )
        equal(step.id, bound?.id, `${name}: fixture defect: bind must equal R-C4`)
        // A bind asserts a native precondition; it never overrides the binding of later commits.
        continue
      }
      if (step.op === "append") {
        const row = rows.find((row) => row.message.id === step.id)
        if (!row) throw new Error(`${name}: unknown fixture row`)
        host.drive.append(row)
        continue
      }
      if (step.op === "restart") {
        state.host = await adapter.restart(host)
        continue
      }
      if (step.op === "reopen") {
        host.drive.reopen(step.id as SessionMessage.ID)
        continue
      }
      if (step.op === "complete") {
        host.drive.complete(step.id as SessionMessage.ID)
        continue
      }
      if (step.op === "revert") {
        await host.drive.revert(step.boundary as number, step.waiting)
        continue
      }
      if (step.op === "retire") {
        await host.drive.retire(step.ids ?? [])
        continue
      }
      if (step.op === "retirement") {
        const view = await host.domain.view(session, { presented: false })
        const retirement = view.records.find((record) => record.id === step.id)?.retired
        equal(retirement !== undefined, true, `${name}: existing retirement required`)
        if (step.unchanged) equal(retirement, state.retirements.get(step.id!), `${name}: retained retirement stamp`)
        if (!step.unchanged) state.retirements.set(step.id!, retirement)
        continue
      }
      if (step.op === "fork") {
        const before = await host.domain.view(session, { presented: false, bodies: true })
        state.host = await host.drive.fork(step.input as ForkInput)
        const after = await state.host.domain.view(state.host.sessionID, { presented: false, bodies: true })
        equal(after.fork?.parent, session, `${name}: immediate fork parent`)
        equal(
          (await host.domain.view(session, { presented: false })).fork,
          before.fork,
          `${name}: parent fact unchanged`,
        )
        const inherited = new Map(before.records.map((record) => [record.id, record]))
        for (const record of after.records) {
          const parent = inherited.get(record.id)
          if (!parent) continue
          equal(record.createdSeq, parent.createdSeq, `${name}: copied createdSeq`)
          equal(record.anchorSeq, parent.anchorSeq, `${name}: copied anchorSeq`)
          equal(record.unit, parent.unit, `${name}: copied unit is a record ID, not a message ID`)
          equal(record.authorSeq, parent.authorSeq, `${name}: copied authorSeq`)
          equal(record.meta, parent.meta, `${name}: copied opaque meta`)
        }
        state.watermark = Math.max(
          0,
          ...after.records.map((record) => record.createdSeq),
          ...after.commits.map((commit) => commit.revision),
        )
        state.reservation = Math.max(state.watermark, after.enrolledSeq ?? 0)
        equal(after.revision >= state.watermark, true, `${name}: child inherits the context watermark`)
        continue
      }
      if (step.op === "advanced") {
        if (state.watermark === undefined) throw new Error(`${name}: capture a fork watermark first`)
        equal(
          (await host.domain.view(session, { presented: false })).revision > (state.reservation ?? state.watermark),
          true,
          `${name}: child revision advances past the inherited context/enrollment reservation`,
        )
        continue
      }
      if (step.op === "events") {
        match(host.events(), step.expect, name)
        continue
      }
      if (step.op === "preRender") {
        await host.drive.preRender({ ...facts(0, session), ...(step.notices ? { notices: step.notices } : {}) })
        if (step.expect !== undefined) match(host.notices().at(-1), step.expect, `${name}: owner-observed policy`)
        continue
      }
      if (step.op === "reading") {
        host.drive.reading(step.input as Omit<Reading, "revision" | "attempt" | "seq">)
        continue
      }
      if (step.op === "readings") {
        match(await host.domain.readings(session, { since: step.since }), step.expect, name)
        continue
      }
      if (step.op === "invalidations") {
        match(host.invalidations(), step.expect, name)
        continue
      }
      if (step.op === "enroll") {
        match(await host.drive.enroll(facts(0, session)), step.expect, name)
        continue
      }
      // Pure readback assertions, not a new Harness/domain operation or a filter on domain.readings().
      if (step.op === "enrollment") {
        const input = step.input as {
          readonly phase: "absent" | "current" | "same" | "newer"
          readonly before?: readonly string[]
          readonly after?: readonly string[]
          readonly forked?: readonly string[]
        }
        equal(["absent", "current", "same", "newer"].includes(input.phase), true, `${name}: known phase`)
        const raw = await host.domain.view(session, { presented: false })
        const shown = await host.domain.view(session, { presented: true, boundary: "local" })
        for (const view of [raw, shown])
          equal(Object.hasOwn(view, "enrolledSeq"), Object.hasOwn(view, "owner"), `${name}: exact field presence`)
        equal(raw.owner, shown.owner, `${name}: raw/presented owner`)
        equal(raw.enrolledSeq, shown.enrolledSeq, `${name}: raw/presented enrollment`)
        if (input.phase === "absent") {
          equal(Object.hasOwn(raw, "owner"), false, `${name}: no owner or enrollment field`)
          continue
        }
        equal(raw.owner !== undefined, true, `${name}: enrolled owner`)
        const seq = raw.enrolledSeq!
        equal(Number.isInteger(seq) && seq >= 0, true, `${name}: durable enrollment seq`)
        if (input.phase === "current") equal(seq, raw.revision, `${name}: same enrollment event durable seq`)
        if (input.phase === "same") equal(seq, state.enrollment, `${name}: retained enrollment seq`)
        if (input.phase === "newer") {
          equal(state.enrollment !== undefined, true, `${name}: previous enrollment required`)
          equal(seq > state.enrollment!, true, `${name}: next enrollment advances`)
        }
        const readings = await host.domain.readings(session, {})
        for (const [ids, after] of [
          [input.before, false],
          [input.after, true],
        ] as const)
          for (const id of ids ?? []) {
            const reading = readings.find((reading) => reading.assistantMessageID === id)
            equal(reading !== undefined, true, `${name}: reading remains available for ${id}`)
            equal(reading!.seq > seq, after, `${name}: reading enrollment membership ${id}`)
            if (after && raw.fork && !input.forked?.includes(id))
              equal(reading!.seq > raw.fork.through, true, `${name}: new child reading beyond fork cut`)
          }
        for (const id of input.forked ?? []) {
          const reading = readings.find((reading) => reading.assistantMessageID === id)
          equal(raw.fork !== undefined && reading !== undefined, true, `${name}: fork reading exists`)
          equal(reading!.seq > seq, true, `${name}: copied reading passes enrollment test`)
          equal(reading!.seq <= raw.fork!.through, true, `${name}: copied reading still excluded by fork.through`)
        }
        state.enrollment = seq
        continue
      }
      if (step.op === "floor") {
        const view = await host.domain.view(session, { presented: false })
        const input = step.input as FloorResult
        host.scriptFloor({
          ...(input.commit ? { commit: { ...input.commit, base: input.commit.base ?? view.revision } } : {}),
          ...(input.fallback ? { fallback: { ...input.fallback, base: input.fallback.base ?? view.revision } } : {}),
        })
        const bodies = await host.domain.bodies(session, undefined, { presented: false })
        const eligible = new Set(
          bodies
            .filter(
              (message) => !userOnly(message) && (message.type !== "assistant" || message.time.completed !== undefined),
            )
            .map((message) => message.id),
        )
        const tailSeq = Math.max(-1, ...view.rows.filter((row) => eligible.has(row.id)).map((row) => row.seq))
        match(
          await host.drive.floor({
            ...(step.mode === "late"
              ? { mode: "late" as const, target: 100, rejected: { message: "fixture provider overflow" } }
              : { mode: "prepare" as const }),
            sessionID: session,
            revision: view.revision,
            projected: 100,
            tailSeq,
          }),
          step.expect,
          name,
        )
        continue
      }
      if (step.op === "prepared") {
        const view = await host.domain.view(session, { presented: false })
        const request = { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"]
        const prepared = await host.drive.prepared({
          sessionID: session,
          assistantMessageID: (step.id ?? "msg_next") as SessionMessage.ID,
          attempt: 1,
          revision: view.revision,
          boundary: (step.boundary as Boundary) ?? facts().model,
          request,
        })
        if (step.expect !== undefined) match(prepared, step.expect, name)
        continue
      }
      if (step.op === "view") {
        if (step.presented && step.boundary === undefined)
          throw new Error(`${name}: a presented fixture requires a Boundary`)
        const view = await host.domain.view(
          session,
          step.presented
            ? { presented: true, bodies: step.bodies, boundary: step.boundary as Boundary }
            : { presented: false, bodies: step.bodies, boundary: step.boundary as Boundary | undefined },
        )
        match(
          step.ids ? { ...view, records: view.records.filter((record) => step.ids!.includes(record.id)) } : view,
          step.expect,
          name,
        )
        continue
      }
      if (step.op === "bodies") {
        if (step.presented && step.boundary === undefined)
          throw new Error(`${name}: a presented fixture requires a Boundary`)
        const bodies = await host.domain.bodies(
          session,
          step.ids as SessionMessage.ID[] | undefined,
          step.presented ? { presented: true, boundary: step.boundary as Boundary } : { presented: false },
        )
        match(bodies.map(summarize), step.expect, name)
        continue
      }
      if (step.op === "present") {
        const presented = host.drive.present({ population: step.population }, step.boundary as Boundary | undefined)
        match(
          {
            rows: presented.rows
              .filter((row) => !step.ids || step.ids.includes(row.message.id))
              .map((row) => summarize(row.message)),
            labels: presented.labels.filter((label) => !step.ids || step.ids.includes(label.messageID)),
          },
          step.expect,
          name,
        )
        continue
      }
      if (step.op !== "commit") throw new Error(`Unknown fixture operation ${step.op}`)
      const before = await host.domain.view(session, { presented: false, bodies: true })
      const domain = step.caller ? host.asOwner(step.caller) : host.domain
      const result = await domain.commit(session, {
        ...(step.input as CommitInput | ImportCommitInput),
        base: step.base ?? before.revision,
      })
      if (step.expectCodes) {
        if (result.ok) throw new Error(`${name}: accepted invalid commit`)
        const actual = [...new Set(result.rejected.map((entry) => entry.code))].sort()
        equal(actual, [...step.expectCodes].sort(), name)
        actual.forEach((code) => codes.add(code))
        equal(
          await host.domain.view(session, { presented: false, bodies: true }),
          before,
          `${name}: rejection side effects`,
        )
      }
      if (step.expect) match(result, step.expect, name)
      if (step.unchanged)
        equal(
          await host.domain.view(session, { presented: false, bodies: true }),
          before,
          `${name}: dry-run side effects`,
        )
    }
    passed.push(fixture.name)
  }
  return { fixtures: passed.length, decodedRows: rows.length, passed, rejectionCodes: [...codes].sort() }
}
