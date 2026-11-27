import { DateTime, Schema } from "effect"
import { Synthetic } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import type { StoredRow } from "../../../../plugin/src/effect/acf-context-types.js"

/** Promise-facing receipt, including the encoded millisecond time and native payload nesting. */
export type SyntheticReceipt = typeof Synthetic.Encoded

export type SyntheticInput = SyntheticReceipt["payload"] & {
  readonly sessionID: SyntheticReceipt["sessionID"]
  readonly id?: SyntheticReceipt["id"]
  readonly delivery?: SyntheticReceipt["delivery"]
  readonly resume?: boolean
}

export interface WithdrawNoticeInput {
  readonly sessionID: SyntheticReceipt["sessionID"]
  readonly noticeID: SyntheticReceipt["id"]
  readonly key: string
}

export interface WithdrawNoticeResult {
  readonly status: "withdrawn" | "delivered" | "absent" | "not-owner"
}

export interface NoticeSession {
  readonly synthetic: (input: SyntheticInput) => Promise<SyntheticReceipt>
  readonly withdrawNotice: (input: WithdrawNoticeInput) => Promise<WithdrawNoticeResult>
}

/** Already-resolved activation identity, supplied only by the fixture host, never in a synthetic payload. */
export interface NoticeWriter {
  readonly pluginID: string
  readonly source: string
}

export interface NoticeAttempt {
  readonly assistantMessageID: SyntheticReceipt["id"]
  readonly requestOnly: "allow" | "refuse"
}

interface Waiting {
  readonly receipt: SyntheticReceipt
  readonly enqueuedSeq: number
  readonly writer?: NoticeWriter
}

export interface NoticeInboxSnapshot {
  readonly waiting: readonly Waiting[]
  readonly stagedRevert?: number
}

interface State {
  rows: readonly StoredRow[]
  clock: number
  noticeInbox?: NoticeInboxSnapshot
}

interface Marker {
  readonly producer: string
  readonly key: string
  readonly kind: "event" | "context"
}

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const filled = (value: unknown): value is string => typeof value === "string" && value.length > 0

/** Match the host's read predicate; only an admission may default an omitted kind. */
function marker(metadata: Readonly<Record<string, unknown>> | undefined, admission = false): Marker | undefined {
  const value = metadata?.stored_notice
  if (!record(value) || !filled(value.producer) || !filled(value.key)) return undefined
  const kind = admission && value.kind === undefined ? "event" : value.kind
  if (kind !== "event" && kind !== "context") return undefined
  return { producer: value.producer, key: value.key, kind }
}

const sameNotice = (metadata: Readonly<Record<string, unknown>> | undefined, notice: Marker) => {
  const value = marker(metadata)
  return value?.producer === notice.producer && value.key === notice.key
}

const hasKey = (metadata: Readonly<Record<string, unknown>> | undefined, key: string) => marker(metadata)?.key === key

const encode = Schema.encodeSync(Synthetic)
const decode = Schema.decodeUnknownSync(Synthetic)
const decodeID = Schema.decodeUnknownSync(SessionMessage.ID)
const decodeStored = Schema.decodeUnknownSync(SessionMessage.Synthetic)

