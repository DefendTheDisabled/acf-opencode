import { beforeEach, describe, expect } from "bun:test"
import { createECDH, createDecipheriv, hkdfSync } from "node:crypto"
import { DateTime, Deferred, Effect, Layer, PubSub, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import type { Recovery } from "@opencode/core/job/recovery"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { PushCrypto } from "@opencode/core/push/crypto"
import { PushList } from "@opencode/core/push/list"
import { PushSender } from "@opencode/core/push/sender"
import { PushWatcher } from "@opencode/core/push/watcher"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionNotice } from "@opencode/core/session/notice"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Form } from "@opencode/schema/form"
import { Money } from "@opencode/schema/money"
import { Permission } from "@opencode/schema/permission"
import { Push } from "@opencode/schema/push"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

let boxes: string[] = []
let silent: unknown[] = []
let active = new Set<Session.ID>()
let background: Recovery[] = []
// ACF: V2-17. Background subagent runs whose generation is admitted (a reserved one is not).
let admitted = new Set<string>()
// ACF: V2-17. The parents SubagentJob reports a result was admitted to without a wake (`SubagentJob.unwoken`).
const unwoken = Effect.runSync(PubSub.unbounded<Session.ID>())
// ACF: when set, the session's message read waits for `open` after signalling `reached`.
let gate: { readonly reached: Deferred.Deferred<void>; readonly open: Deferred.Deferred<void> } | undefined

const relay = async (input: Request | string | URL, init?: RequestInit) => {
  const text = input instanceof Request ? await input.text() : String(init?.body)
  const body = JSON.parse(text)
  boxes.push(body.box)
  silent.push(body.silent)
  return new Response('{"status":"accepted"}', { status: 202 })
}

const parentID = Session.ID.make("ses_push_parent")
const childID = Session.ID.make("ses_push_child")
const grandchildID = Session.ID.make("ses_push_grandchild")
const messageID = SessionMessage.ID.create()

const session = (id: Session.ID, title: string, parent?: Session.ID) =>
  Session.Info.make({
    id,
    parentID: parent,
    projectID: Project.ID.global,
    title,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/tmp/push") }),
  })

const sessions = new Map([
  [parentID, session(parentID, "Fix the login bug")],
  [childID, session(childID, "Look for the cause", parentID)],
  [grandchildID, session(grandchildID, "Read the logs", childID)],
])

// ACF: an in-memory KV whose write of one key can be held (`slow`), as a slow database write would hold the sender.
const memory = new Map<string, KV.Value>()
let slow: { readonly key: string; readonly reached: Deferred.Deferred<void>; readonly open: Deferred.Deferred<void> } | undefined
const memoryKV = KV.Service.of({
  get: (key) => Effect.sync(() => memory.get(key)),
  set: (key, value) =>
    Effect.suspend(() => {
      const gate = slow?.key === key ? slow : undefined
      const write = Effect.sync(() => void memory.set(key, value))
      if (gate === undefined) return write
      slow = undefined
      return Deferred.succeed(gate.reached, undefined).pipe(Effect.andThen(Deferred.await(gate.open)), Effect.andThen(write))
    }),
  remove: (key) => Effect.sync(() => void memory.delete(key)),
  scan: (options) =>
    Effect.sync(() => {
      const keys = [...memory.keys()]
        .filter((key) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
        .toSorted()
      const page = keys.slice(0, options.limit ?? keys.length)
      return {
        entries: page.map((key) => ({ key, value: memory.get(key)! })),
        ...(keys.length > page.length ? { next: page.at(-1) } : {}),
      }
    }),
})

const it = testEffect(
  LayerNode.compile(LayerNode.group([PushWatcher.node, PushSender.node, PushList.node, KV.node, Bus.node]), {
    replacements: [
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(relay)),
      Session.node.replace(
        Layer.mock(Session.Service, {
          get: (id) => Effect.succeed(sessions.get(id)!),
          active: Effect.sync(() => active),
          // ACF: a test can pause the finished turn's read of its last message (`gate`), as a slow read would.
          messages: () =>
            Effect.suspend(() =>
              gate === undefined
                ? Effect.void
                : Deferred.succeed(gate.reached, undefined).pipe(Effect.andThen(Deferred.await(gate.open))),
            ).pipe(Effect.as([
              SessionMessage.Assistant.make({
                id: messageID,
                type: "assistant",
                agent: Agent.ID.make("build"),
                model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
                content: [
                  { type: "reasoning", text: "Check the session code", time: { created: DateTime.makeUnsafe(0) } },
                  { type: "text", text: "Fixed the login bug." },
                ],
                time: { created: DateTime.makeUnsafe(0) },
              }),
            ])),
          revert: {
            stage: () => Effect.die(new Error("unused")),
            clear: () => Effect.die(new Error("unused")),
            commit: () => Effect.die(new Error("unused")),
          },
        }),
      ),
      Job.node.replace(
        Layer.mock(Job.Service, {
          get: () => Effect.succeed(undefined),
          runningBackground: Effect.sync(() => background),
          admitted: (id) => Effect.sync(() => admitted.has(id)),
          marks: () => Effect.succeed(undefined),
          // ACF: the fork's Job service also reports synchronous change counters and live records (CP-ocp-065/082/116).
          version: () => 0,
          liveVersion: () => 0,
          liveNow: () => [],
        }),
      ),
      SubagentJob.node.replace(Layer.mock(SubagentJob.Service, { unwoken: Stream.fromPubSub(unwoken) })),
      KV.node.replace(Layer.succeed(KV.Service, memoryKV)),
    ],
  }),
)

