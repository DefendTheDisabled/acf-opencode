import { Schema } from "effect"
import { Synthetic } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import type { StoredRow } from "../../../../plugin/src/effect/acf-context-types.js"
import type {
  NoticeAttempt,
  NoticeSession,
  NoticeWriter,
  SyntheticReceipt,
  WithdrawNoticeResult,
} from "./fake-inbox.js"
import { decodeRow, equal, fixtureRows, type Harness } from "./suite.js"

/** Only the fixture-driving boundaries CP-124 needs. Native adapters supply real activation, delivery, and undo. */
export interface NoticeHarness extends Pick<Harness, "sessionID" | "events"> {
  readonly domain: Pick<Harness["domain"], "view" | "bodies">
  readonly asPlugin: (writer?: NoticeWriter) => NoticeSession
  readonly drive: Pick<Harness["drive"], "revert"> & {
    readonly append: (row: StoredRow) => void | Promise<void>
    readonly pendingSynthetics: () => readonly SyntheticReceipt[] | Promise<readonly SyntheticReceipt[]>
    readonly deliverStepBoundary: () => void | Promise<void>
    readonly deliverBetweenAttempts: (input: NoticeAttempt) => void | Promise<void>
    readonly stageRevert: (boundary: number) => void | Promise<void>
    readonly clearRevert: () => void | Promise<void>
    readonly snapshot: () => { readonly clock: number } | Promise<{ readonly clock: number }>
  }
}

export interface NoticeContractAdapter {
  readonly create: (rows: readonly StoredRow[], enroll: boolean) => Promise<NoticeHarness>
  readonly restart: (host: NoticeHarness) => Promise<NoticeHarness>
  /** A native adapter can route an unsuitable fake schedule to a separately proved native counterpart. */
  readonly select?: (name: string) => boolean
}

const writer = { pluginID: "fixture-plugin", source: "fixture-install-a" }
const otherID = { pluginID: "peer-plugin", source: writer.source }
const otherSource = { pluginID: writer.pluginID, source: "fixture-install-b" }
const producer = "fixture-notices" // distinct from either plugin ID
const metadata = (key: string, kind?: "event" | "context", name = producer) => ({
  stored_notice: { producer: name, key, ...(kind === undefined ? {} : { kind }) },
  detail: { payload: ["first", 1] },
})
const encodeReceipt = Schema.encodeSync(Synthetic)
const decodeReceipt = Schema.decodeUnknownSync(Synthetic)
const encodeRow = Schema.encodeSync(SessionMessage.Info)

