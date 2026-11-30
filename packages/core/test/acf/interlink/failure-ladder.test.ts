// CP-ocp-103 2.7, 2.8 (ISC 517) with the retry ladder (CP-ocp-054 A1, acf-main-v2 071c871e3f), through the real
// session runner and a test model. The recipient's own configuration turns on persistent retry, as a daily home
// does. Interlink reads the record the ladder writes while it waits, and is told by the failure the ladder ends
// with; a vouched usage-limit wait reads as retrying and never as a failure.
//
// What stands in for production: the test model raises the provider errors, and a session retry hook registered in
// the recipient's own Location shortens the ladder's later waits to zero (its first wait to 3 s, so the record can be
// read while it waits). The hook changes only how long a proposed retry waits: the ladder still decides whether to
// retry, and stops at the ninth failure, as its own test does with the same hook (session-runner.test.ts).
import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer, Stream } from "effect"
import { AIError, HttpContext, RateLimitError, TransportError } from "@opencode/ai"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { testEffect } from "../../lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Noted.", "noted") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([
        Session.node,
        LocationServiceMap.node,
        AcfInterlink.node,
        Bus.node,
        Database.node,
        SubagentJob.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.llmClient.replace(llmLayer),
        AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true })),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) =>
              Effect.succeed({
                info: Model.Info.default(Provider.ID.make("test"), session.model?.id ?? Model.ID.make("parent")),
                variant: session.model?.variant,
              }),
            resolve: (session) =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: session.model?.id ?? "parent", provider: "test", route: OpenAIChat.route }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  ),
)

const PROMPT = "Summarize the open questions."
const model = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

// The runner's own outage fixture (session-runner.test.ts providerUnavailable) and its vouched limit (vouchedLimit).
const outage = () =>
  new AIError({
    reason: new TransportError({ message: "Provider unavailable", transport: "http", operation: "request" }),
  })
const vouched = (delay: number) =>
  new AIError({
    reason: new RateLimitError({
      message: "This request would exceed your account's rate limit. Please try again later.",
      retryAfterMs: delay,
      http: new HttpContext({
        url: "https://fixture.invalid/messages",
        status: 429,
        headers: { "x-opencode-retry": "limit", "retry-after-ms": String(delay), "x-should-retry": "true" },
      }),
    }),
  })

/** A project whose configuration turns Interlink and persistent retry on, as the daily home's does. */
const project = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  yield* Effect.promise(() =>
    Bun.write(
      path.join(tmp.path, "opencode.json"),
      JSON.stringify({
        experimental: { interlink: { enabled: true } },
        retry: { persistent: true, give_up_after: false },
        // A Principal-style agent that may use Interlink, so it can return a task (2.7).
        agents: {
          principal: {
            mode: "primary",
            model: "test/parent",
            permissions: [{ action: "interlink", resource: "*", effect: "allow" }],
          },
        },
      }),
    ),
  )
  return AbsolutePath.make(tmp.path)
})

const open = (directory: AbsolutePath, title: string) =>
  Session.Service.use((sessions) =>
    sessions.create({ location: { directory }, title, agent: Agent.ID.make("principal"), model }),
  )

/** A sends B a task, as the tool does after its checks. */
const task = (a: Session.Info, b: Session.Info) =>
  AcfInterlink.Service.use((service) =>
    service.deliver({
      kind: "task",
      sender: {
        sessionID: a.id,
        messageID: SessionMessage.ID.create(),
        callID: `call_${b.id}`,
        identity: InterlinkIdentity.stored(a),
      },
      recipient: b.id,
      prompt: PROMPT,
    }),
  )

/** The recipient Location's own hook: the first proposed wait is 3 s, every later one 0. Held for the test. */
const shorten = (session: Session.Info) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const context = yield* Layer.build(locations.get(LocationServiceMap.canonical(session.location)))
    yield* Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "retry", (event) =>
        Effect.sync(() => {
          if (event.decision.retry) event.decision = { retry: true, delay: event.attempt === 2 ? 3_000 : 0 }
        }),
      )
    }).pipe(Effect.provide(context))
  })