const id = "00000000-0000-4000-8000-000000000001"

const phone = Effect.fn(function* () {
  const list = yield* PushList.Service
  const keys = createECDH("prime256v1")
  keys.generateKeys()
  const registered = yield* list.register(Push.DeviceID.make(id), {
    callbackURL: `${PushList.relays[0]}/v2/notify/ok`,
    expiresAt: Date.now() + 86_400_000,
    publicKey: keys.getPublicKey("base64"),
    platform: "android",
    name: "Pixel",
  })
  const shared = keys.computeSecret(Buffer.from(registered.publicKey, "base64"))
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(id, "utf8"), PushCrypto.context, 32))
})

const open = (key: Buffer, box: string) => {
  const bytes = Buffer.from(box, "base64")
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(`${PushCrypto.context}:${id}`, "utf8"))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return JSON.parse(
    Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString(),
  )
}

const step = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: SessionMessage.ID.create(),
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
      started: 0,
    })
  })

beforeEach(() => {
  boxes = []
  silent = []
  active = new Set()
  background = []
  admitted = new Set()
  gate = undefined
  memory.clear()
  slow = undefined
})

// ACF: V2-17. The async subagent run the root launched: its report is owed to the root and wakes it.
const owed: Recovery = {
  kind: "subagent",
  parentSessionID: parentID,
  childSessionID: childID,
  agent: "explore",
  description: "Look for the cause",
}

// The owed report's delivery: admitted as ordinary input (`stored: false`), as the inbox shows it, and, when its parent
// is not woken (`woken: false`: a stored notice, or a stop or a staged revert that blocked the wake), reported by
// SubagentJob as unwoken.
const report = (stored: boolean, woken = !stored) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID: parentID,
      inboxID: SessionMessage.ID.create(),
      item: {
        type: "synthetic",
        payload: {
          text: "<subagent>…</subagent>",
          metadata: {
            source: "subagent",
            childID,
            ...(stored && { [SessionNotice.KEY]: { producer: "subagent", key: "msg_report", kind: "event" } }),
          },
        },
        delivery: "steer",
      },
    })
    if (!woken) yield* PubSub.publish(unwoken, parentID)
  })