/** A single session's projected inbox and stored rows, not a runner, lock, bus or plugin loader. */
export function noticeInbox(state: State, sessionID: Session.ID) {
  if (state.noticeInbox) state.noticeInbox = structuredClone(state.noticeInbox)
  const waiting = () => state.noticeInbox?.waiting ?? []
  const staged = () => state.noticeInbox?.stagedRevert
  // Keep generated receipt/row times after the visible tail even when a consumer's fixture scales time independently.
  const created = () => {
    const tail = state.rows.at(-1)?.message.time.created
    return Math.max(
      state.clock + 1,
      tail === undefined ? 0 : DateTime.toEpochMillis(tail) + 1,
      (waiting().at(-1)?.receipt.time.created ?? -1) + 1,
    )
  }
  const set = (entries: readonly Waiting[], boundary: number | undefined) => {
    if (entries.length === 0 && boundary === undefined) {
      delete state.noticeInbox
      return
    }
    state.noticeInbox = { waiting: entries, ...(boundary === undefined ? {} : { stagedRevert: boundary }) }
  }
  const check = (session: string) => {
    if (session !== sessionID) throw new Error("unknown fake session")
  }
  const stored = (filter: (message: SessionMessage.Synthetic) => boolean) => {
    const row = state.rows.find((row) => row.message.type === "synthetic" && filter(row.message))?.message
    return row?.type === "synthetic" ? row : undefined
  }
  const storedReceipt = (message: SessionMessage.Synthetic, delivery: SyntheticReceipt["delivery"]) =>
    encode({
      id: message.id,
      sessionID,
      type: "synthetic",
      payload: { text: message.text, description: message.description, metadata: message.metadata },
      delivery,
      time: message.time,
    })
  const remove = (entry: Waiting) => {
    set(
      waiting().filter((item) => item !== entry),
      staged(),
    )
    state.clock++
  }

  const withdraw = (input: WithdrawNoticeInput, writer: NoticeWriter | undefined): WithdrawNoticeResult => {
    check(input.sessionID)
    decodeID(input.noticeID)
    if (!filled(input.key)) throw new Error("withdrawNotice requires a non-empty key")
    const entry = waiting().find(
      (item) => item.receipt.id === input.noticeID && hasKey(item.receipt.payload.metadata, input.key),
    )
    if (!entry)
      return {
        status: stored((row) => row.id === input.noticeID && hasKey(row.metadata, input.key)) ? "delivered" : "absent",
      }
    if (!entry.writer || !writer || entry.writer.pluginID !== writer.pluginID || entry.writer.source !== writer.source)
      return { status: "not-owner" }
    remove(entry)
    return { status: "withdrawn" }
  }
  const snapshot = () => structuredClone(state.noticeInbox)

  const byPlugin = (identity?: NoticeWriter): NoticeSession => {
    const writer = identity === undefined ? undefined : { pluginID: identity.pluginID, source: identity.source }
    return {
      async synthetic(input) {
        check(input.sessionID)
        const notice = marker(input.metadata, true)
        if (input.metadata?.stored_notice !== undefined && !notice) throw new Error("invalid stored_notice marker")
        const delivery = notice === undefined ? (input.delivery ?? "steer") : "steer"
        const id = input.id === undefined ? SessionMessage.ID.create() : decodeID(input.id)
        const seq = state.clock + 1
        const receipt = encode(
          decode({
            id,
            sessionID,
            type: "synthetic",
            delivery,
            time: { created: created() },
            payload: {
              text: input.text,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.metadata === undefined
                ? {}
                : { metadata: notice ? { ...input.metadata, stored_notice: notice } : input.metadata }),
            },
          }),
        )

        // Producer/key dedupe is session-wide, regardless of writer or the draft's kind or contents.
        if (notice) {
          const prior = waiting().find((item) => sameNotice(item.receipt.payload.metadata, notice))
          if (prior) return structuredClone(prior.receipt)
          const row = stored((row) => sameNotice(row.metadata, notice))
          if (row) return structuredClone(storedReceipt(row, "steer"))
        }

        const pending = waiting().find((item) => item.receipt.id === id)
        const row = stored((row) => row.id === id)
        const existing = pending?.receipt ?? (row && storedReceipt(row, delivery))
        if (existing) {
          if (notice && !sameNotice(existing.payload.metadata, notice)) throw new Error("synthetic ID conflict")
          return structuredClone(existing)
        }
        if (state.rows.some((row) => row.message.id === id)) throw new Error("synthetic ID conflict")

        set(
          [
            ...waiting(),
            { receipt: structuredClone(receipt), enqueuedSeq: seq, ...(notice && writer ? { writer } : {}) },
          ],
          staged(),
        )
        state.clock = seq
        return receipt
      },
      async withdrawNotice(input) {
        return withdraw(input, writer)
      },
    }
  }

  const deliver = (entries: readonly Waiting[]) => {
    for (const entry of entries) {
      const notice = marker(entry.receipt.payload.metadata)
      if (!notice || !stored((row) => sameNotice(row.metadata, notice))) {
        const message = decodeStored({
          id: entry.receipt.id,
          type: "synthetic",
          time: { created: created() },
          ...structuredClone(entry.receipt.payload),
        })
        state.rows = [...state.rows, { seq: state.clock + 1, message }]
      }
      remove(entry)
    }
  }

  return {
    byPlugin,
    snapshot,
    pending: () => waiting().map((item) => structuredClone(item.receipt)),
    /** The continuing step's steer boundary. Queued input, prompts and controls are not driven here. */
    stepBoundary: () => deliver(waiting().filter((item) => item.receipt.delivery === "steer")),
    betweenAttempts(input: NoticeAttempt) {
      const reused = state.rows.some((row) => row.message.id === input.assistantMessageID)
      if (reused && input.requestOnly === "refuse") return
      deliver(waiting().filter((item) => item.receipt.delivery === "steer" && marker(item.receipt.payload.metadata)))
    },
    stageRevert(boundary: number) {
      if (!state.rows.some((row) => row.seq === boundary)) throw new Error("unknown fake undo boundary")
      set(waiting(), boundary)
      state.clock++
    },
    clearRevert() {
      if (staged() === undefined) return
      set(waiting(), undefined)
      state.clock++
    },
    revert(boundary: number) {
      const entries = waiting()
      const dropped = entries.filter((entry) => entry.enqueuedSeq >= boundary)
      set(
        entries.filter((entry) => entry.enqueuedSeq < boundary),
        undefined,
      )
      return dropped.map((entry) => ({
        id: decodeID(entry.receipt.id),
        type: "synthetic" as const,
        enqueuedSeq: entry.enqueuedSeq,
      }))
    },
  }
}