/** Every retry the runner schedules and every failed execution, with the requests the model had seen by then. */
const record = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const llm = yield* TestLLM.Test
  const retries: { sessionID: Session.ID; message: SessionMessage.ID; attempt: number; at: number }[] = []
  const failed: { sessionID: Session.ID; requests: number }[] = []
  yield* bus.subscribe(SessionEvent.RetryScheduled).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() =>
        retries.push({
          sessionID: event.data.sessionID,
          message: event.data.assistantMessageID,
          attempt: event.data.attempt,
          at: event.data.at,
        }),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* bus.subscribe(SessionEvent.Execution.Failed).pipe(
    Stream.runForEach((event) =>
      llm
        .requests()
        .pipe(Effect.map((requests) => failed.push({ sessionID: event.data.sessionID, requests: requests.length }))),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  return { retries, failed }
})

const until = <R>(check: Effect.Effect<boolean, never, R>, label: string | (() => string), millis = 20_000) =>
  Effect.gen(function* () {
    const end = Date.now() + millis
    while (!(yield* check)) {
      if (Date.now() > end)
        return yield* Effect.die(`Timed out waiting for ${typeof label === "string" ? label : label()}`)
      yield* Effect.sleep("20 millis")
    }
  })

const rows = Effect.gen(function* () {
  const { db } = yield* Database.Service
  return yield* db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)
})
const notices = (recipient: Session.ID) =>
  rows.pipe(
    Effect.map((all) =>
      all.filter((item) => item.kind === "notice" && item.notice === "failed" && item.recipient_session === recipient),
    ),
  )