describe("PushWatcher", () => {
  it.live("notifies when a top-level session finishes a model turn or fails", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      yield* step(childID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: childID })
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID: parentID, reason: "user" })
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* step(parentID)
      const succeeded = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      const failed = yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "provider.rate-limit", message: "x", status: 429, retryAfterMs: 30_000 },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(boxes.map((box) => open(key, box))).toEqual([
        {
          v: 1,
          type: "turn",
          id: parentID,
          time: succeeded.created,
          sessionID: parentID,
          directory: "/tmp/push",
          title: "Fix the login bug",
          body: "Finished",
          data: {
            outcome: "succeeded",
            messageID,
            idleMessageID: SessionMessage.ID.fromEvent(succeeded.id),
            text: "Fixed the login bug.",
          },
        },
        {
          v: 1,
          type: "turn",
          id: parentID,
          time: failed.created,
          sessionID: parentID,
          directory: "/tmp/push",
          title: "Fix the login bug",
          body: "Failed",
          data: {
            outcome: "failed",
            idleMessageID: SessionMessage.ID.fromEvent(failed.id),
            error: { type: "provider.rate-limit", message: "x", status: 429, retryAfterMs: 30_000 },
          },
        },
      ])
    }),
  )

  // ACF: V2-17 departure. Upstream held the push for any active direct child, as if each one's report started another
  // turn. Under ACF only an admitted async subagent run of the session owes it a waking report (opencode-pr's
  // changes index, V2-17), so that is what holds it here.
  it.live("holds a finished turn while an owed subagent report can wake it, and counts the background work still running", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      active = new Set([parentID, childID])
      background = [owed]
      admitted = new Set([childID])
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "unknown", message: "x" },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      // A grandchild reports to the child, and a shell may never end, so neither holds the push.
      active = new Set([parentID, grandchildID])
      background = [{ kind: "shell", sessionID: parentID, shellID: "sh_1", command: "bun dev" }]
      admitted = new Set()
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(boxes.map((box) => open(key, box).data)).toMatchObject([
        { outcome: "failed", background: { subagent: 1 } },
        { outcome: "succeeded", background: { shell: 1, subagent: 1 } },
      ])
    }),
  )

  // ACF: V2-17. A direct child with no report owed to the session (one driven on its own: a scheduled prompt, an
  // API-created child, a Code Mode `agent()`) and a reserved, not yet admitted run never start another turn, so the
  // finished turn is sent at once. Its activity still counts as background work.
  it.live("sends a finished turn at once when no owed report can wake the session", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      active = new Set([parentID, childID])
      yield* step(parentID)
      const unowned = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      active = new Set([parentID])
      background = [owed]
      yield* step(parentID)
      const reserved = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(boxes.map((box) => open(key, box))).toMatchObject([
        {
          body: "Finished",
          data: { outcome: "succeeded", idleMessageID: SessionMessage.ID.fromEvent(unowned.id), background: { subagent: 1 } },
        },
        {
          body: "Finished",
          data: { outcome: "succeeded", idleMessageID: SessionMessage.ID.fromEvent(reserved.id), background: { subagent: 1 } },
        },
      ])
    }),
  )

  // ACF: V2-17. A held finished turn follows its owed report: a report that wakes the session is followed by its next
  // turn, whose end sends the push; a report that arrives as a stored notice (a stop made it passive) wakes nothing, so
  // the held turn is sent then.
  it.live("sends a held finished turn after the next turn, or once its owed report arrives passive", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      background = [owed]
      admitted = new Set([childID])
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      // The report is delivered and wakes the session: nothing is sent until that turn ends.
      background = []
      admitted = new Set()
      yield* report(false)
      yield* Effect.sleep("50 millis")
      expect(boxes).toHaveLength(0)
      yield* step(parentID)
      const next = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      background = [owed]
      admitted = new Set([childID])
      yield* step(parentID)
      const held = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* Effect.sleep("50 millis")
      expect(boxes).toHaveLength(1)
      background = []
      admitted = new Set()
      yield* report(true)
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      yield* Effect.sleep("50 millis")

      expect(boxes.map((box) => open(key, box))).toMatchObject([
        { body: "Finished", time: next.created, data: { idleMessageID: SessionMessage.ID.fromEvent(next.id) } },
        { body: "Finished", time: held.created, data: { idleMessageID: SessionMessage.ID.fromEvent(held.id) } },
      ])
      expect(boxes).toHaveLength(2)
    }),
  )

  // ACF: V2-17 (CR-03 re-check, the reviewer's reproduction). The owed report arrives passive while the session is in
  // an execution without a model step (a move, a revert, a manual compaction, a stop), which may still be listed as
  // active when its end is published. Nothing is sent while it runs; its end sends the held turn, once. Control: an
  // execution without a step that ends while the report is still owed sends nothing, and the report arriving passive
  // with the session idle then sends the held turn, once.
  it.live("sends a held finished turn when an execution without a model step ends after its report arrived passive", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const hold = Effect.gen(function* () {
        background = [owed]
        admitted = new Set([childID])
        yield* step(parentID)
        return yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      })
      const passive = Effect.gen(function* () {
        background = []
        admitted = new Set()
        yield* report(true)
      })

      for (const end of ["succeeded", "interrupted"] as const) {
        const before = boxes.length
        const turn = yield* hold
        active = new Set([parentID])
        yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
        yield* passive
        yield* Effect.sleep("50 millis")
        expect(boxes).toHaveLength(before)
        // The execution is still listed as active when its end is published.
        if (end === "succeeded") yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
        else yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID: parentID, reason: "user" })
        yield* waitUntil(Effect.sync(() => boxes.length === before + 1))
        active = new Set()
        expect(open(key, boxes[before]!)).toMatchObject({
          body: "Finished",
          time: turn.created,
          data: { idleMessageID: SessionMessage.ID.fromEvent(turn.id) },
        })
      }

      // Control: the report is still owed when the execution without a step ends.
      const turn = yield* hold
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* Effect.sleep("50 millis")
      expect(boxes).toHaveLength(2)
      yield* passive
      yield* waitUntil(Effect.sync(() => boxes.length === 3))
      yield* Effect.sleep("50 millis")
      expect(boxes).toHaveLength(3)
      expect(open(key, boxes[2]!)).toMatchObject({
        body: "Finished",
        time: turn.created,
        data: { idleMessageID: SessionMessage.ID.fromEvent(turn.id) },
      })
    }),
  )

  // ACF: V2-17 (CR-03 fourth re-check, the reviewer's ordering). A held turn is being sent (paused in its message read)
  // when a new prompt arrives and the session starts a new model step. The prompt's clear waits for the push being
  // sent, so a clear never precedes it; and once the new step has started, the earlier turn's push is dropped. The new
  // turn's own end still sends its Finished (the control): one Finished, for the new turn.
  it.live("drops a held turn's push being prepared when the session starts a new turn; the new turn's is sent", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      background = [owed]
      admitted = new Set([childID])
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* Effect.sleep("50 millis")
      expect(boxes).toHaveLength(0)

      gate = { reached: yield* Deferred.make<void>(), open: yield* Deferred.make<void>() }
      background = []
      admitted = new Set()
      yield* report(true)
      yield* Deferred.await(gate.reached).pipe(Effect.timeout("2 seconds"))
      const opened = gate.open
      gate = undefined
      // A new prompt, and the new turn's first model step, while the held turn's push is being prepared.
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: parentID,
        inboxID: SessionMessage.ID.create(),
        item: { type: "user", payload: { text: "Next" }, delivery: "steer" },
      })
      yield* step(parentID)
      yield* Effect.sleep("50 millis")
      yield* Deferred.succeed(opened, undefined)
      yield* Effect.sleep("50 millis")
      const next = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.some((box) => open(key, box).body === "Finished")))
      yield* Effect.sleep("50 millis")

      const items = boxes.map((box) => open(key, box))
      expect(items.filter((item) => item.body === "Finished")).toMatchObject([
        { time: next.created, data: { idleMessageID: SessionMessage.ID.fromEvent(next.id) } },
      ])
      // Nothing was sent for the held turn, so the prompt had nothing to clear: the new turn's push is the only one.
      expect(items.map((item) => item.type)).toEqual(["turn"])
    }),
  )

  // ACF: the same ordering with the new prompt alone, before any new step: the prompt is newer than the held turn, so
  // that turn's push is dropped before it is sent, and nothing stale is left for the prompt's clear.
  it.live("drops a held turn's push being prepared when a new prompt arrives", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      yield* phone()
      background = [owed]
      admitted = new Set([childID])
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      gate = { reached: yield* Deferred.make<void>(), open: yield* Deferred.make<void>() }
      background = []
      admitted = new Set()
      yield* report(true)
      yield* Deferred.await(gate.reached).pipe(Effect.timeout("2 seconds"))
      const opened = gate.open
      gate = undefined
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: parentID,
        inboxID: SessionMessage.ID.create(),
        item: { type: "user", payload: { text: "Next" }, delivery: "steer" },
      })
      yield* Effect.sleep("50 millis")
      yield* Deferred.succeed(opened, undefined)
      yield* Effect.sleep("100 millis")
      expect(boxes).toHaveLength(0)
    }),
  )

  // ACF: V2-17 (CR-03 sender re-check, the reviewer's ordering). A slow sender write for another notification holds up
  // the end of the root's turn before the watcher has handled it; a new prompt is handled first and clears nothing;
  // then the turn's end would hold its push for the owed report, which later arrives passive. The turn is older than
  // the prompt, so its push is never held or sent. Control: the ordinary held turn (above) is still sent.
  it.live("never holds or sends a turn's push older than a prompt handled before it", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      background = [owed]
      admitted = new Set([childID])
      // A permission a subagent asks for: its send's record write is held.
      const writing = { key: "push:sent:per_slow", reached: yield* Deferred.make<void>(), open: yield* Deferred.make<void>() }
      slow = writing
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_slow"),
        sessionID: childID,
        action: "bash",
        resources: ["git push"],
      })
      yield* Deferred.await(writing.reached).pipe(Effect.timeout("2 seconds"))
      // The root's turn ends, then a new prompt arrives, while that write is held.
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: parentID,
        inboxID: SessionMessage.ID.create(),
        item: { type: "user", payload: { text: "Next" }, delivery: "steer" },
      })
      yield* Effect.sleep("50 millis")
      yield* Deferred.succeed(writing.open, undefined)
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      yield* Effect.sleep("50 millis")
      // The owed report arrives passive.
      background = []
      admitted = new Set()
      yield* report(true)
      yield* Effect.sleep("100 millis")
      expect(boxes.map((box) => open(key, box).type)).toEqual(["permission"])
    }),
  )

  it.live("asks for questions and permissions, also from subagents, under the top-level session", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const form = (id: string, sessionID: string, kind: string): Form.Info => ({
        id: Form.ID.make(id),
        sessionID,
        title: "Questions",
        metadata: { kind, tool: { messageID: "msg_1", id: "call_1" } },
        fields: [
          {
            key: "q0",
            title: "Database",
            description: "Which database?",
            type: "string",
            options: [
              { value: "Postgres", label: "Postgres", description: "The production database" },
              { value: "sqlite", label: "SQLite" },
            ],
            custom: true,
          },
          { key: "q1", title: "Seed", type: "boolean" },
        ],
      })

      yield* bus.publish(Form.Event.Created, { form: form("frm_other", childID, "elicitation") })
      yield* bus.publish(Form.Event.Created, { form: form("frm_global", "global", "question") })
      const created = yield* bus.publish(Form.Event.Created, { form: form("frm_1", grandchildID, "question") })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      const asked = yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: childID,
        action: "bash",
        resources: ["git push"],
        save: ["git push *"],
        source: { type: "tool", messageID: "msg_2", id: "call_2" },
        message: "Pushes to main",
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(boxes.map((box) => open(key, box))).toEqual([
        {
          v: 1,
          type: "form",
          id: "frm_1",
          time: created.created,
          sessionID: parentID,
          directory: "/tmp/push",
          attention: true,
          title: "Fix the login bug",
          body: "Which database?",
          data: {
            formID: "frm_1",
            replySessionID: grandchildID,
            kind: "question",
            fieldCount: 2,
            source: { type: "tool", messageID: "msg_1", id: "call_1" },
            fields: [
              {
                key: "q0",
                type: "string",
                title: "Database",
                description: "Which database?",
                custom: true,
                options: [
                  { label: "Postgres", description: "The production database" },
                  { label: "SQLite", value: "sqlite" },
                ],
              },
            ],
          },
        },
        {
          v: 1,
          type: "permission",
          id: "per_1",
          time: asked.created,
          sessionID: parentID,
          directory: "/tmp/push",
          attention: true,
          title: "Fix the login bug",
          body: "Needs permission: bash",
          data: {
            requestID: "per_1",
            replySessionID: childID,
            action: "bash",
            resources: ["git push"],
            save: ["git push *"],
            decisions: ["once", "always", "reject"],
            message: "Pushes to main",
            source: { type: "tool", messageID: "msg_2", id: "call_2" },
          },
        },
      ])
    }),
  )
  it.live("clears a notification once it is answered, interrupted or followed by a new prompt", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const cleared = () => boxes.filter((_, index) => silent[index] === true).map((box) => open(key, box))
      const ask = (id: string) =>
        bus.publish(Permission.Event.Asked, {
          id: Permission.ID.make(id),
          sessionID: childID,
          action: "bash",
          resources: ["git push"],
        })
      const prompt = (type: "user" | "synthetic") =>
        bus.publish(SessionEvent.InboxEnqueued, {
          sessionID: parentID,
          inboxID: SessionMessage.ID.create(),
          item: { type, payload: { text: "Next" }, delivery: "steer" },
        })

      // Nothing was sent for these, so nothing is cleared.
      yield* bus.publish(Permission.Event.Replied, {
        sessionID: childID,
        requestID: Permission.ID.make("per_unknown"),
        reply: "once",
      })
      yield* prompt("user")

      yield* ask("per_1")
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      // Nothing to save, so "always" isn't offered.
      expect(open(key, boxes[0]!).data.decisions).toEqual(["once", "reject"])
      const replied = yield* bus.publish(Permission.Event.Replied, {
        sessionID: childID,
        requestID: Permission.ID.make("per_1"),
        reply: "once",
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      yield* bus.publish(Form.Event.Created, {
        form: {
          id: Form.ID.make("frm_1"),
          sessionID: childID,
          title: "Questions",
          metadata: { kind: "question" },
          fields: [{ key: "q0", title: "Database", type: "string", custom: true }],
        },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))
      // A form with one field can be answered from the notification.
      expect(open(key, boxes[2]!).data).toEqual({
        formID: "frm_1",
        replySessionID: childID,
        kind: "question",
        fieldCount: 1,
        inlineReply: true,
        fields: [{ key: "q0", type: "string", title: "Database", custom: true }],
      })
      const cancelled = yield* bus.publish(Form.Event.Cancelled, { id: Form.ID.make("frm_1"), sessionID: childID })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))

      // An interrupted request gets no reply.
      yield* ask("per_2")
      yield* waitUntil(Effect.sync(() => boxes.length === 5))
      const interrupted = yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID: childID, reason: "user" })
      yield* waitUntil(Effect.sync(() => boxes.length === 6))

      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 7))
      yield* prompt("synthetic")
      const prompted = yield* prompt("user")
      yield* waitUntil(Effect.sync(() => boxes.length === 8))

      // Archiving or deleting the session removes whatever is still showing for it.
      for (const gone of [SessionEvent.Archived, SessionEvent.Deleted]) {
        const before = boxes.length
        yield* ask("per_3")
        yield* step(parentID)
        yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
        yield* waitUntil(Effect.sync(() => boxes.length === before + 2))
        yield* bus.publish(gone, { sessionID: parentID })
        yield* waitUntil(Effect.sync(() => boxes.length === before + 4))
        expect(
          cleared()
            .slice(-2)
            .map((item) => item.ids[0])
            .sort(),
        ).toEqual([parentID, "per_3"].sort())
      }

      expect(silent.slice(0, 8)).toEqual([undefined, true, undefined, true, undefined, true, undefined, true])
      expect(cleared().slice(0, 4)).toEqual([
        { v: 1, type: "clear", ids: ["per_1"], time: replied.created },
        { v: 1, type: "clear", ids: ["frm_1"], time: cancelled.created },
        { v: 1, type: "clear", ids: ["per_2"], time: interrupted.created },
        { v: 1, type: "clear", ids: [parentID], time: prompted.created },
      ])
    }),
  )

  it.live("clears a finished turn once it is viewed, but not by a view reported as the turn ends", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: parentID,
        action: "bash",
        resources: ["git push"],
      })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "unknown", message: "x" },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_2"),
        sessionID: parentID,
        action: "bash",
        resources: ["git push"],
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))

      // The session was open when the turn ended, so nobody has necessarily seen it.
      yield* bus.publish(SessionEvent.Viewed, { sessionID: parentID, idle: Date.now() })
      yield* bus.publish(Permission.Event.Replied, {
        sessionID: parentID,
        requestID: Permission.ID.make("per_2"),
        reply: "once",
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 5))
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_3"),
        sessionID: parentID,
        action: "bash",
        resources: ["git push"],
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 6))
      yield* bus.publish(SessionEvent.Viewed, { sessionID: parentID, idle: Date.now() - 60_000 })
      yield* waitUntil(Effect.sync(() => boxes.length === 7))

      // A view never clears a pending permission: only its answer does.
      expect(
        boxes
          .slice(3)
          .map((box) => open(key, box))
          .map((item) => [item.type, item.id ?? item.ids[0]]),
      ).toEqual([
        ["permission", "per_2"],
        ["clear", "per_2"],
        ["permission", "per_3"],
        ["clear", parentID],
      ])
    }),
  )
})