/** Programmatic, runner-neutral CP-124 fixtures. These are not members of the old JSON stored-row pool. */
export async function runNoticeContracts(adapter: NoticeContractAdapter) {
  const rows = fixtureRows().filter((row) => row.message.id === "msg_user" || row.message.id === "msg_text")
  const response = rows.find((row) => row.message.type === "assistant")!
  const create = () => adapter.create(rows, true)
  const write = (host: NoticeHarness, key: string, caller = host.asPlugin(writer)) =>
    caller.synthetic({ sessionID: host.sessionID, text: `fixture: ${key}`, metadata: metadata(key) })
  const peer = (host: NoticeHarness) =>
    host.asPlugin().synthetic({ sessionID: host.sessionID, text: "ordinary steered input", resume: false })
  const status = (
    host: NoticeHarness,
    receipt: SyntheticReceipt,
    key: string,
    caller = host.asPlugin(writer),
  ): Promise<WithdrawNoticeResult> => caller.withdrawNotice({ sessionID: host.sessionID, noticeID: receipt.id, key })
  const raw = async (host: NoticeHarness) =>
    (await host.domain.bodies(host.sessionID, undefined, { presented: false })).map((row) =>
      encodeRow(row as SessionMessage.Info),
    )
  const waiting = async (host: NoticeHarness) => (await host.drive.pendingSynthetics()).map((row) => row.id)
  const clock = async (host: NoticeHarness) => (await host.drive.snapshot()).clock
  const revision = async (host: NoticeHarness) =>
    (await host.domain.view(host.sessionID, { presented: false })).revision
  const passed: string[] = []
  const test = async (name: string, run: (name: string) => Promise<void>) => {
    if (adapter.select?.(name) === false) return
    await run(name)
    passed.push(name)
  }

  await test("CP124 withdrawal wins before a real step delivery", async (name) => {
    const host = await create()
    const original = await raw(host)
    const context = await revision(host)
    const receipt = await host.asPlugin(writer).synthetic({
      sessionID: host.sessionID,
      text: "the notice to withdraw",
      description: "fixture title",
      metadata: metadata("boundary"),
      delivery: "queue", // marked input is steered regardless of the draft
      resume: true,
    })
    equal(encodeReceipt(decodeReceipt(receipt)), receipt, `${name}: complete native receipt roundtrip`)
    equal(
      receipt,
      {
        id: receipt.id,
        sessionID: host.sessionID,
        type: "synthetic",
        delivery: "steer",
        time: { created: receipt.time.created },
        payload: {
          text: "the notice to withdraw",
          description: "fixture title",
          metadata: metadata("boundary", "event"),
        },
      },
      `${name}: encoded time and marker nested in payload`,
    )
    equal(Number.isFinite(receipt.time.created), true, `${name}: Promise receipt has epoch milliseconds`)
    const neighbour = await peer(host)
    equal(await waiting(host), [receipt.id, neighbour.id], `${name}: both items were really waiting`)
    equal(await raw(host), original, `${name}: admission is not delivery`)
    const before = await clock(host)
    equal(await status(host, receipt, "boundary"), { status: "withdrawn" }, name)
    equal((await clock(host)) > before, true, `${name}: durable cancellation advances the clock`)
    equal(await revision(host), context, `${name}: withdrawal is not a context commit`)
    equal(await raw(host), original, `${name}: withdrawal never writes a stored row`)
    const removed = await clock(host)
    equal(await status(host, receipt, "boundary"), { status: "absent" }, `${name}: repeat`)
    equal(await clock(host), removed, `${name}: repeated withdrawal is a read`)
    await host.drive.deliverStepBoundary()
    equal(await waiting(host), [], `${name}: boundary consumed its surviving item`)
    equal(
      (await raw(host)).map((row) => row.id),
      [...original.map((row) => row.id), neighbour.id],
      `${name}: peer progressed, cancelled ID never stored`,
    )
  })

  await test("CP124 wrong key is absent before any owner check", async (name) => {
    const host = await create()
    const receipt = await write(host, "exact-key")
    const before = await clock(host)
    for (const caller of [host.asPlugin(writer), host.asPlugin(otherID)])
      equal(await status(host, receipt, "other-key", caller), { status: "absent" }, name)
    equal(
      await status(host, receipt, "").then(
        () => "returned",
        () => "rejected",
      ),
      "rejected",
      `${name}: empty key rejected as input, not a classification`,
    )
    equal(await host.drive.pendingSynthetics(), [receipt], `${name}: intact notice`)
    equal(await clock(host), before, `${name}: no cancellation event`)
    equal(await status(host, receipt, "exact-key"), { status: "withdrawn" }, `${name}: matching positive`)
  })

  await test("CP124 delivery at boundary wins and keeps the stored row byte-identical", async (name) => {
    const host = await create()
    const receipt = await write(host, "stored")
    equal(await waiting(host), [receipt.id], `${name}: before boundary`)
    await host.drive.deliverStepBoundary()
    equal(await waiting(host), [], `${name}: promoted, not waiting`)
    const before = await raw(host)
    equal(
      before.some((row) => row.id === receipt.id),
      true,
      `${name}: exact receipt ID was stored`,
    )
    const stamp = await clock(host)
    for (const caller of [host.asPlugin(writer), host.asPlugin(otherID), host.asPlugin()]) {
      equal(await status(host, receipt, "stored", caller), { status: "delivered" }, name)
      equal(await status(host, receipt, "wrong", caller), { status: "absent" }, `${name}: stored key still matters`)
    }
    equal(await clock(host), stamp, `${name}: repeated delivered is a read`)
    equal(JSON.stringify(await raw(host)), JSON.stringify(before), `${name}: stored row bytes`)
    const tail = (await host.domain.view(host.sessionID, { presented: false })).rows.at(-1)!
    await host.drive.revert(tail.seq)
    equal(await status(host, receipt, "stored"), { status: "absent" }, `${name}: undo removes the evidence of delivery`)
  })

  await test("CP124 refusing reused retry skips only this attempt's delivery", async (name) => {
    for (const plan of [
      { responseID: response.message.id, requestOnly: "refuse", skip: true },
      { responseID: "msg_fresh_attempt", requestOnly: "refuse", skip: false },
      { responseID: response.message.id, requestOnly: "allow", skip: false },
    ] as const) {
      const host = await create()
      const receipt = await write(host, "retry")
      const ordinary = await peer(host)
      const scope = `${name} ${plan.responseID}/${plan.requestOnly}`
      const before = await clock(host)
      await host.drive.deliverBetweenAttempts({ assistantMessageID: plan.responseID, requestOnly: plan.requestOnly })
      // Read immediately after this dispatch, before a subsequent delivery could hide a bad guard.
      equal(await waiting(host), plan.skip ? [receipt.id, ordinary.id] : [ordinary.id], `${scope}: waiting identities`)
      equal(
        (await raw(host)).some((row) => row.id === receipt.id),
        !plan.skip,
        `${scope}: raw membership`,
      )
      equal((await clock(host)) > before, !plan.skip, `${scope}: dispatch committed only if unguarded`)
      equal(await status(host, receipt, "retry"), { status: plan.skip ? "withdrawn" : "delivered" }, scope)
    }
    const host = await create()
    const receipt = await write(host, "later-attempt")
    await host.drive.deliverBetweenAttempts({ assistantMessageID: response.message.id, requestOnly: "refuse" })
    equal(await waiting(host), [receipt.id], `${name}: guarded attempt`)
    await host.drive.deliverBetweenAttempts({ assistantMessageID: response.message.id, requestOnly: "allow" })
    equal(await waiting(host), [], `${name}: changed serving policy on next attempt, no step boundary`)
    equal(
      await status(host, receipt, "later-attempt"),
      { status: "delivered" },
      `${name}: next attempt delivered exact ID`,
    )
  })

  for (const input of [
    { first: "status\nThreshold advisory", draft: "status", kind: "context", proposedKind: "event" },
    { first: "status", draft: "status\nThreshold advisory", kind: "event", proposedKind: "context" },
  ] as const) {
    await test(`CP124 ${input.kind} first payload beats a ${input.proposedKind} same-key draft`, async (name) => {
      const host = await create()
      const first = await host.asPlugin(writer).synthetic({
        sessionID: host.sessionID,
        text: input.first,
        description: "original",
        metadata: metadata("same", input.kind),
      })
      const retry = () =>
        host.asPlugin(otherID).synthetic({
          sessionID: host.sessionID,
          text: input.draft,
          description: "replacement",
          metadata: metadata("same", input.proposedKind),
        })
      const before = await clock(host)
      equal(await retry(), first, `${name}: waiting first-wins receipt`)
      equal(await host.drive.pendingSynthetics(), [first], `${name}: no new row or payload overwrite`)
      equal(await clock(host), before, `${name}: waiting same-key write is a read`)
      equal(
        await status(host, first, "same", host.asPlugin(otherID)),
        { status: "not-owner" },
        `${name}: second writer did not gain authority`,
      )
      await host.drive.deliverStepBoundary()
      const stamp = await clock(host)
      const stored = await raw(host)
      const row = stored.find((row) => row.id === first.id)!
      equal(row, { id: first.id, type: "synthetic", time: row.time, ...first.payload }, `${name}: delivered original`)
      equal(await retry(), { ...first, time: row.time }, `${name}: stored first-wins receipt uses stored time`)
      equal(JSON.stringify(await raw(host)), JSON.stringify(stored), `${name}: stored retry left row bytes intact`)
      equal(await clock(host), stamp, `${name}: stored same-key write is a read`)
    })
  }

  await test("CP124 writer equality requires both plugin ID and source", async (name) => {
    const host = await create()
    const receipt = await write(host, "writer-pair")
    const before = await clock(host)
    for (const caller of [host.asPlugin(otherID), host.asPlugin(), host.asPlugin(writer)])
      equal(await write(host, "writer-pair", caller), receipt, `${name}: retry returns the original receipt`)
    equal(
      await status(host, receipt, "writer-pair", host.asPlugin(otherSource)),
      { status: "not-owner" },
      `${name}: same ID, different source`,
    )
    equal(
      await status(host, receipt, "writer-pair", host.asPlugin(otherID)),
      { status: "not-owner" },
      `${name}: same source, different ID`,
    )
    equal(
      await status(host, receipt, "writer-pair", host.asPlugin()),
      { status: "not-owner" },
      `${name}: no caller identity`,
    )
    equal(await waiting(host), [receipt.id], `${name}: refused calls preserve original`)
    equal(await clock(host), before, `${name}: no cancellation event`)
    equal(
      await status(host, receipt, "writer-pair", host.asPlugin({ ...writer })),
      { status: "withdrawn" },
      `${name}: same-source reload retains first writer after retries`,
    )
  })

  await test("CP124 an unowned waiting receipt cannot be claimed by a retry", async (name) => {
    const host = await create()
    const input = {
      sessionID: host.sessionID,
      text: "unowned notice",
      metadata: {
        ...metadata("unowned", "context", writer.pluginID),
        pluginID: writer.pluginID,
        source: writer.source,
      },
    }
    const receipt = await host.asPlugin().synthetic(input)
    const plain = await peer(host)
    equal(await waiting(host), [receipt.id, plain.id], `${name}: genuinely waiting`)
    const before = await clock(host)
    equal(
      await host.asPlugin(writer).synthetic(input),
      receipt,
      `${name}: recognized writer received the unowned receipt`,
    )
    equal(
      await status(host, receipt, "unowned"),
      { status: "not-owner" },
      `${name}: marker and metadata do not confer authority`,
    )
    equal(await status(host, receipt, "unowned", host.asPlugin()), { status: "not-owner" }, `${name}: no writer record`)
    equal(await status(host, plain, "unowned"), { status: "absent" }, `${name}: ordinary input is not a waiting notice`)
    equal(await clock(host), before, `${name}: no writes from retries or refused operations`)
    await host.drive.deliverStepBoundary()
    equal(
      await status(host, receipt, "unowned", host.asPlugin()),
      { status: "delivered" },
      `${name}: unowned does not mean undeliverable`,
    )
    equal(
      await status(host, plain, "unowned"),
      { status: "absent" },
      `${name}: ordinary stored synthetic is not a notice either`,
    )
  })

  await test("CP124 acknowledged withdrawal survives a durable restart", async (name) => {
    const host = await create()
    const cancelled = await write(host, "cancelled-before-restart")
    const survivor = await write(host, "survivor")
    equal(await status(host, cancelled, "cancelled-before-restart"), { status: "withdrawn" }, `${name}: acknowledged`)
    equal(await waiting(host), [survivor.id], `${name}: before boot`)
    const cold = await adapter.restart(host)
    equal(await waiting(cold), [survivor.id], `${name}: after boot, cancelled ID is not waiting`)
    equal(
      (await raw(cold)).some((row) => row.id === cancelled.id),
      false,
      `${name}: after boot, cancelled ID is not stored`,
    )
    equal(
      await status(cold, cancelled, "cancelled-before-restart"),
      { status: "absent" },
      `${name}: exact cancelled receipt`,
    )
    equal(
      await status(cold, survivor, "survivor", cold.asPlugin(otherSource)),
      { status: "not-owner" },
      `${name}: surviving writer kept its exact source`,
    )
    equal(
      await status(cold, survivor, "survivor"),
      { status: "withdrawn" },
      `${name}: surviving writer still has authority`,
    )
    const ordinary = await peer(cold)
    await cold.drive.deliverStepBoundary()
    equal(
      (await raw(cold)).filter((row) => [cancelled.id, survivor.id, ordinary.id].includes(row.id)).map((row) => row.id),
      [ordinary.id],
      `${name}: real work crossed the boundary without cancelled receipts`,
    )
  })

  await test("CP124 clearing staged undo does not restore a withdrawal", async (name) => {
    const host = await create()
    const receipt = await write(host, "staged")
    const neighbour = await peer(host)
    const before = await clock(host)
    const boundary = (await host.domain.view(host.sessionID, { presented: false })).rows.at(-1)!.seq
    await host.drive.stageRevert(boundary)
    equal((await clock(host)) > before, true, `${name}: stage committed`)
    equal(await waiting(host), [receipt.id, neighbour.id], `${name}: stage keeps inbox`)
    equal(await status(host, receipt, "staged"), { status: "withdrawn" }, `${name}: withdraw while staged`)
    const staged = await clock(host)
    await host.drive.clearRevert()
    equal((await clock(host)) > staged, true, `${name}: clear committed`)
    equal(await waiting(host), [neighbour.id], `${name}: clear preserved current inbox`)
    equal(await status(host, receipt, "staged"), { status: "absent" }, name)
    await host.drive.deliverStepBoundary()
    equal(
      (await raw(host)).filter((row) => [receipt.id, neighbour.id].includes(row.id)).map((row) => row.id),
      [neighbour.id],
      `${name}: subsequent boundary`,
    )
  })

  await test("CP124 committed undo drops only still-waiting suffix synthetics", async (name) => {
    const host = await adapter.create(
      rows.filter((row) => row !== response),
      true,
    )
    const kept = await write(host, "before-undo-boundary")
    await host.drive.append({ ...response, seq: (await clock(host)) + 1 })
    const boundary = (await host.domain.view(host.sessionID, { presented: false })).rows.at(-1)!.seq
    const cancelled = await write(host, "removed-before-undo")
    const owned = await write(host, "still-waiting")
    const ordinary = await peer(host)
    equal(await status(host, cancelled, "removed-before-undo"), { status: "withdrawn" }, `${name}: first remove one`)
    equal(await waiting(host), [kept.id, owned.id, ordinary.id], `${name}: before commit`)
    await host.drive.stageRevert(boundary)
    await host.drive.revert(boundary)
    const event = host.events().at(-1)
    equal(
      event,
      {
        type: "revert",
        sessionID: host.sessionID,
        boundary,
        deletedAssistantIDs: [response.message.id],
        droppedSyntheticIDs: [owned.id, ordinary.id],
      },
      `${name}: exact Q-AJ2 payload in enqueue order`,
    )
    equal(await waiting(host), [kept.id], `${name}: earlier pending receipt survives`)
    equal(await status(host, owned, "still-waiting"), { status: "absent" }, `${name}: committed deletion`)
    equal(
      await status(host, cancelled, "removed-before-undo"),
      { status: "absent" },
      `${name}: no cancelled receipt returned`,
    )
    equal(
      await status(host, kept, "before-undo-boundary"),
      { status: "withdrawn" },
      `${name}: earlier writer survives too`,
    )
  })

  await test("CP124 receipt matches the admitted instance, not all future writes of the key", async (name) => {
    const host = await create()
    const first = await write(host, "new-admission")
    const another = await host.asPlugin(otherID).synthetic({
      sessionID: host.sessionID,
      text: "same key, another producer",
      metadata: metadata("new-admission", "event", "fixture-other-producer"),
    })
    equal(await waiting(host), [first.id, another.id], `${name}: producer participates in dedupe`)
    equal(await status(host, first, "new-admission"), { status: "withdrawn" }, `${name}: original`)
    const next = await write(host, "new-admission")
    equal(next.id === first.id, false, `${name}: minted receipt is new`)
    equal(await status(host, first, "new-admission"), { status: "absent" }, `${name}: old ID can't cancel new one`)
    equal(await status(host, next, "new-admission"), { status: "withdrawn" }, `${name}: new ID`)
    const reused = await host.asPlugin(writer).synthetic({
      sessionID: host.sessionID,
      id: first.id,
      text: "new admission with a reused ID",
      metadata: metadata("new-admission"),
    })
    equal(await waiting(host), [another.id, first.id], `${name}: explicit ID reuse is legal without tombstones`)
    equal(
      await status(host, reused, "new-admission"),
      { status: "withdrawn" },
      `${name}: reused ID matches new admission, not a lifetime guarantee`,
    )
  })

  await test("CP124 delivered requires a matching valid stored synthetic", async (name) => {
    // Open stored metadata can carry historical invalid markers; this is not a successful synthetic admission.
    const extra = [
      {
        seq: 200,
        message: decodeRow({
          id: "msg_cp124_bad_marker",
          type: "synthetic",
          text: "historical unmarked shape",
          time: { created: 200 },
          metadata: metadata("bad"),
        }),
      },
      {
        seq: 201,
        message: decodeRow({
          id: "msg_cp124_other_type",
          type: "user",
          text: "different row kind",
          time: { created: 201 },
          metadata: metadata("bad", "event"),
        }),
      },
      {
        seq: 202,
        message: decodeRow({
          id: "msg_cp124_direct_store",
          type: "synthetic",
          text: "already stored, not promoted",
          time: { created: 202 },
          metadata: metadata("bad", "event"),
        }),
      },
    ]
    const host = await adapter.create([...rows, ...extra], true)
    const before = await clock(host)
    for (const row of extra) {
      const result = await host
        .asPlugin()
        .withdrawNotice({ sessionID: host.sessionID, noticeID: row.message.id, key: "bad" })
      equal(result, { status: row.seq === 202 ? "delivered" : "absent" }, `${name}: ${row.message.id}`)
    }
    equal(await clock(host), before, `${name}: all outcomes are reads`)
  })
  return passed
}