describe("the failure notice with the retry ladder (2.7, 2.8; CP-ocp-054 A1)", () => {
  it.live("a recipient whose outage ladder runs out tells its task's sender; the record read is the ladder's", () =>
    Effect.gen(function* () {
      const directory = yield* project
      const a = yield* open(directory, "Sender")
      const b = yield* open(directory, "Recipient")
      yield* shorten(b)
      const llm = yield* TestLLM.Test
      // Every request carrying the task fails; the sender's own turn later is answered.
      yield* llm.serve((request) =>
        JSON.stringify(request).includes(PROMPT) ? Stream.fail(outage()) : TestLLM.text("Noted.", "noted"),
      )
      const { retries, failed } = yield* record
      const service = yield* AcfInterlink.Service
      const lanes = (sessionID: Session.ID) =>
        retries
          .filter((item) => item.sessionID === sessionID)
          .reduce<
            Record<string, number[]>
          >((all, item) => ({ ...all, [item.message]: [...(all[item.message] ?? []), item.attempt] }), {})

      const sent = yield* task(a, b)
      expect(sent.started).toBe(true)
      yield* until(
        Effect.sync(() => retries.length > 0),
        "the first scheduled retry",
      )
      // While the ladder waits, Interlink reads the record it wrote: the same attempt, next time and error.
      const waiting = yield* service.retrying(b.id)
      expect(waiting).toMatchObject({ attempt: 2, error: { message: "Provider unavailable" } })
      expect(retries.some((item) => item.attempt === 2 && item.at === waiting!.at)).toBe(true)
      expect(waiting!.at - Date.now()).toBeGreaterThan(1_000)
      expect(
        InterlinkText.receipt.retrying(waiting!.attempt, waiting!.at, InterlinkText.providerError(waiting!.error)),
      ).toContain("(attempt 2, next try at")
      expect(yield* service.failure(b.id)).toBeUndefined()
      expect(yield* notices(a.id)).toEqual([])

      // The ladder: eight retries, then the ninth failure ends the turn; the tenth response is never asked for.
      yield* until(
        Effect.sync(() => failed.some((item) => item.sessionID === b.id)),
        () => `the recipient's failed execution; scheduled: ${JSON.stringify(lanes(b.id))}`,
      )
      // The turn's own lane is the ladder: eight retries, attempts 2 to 9 (another lane, such as the title, may retry
      // the same request beside it).
      expect(Object.values(lanes(b.id))).toContainEqual([2, 3, 4, 5, 6, 7, 8, 9])
      expect(failed.filter((item) => item.sessionID === b.id)).toHaveLength(1)

      // Interlink is told by that failure: one notice to the task's sender, naming the task; the task stays open.
      yield* until(notices(a.id).pipe(Effect.map((found) => found.length > 0)), "the failure notice")
      expect(yield* notices(a.id)).toMatchObject([{ task: sent.id }])
      expect((yield* rows).find((item) => item.id === sent.id)).toMatchObject({ state: "open" })
      expect(yield* service.failure(b.id)).toMatchObject({ message: "Provider unavailable" })
      expect(yield* service.retrying(b.id)).toBeUndefined()

      // The notice wakes the sender, whose turn reads it; the recipient asked for nothing more.
      yield* until(
        llm
          .requests()
          .pipe(Effect.map((all) => all.some((request) => JSON.stringify(request).includes("ended with an error")))),
        "the sender's turn reading the notice",
      )
      yield* Session.Service.use((sessions) => sessions.wait(a.id))
      const asked = (yield* llm.requests()).map((request) => JSON.stringify(request))
      const reading = asked.find((request) => request.includes("ended with an error"))
      expect(reading).toContain("Provider unavailable")
      expect(reading).toContain(sent.id)
      expect(failed.filter((item) => item.sessionID === b.id)).toHaveLength(1)
      expect(yield* notices(a.id)).toHaveLength(1)
    }),
  )

  it.live("a vouched usage-limit wait reads as retrying and never as a failure", () =>
    Effect.gen(function* () {
      const directory = yield* project
      const a = yield* open(directory, "Sender")
      const b = yield* open(directory, "Recipient")
      const llm = yield* TestLLM.Test
      yield* llm.serve((request) =>
        JSON.stringify(request).includes(PROMPT) ? Stream.fail(vouched(7_200_000)) : TestLLM.text("Noted.", "noted"),
      )
      const { retries, failed } = yield* record
      const service = yield* AcfInterlink.Service

      const sent = yield* task(a, b)
      yield* until(
        Effect.sync(() => retries.length > 0),
        "the vouched wait",
      )
      const waiting = yield* service.retrying(b.id)
      expect(waiting).toMatchObject({ attempt: 2, at: retries[0]!.at, error: { status: 429 } })
      expect(waiting!.at - Date.now()).toBeGreaterThan(7_000_000)
      expect(yield* service.failure(b.id)).toBeUndefined()

      // Stopping the wait is the user's Stop, not a failure: the held task closes as stopped and its sender is told so
      // (2.8); no failure notice is decided, and the model is not asked again.
      const sessions = yield* Session.Service
      const asked = (yield* llm.requests()).length
      yield* SubagentJob.Service.use((jobs) => jobs.stop(b.id, { resume: false }))
      yield* sessions.wait(b.id)
      yield* until(
        rows.pipe(Effect.map((all) => all.find((item) => item.id === sent.id)?.state === "stopped")),
        "the stopped task",
      )
      yield* Effect.sleep("200 millis")
      expect(failed).toEqual([])
      expect(yield* notices(a.id)).toEqual([])
      expect(yield* service.failure(b.id)).toBeUndefined()
      expect(
        (yield* rows)
          .filter((item) => item.kind === "notice" && item.recipient_session === a.id)
          .map((item) => item.notice),
      ).toEqual(["stopped"])
      // Nothing that carries the task is asked again (the sender's own turn, which reads the stopped notice, is).
      expect(
        (yield* llm.requests()).slice(asked).filter((request) => JSON.stringify(request).includes(PROMPT)),
      ).toEqual([])
    }),
  )
})
