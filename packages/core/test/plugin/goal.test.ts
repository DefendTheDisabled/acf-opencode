import { describe, expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import path from "node:path"
import { AIError, InvalidRequestError, LanguageModel, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Goal } from "@opencode/schema/goal"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Event } from "@opencode/schema/event"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionNotice } from "@opencode/core/session/notice"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Working on it", "work") })
// The serving model's user notice setting. Unset means the ACF default, "refuse" (CP-ocp-108).
const setting: { requestOnly?: "allow" | "refuse" } = {}
const nodes = LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node, Bus.node, Database.node, Global.node])
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(nodes, [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.llmClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.sync(() => ({
              ...SessionRunnerModel.resolved(
                LanguageModel.make({ id: "goal", provider: "test", route: OpenAIChat.route }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
              notices: setting.requestOnly === undefined ? undefined : { requestOnly: setting.requestOnly },
            })),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("goal"), providerID: Provider.ID.make("test") })

describe("goal plugin", () => {
  it.live("keeps working in one execution until the reviewer finds the goal met", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const verdicts = reviewer(
        '{"verdict":"continue","reason":"The parser test still fails.","next_step":"Fix the date parser."}',
        '```json\n{"verdict":"done","reason":"All 12 tests pass."}\n```',
      )
      yield* serve(verdicts.respond)

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "  Make the test suite pass  " })
      yield* sessions.wait(session.id)

      expect(verdicts.asked()).toBe(2)
      expect(yield* goal(session.id)).toMatchObject({
        objective: "Make the test suite pass",
        status: "complete",
        reason: "All 12 tests pass.",
        rounds: 1,
      })
      const messages = yield* sessions.messages({ sessionID: session.id, order: "asc" })
      // The kickoff is a notice, so timelines show the objective rather than the whole template.
      expect(messages.filter((message) => message.type === "user")).toEqual([])
      const notices = messages.filter((message) => message.type === "synthetic")
      expect(notices).toMatchObject([
        { metadata: { source: "goal", goalID: expect.any(String) } },
        { metadata: { source: "goal", goalID: expect.any(String) } },
      ])
      // Only the kickoff has a description, so timelines show it and hide the continuation.
      expect(notices.map((message) => message.type === "synthetic" && message.description)).toEqual([
        "Goal: Make the test suite pass",
        undefined,
      ])
      expect(notices[0]?.type === "synthetic" && notices[0].text).toContain(
        "<untrusted_objective>\nMake the test suite pass\n</untrusted_objective>",
      )
      expect(notices[1]?.type === "synthetic" && notices[1].text).toContain(
        "The parser test still fails.\nNext step: Fix the date parser.",
      )
      // Continuations run inside the same execution, so the Session went idle once.
      expect(messages.filter((message) => message.type === "idle")).toMatchObject([{ outcome: "succeeded" }])
    }),
  )

  for (const scenario of [
    {
      // The first round with this reason made progress; the three repeats after it did not.
      name: "the reviewer keeps giving the same reason, even with tool calls",
      tools: true,
      reasons: Array<string>(4).fill("The flaky test still fails."),
    },
    {
      name: "rounds keep passing without tool calls",
      tools: false,
      reasons: ["Two tests fail.", "One test fails.", "The lint step fails."],
    },
  ])
    it.live(`pauses when ${scenario.name}`, () =>
      Effect.gen(function* () {
        const session = yield* project()
        const sessions = yield* Session.Service
        const verdicts = reviewer(
          ...scenario.reasons.map((reason) => JSON.stringify({ verdict: "continue", reason })),
          '{"verdict":"done","reason":"Unreachable."}',
        )
        yield* serve(scenario.tools ? withTools(verdicts) : verdicts.respond)

        yield* sessions.command({ sessionID: session.id, command: "goal", text: "Fix the flaky test" })
        yield* sessions.wait(session.id)

        // The third stalled round in a row pauses instead of sending another continuation.
        expect(verdicts.asked()).toBe(scenario.reasons.length)
        expect(yield* goal(session.id)).toMatchObject({
          status: "paused",
          reason: `Not making progress: ${scenario.reasons.at(-1)}`,
          rounds: scenario.reasons.length - 1,
        })
      }),
    )

  it.live("keeps going while each round calls tools and finds a new reason", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const verdicts = reviewer(
        '{"verdict":"continue","reason":"Two tests fail."}',
        '{"verdict":"continue","reason":"One test fails."}',
        '{"verdict":"continue","reason":"The lint step fails."}',
        '{"verdict":"done","reason":"Everything passes."}',
      )
      yield* serve(withTools(verdicts))

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make CI green" })
      yield* sessions.wait(session.id)

      expect(verdicts.asked()).toBe(4)
      expect(yield* goal(session.id)).toMatchObject({ status: "complete", rounds: 3, stalls: 0 })
    }),
  )

  it.live("pauses when the reviewer gives no usable verdict twice", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const verdicts = reviewer("Looks good to me.", "I think so.")
      yield* serve(verdicts.respond)

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Ship it" })
      yield* sessions.wait(session.id)

      expect(verdicts.asked()).toBe(2)
      expect(yield* goal(session.id)).toMatchObject({
        status: "paused",
        reason: "The goal reviewer gave no usable verdict",
      })
    }),
  )

  it.live("waits for a background subagent instead of judging", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const jobs = yield* Job.Service
      const child = yield* sessions.create({ parentID: session.id, title: "Explore", agent: Agent.ID.make("build") })
      const done = yield* Deferred.make<string>()
      yield* jobs.start({
        id: child.id,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: session.id,
          childSessionID: child.id,
          agent: "explore",
          description: "Explore",
        },
        run: Deferred.await(done),
      })
      yield* jobs.background(child.id)
      const verdicts = reviewer('{"verdict":"done","reason":"The report is written."}')
      yield* serve(verdicts.respond)

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Write the report" })
      yield* sessions.wait(session.id)
      expect(verdicts.asked()).toBe(0)
      expect(yield* goal(session.id)).toMatchObject({ status: "active", rounds: 0 })

      // The subagent's notice wakes the Session, and the reviewer runs once nothing is outstanding.
      yield* Deferred.succeed(done, "Found everything")
      yield* jobs.wait({ id: child.id })
      yield* sessions.synthetic({ sessionID: session.id, text: "Subagent finished" })
      yield* sessions.wait(session.id)
      expect(verdicts.asked()).toBe(1)
      expect(yield* goal(session.id)).toMatchObject({ status: "complete" })
    }),
  )

  it.live("does not wait on work a descendant owns, since only the descendant is woken", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const jobs = yield* Job.Service
      const child = yield* sessions.create({ parentID: session.id, title: "Explore", agent: Agent.ID.make("build") })
      const grandchild = yield* sessions.create({ parentID: child.id, title: "Dig", agent: Agent.ID.make("build") })
      yield* jobs.start({
        id: grandchild.id,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: child.id,
          childSessionID: grandchild.id,
          agent: "explore",
          description: "Dig",
        },
        run: Effect.never,
      })
      yield* jobs.background(grandchild.id)
      yield* jobs.start({
        id: "child-shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: child.id, shellID: "child-shell", command: "bun run build" },
        run: Effect.never,
      })
      yield* jobs.background("child-shell")
      const prompts: string[] = []
      const verdicts = reviewer(
        '{"verdict":"wait","reason":"bun run build is still running."}',
        '{"verdict":"done","reason":"The report is written."}',
      )
      yield* serve((request) => {
        if (isReview(request)) prompts.push(JSON.stringify(request.messages.at(-1)))
        return verdicts.respond(request)
      })

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Write the report" })
      yield* sessions.wait(session.id)

      // The grandchild reports to the child, so the reviewer runs. With none of the Session's own shells running,
      // "wait" is not offered and counts as an unusable answer.
      expect(verdicts.asked()).toBe(2)
      expect(prompts[0]).toContain("No background shells are running.")
      expect(yield* goal(session.id)).toMatchObject({ status: "complete", reason: "The report is written." })
    }),
  )

  it.live("drops the reviewer's verdict when the goal is paused while it runs", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const judging = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* serve((request) =>
        isReview(request)
          ? Stream.fromEffect(Deferred.succeed(judging, undefined).pipe(Effect.andThen(Deferred.await(release)))).pipe(
              Stream.flatMap(() =>
                Stream.fromIterable(TestLLM.text('{"verdict":"continue","reason":"More to do."}', "review")),
              ),
            )
          : TestLLM.text("Working on it", "work"),
      )

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Rename the module" })
      yield* Deferred.await(judging)
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "pause" })
      yield* Deferred.succeed(release, undefined)
      yield* sessions.wait(session.id)

      expect(yield* goal(session.id)).toMatchObject({ status: "paused", reason: "Paused by the user", rounds: 0 })
      expect(
        (yield* sessions.messages({ sessionID: session.id, order: "asc" })).flatMap((message) =>
          message.type === "synthetic" ? [message.description] : [],
        ),
      ).toEqual(["Goal: Rename the module"])
    }),
  )

  it.live(
    "with request-only opted in, reminds the model of the goal after a compaction until a continuation restates it",
    () =>
      Effect.gen(function* () {
        yield* optIn
        const session = yield* project()
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        const summarize = (request: LLMRequest) => JSON.stringify(request.messages.at(-1)).includes("summar")
        yield* serve((request) =>
          summarize(request)
            ? TestLLM.text("## Objective\n- Make CI green", "summary")
            : TestLLM.text("On it.", "work"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Look at the failing CI job" })
        yield* sessions.wait(session.id)
        yield* setGoal(session.id, {
          id: "goal-compacted",
          objective: "Make CI green",
          status: "active",
          rounds: 2,
          maxRounds: 50,
          boot: "an-earlier-process",
          updatedAt: 0,
        })

        yield* sessions.compact({ sessionID: session.id })
        yield* sessions.wait(session.id)

        const before = (yield* llm.requests()).length
        yield* sessions.prompt({ sessionID: session.id, text: "Carry on" })
        yield* sessions.wait(session.id)
        const next = (yield* llm.requests()).slice(before).find((request) => !summarize(request) && !isReview(request))
        expect(JSON.stringify(next?.messages)).toContain("A goal is active for this session. Keep working toward it.")
        // ACF: upstream v2.4.3's placement (#65788), right after the compaction summary. With nothing between the
        // summary and the prompt this matches B's placement too; "keeps the reminder in place ..." tells them apart.
        // It is not saved to the Session.
        const messages = next?.messages ?? []
        expect(messages.findIndex((message) => JSON.stringify(message).includes("Keep working toward it."))).toBe(1)
        expect(JSON.stringify(messages[0])).toContain("Make CI green")
        expect(JSON.stringify(messages.at(-1))).toContain("Carry on")
        expect(
          (yield* sessions.messages({ sessionID: session.id, order: "asc" })).some(
            (message) => message.type === "synthetic" && message.text.includes("Keep working toward it."),
          ),
        ).toBe(false)
      }),
  )

  // CP-ocp-108: with no setting the model refuses request-only content, so the reminder is stored as a notice. It is
  // absent from the request being prepared, starts no request of its own, and is read once from the next request on.
  // A second compaction hides it again, and a later preparation stores a new copy under its own key.
  it.live("by default stores the goal reminder after a compaction and reads it from the next request", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const summarize = (request: LLMRequest) => JSON.stringify(request.messages.at(-1)).includes("summar")
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db
      const writers = new Array<{ plugin_id: string; source: string } | undefined>()
      const enqueues = new Array<Event.Payload<typeof SessionEvent.InboxEnqueued>["data"]>()
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.gen(function* () {
            if (event.type !== SessionEvent.InboxEnqueued.type) return
            const { inboxID, sessionID, item } = (event as Event.Payload<typeof SessionEvent.InboxEnqueued>).data
            if (sessionID !== session.id || item.type !== "synthetic") return
            if (SessionNotice.marker(item.payload.metadata)?.producer !== GoalPlugin.Plugin.id) return
            enqueues.push({ inboxID, sessionID, item })
            const exists = yield* db.get(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`)
            // Observe while still pending: ordinary delivery deletes the writer record with the inbox row.
            const writer = exists
              ? yield* db.get<{ plugin_id: string; source: string }>(
                  sql`SELECT plugin_id, source FROM _acf_notice_writer WHERE inbox_id = ${inboxID}`,
                )
              : undefined
            writers.push(writer)
          }).pipe(Effect.orDie),
        ),
        (unsubscribe) => unsubscribe,
      )
      yield* serve((request) =>
        summarize(request) ? TestLLM.text("## Objective\n- Make CI green", "summary") : TestLLM.text("On it.", "work"),
      )
      const reminders = (request: LLMRequest | undefined) =>
        JSON.stringify(request?.messages ?? []).split("Keep working toward it.").length - 1
      // Each prompt's own model requests, excluding compaction summaries and goal reviews.
      const turn = Effect.fnUntraced(function* (text: string) {
        const before = (yield* llm.requests()).length
        yield* sessions.prompt({ sessionID: session.id, text })
        yield* sessions.wait(session.id)
        return (yield* llm.requests()).slice(before).filter((request) => !summarize(request) && !isReview(request))
      })
      const stored = sessions.messages({ sessionID: session.id, order: "asc" }).pipe(
        Effect.map((messages) =>
          messages.flatMap((message) => {
            if (message.type !== "synthetic") return []
            const marker = SessionNotice.marker(message.metadata)
            return marker?.producer === "opencode.goal" ? [{ marker, text: message.text }] : []
          }),
        ),
      )
      const active: Goal.State = {
        id: "goal-compacted",
        objective: "Make CI green",
        status: "active",
        rounds: 2,
        maxRounds: 50,
        boot: "an-earlier-process",
        updatedAt: 0,
      }
      yield* turn("Look at the failing CI job")
      yield* setGoal(session.id, active)
      yield* sessions.compact({ sessionID: session.id })
      yield* sessions.wait(session.id)

      const carry = yield* turn("Carry on")
      expect(carry).toHaveLength(1)
      expect(reminders(carry[0])).toBe(0)
      const next = yield* turn("Next")
      expect(next).toHaveLength(1)
      expect(reminders(next[0])).toBe(1)
      const first = yield* stored
      expect(first).toHaveLength(1)
      expect(first[0]?.marker).toMatchObject({
        producer: "opencode.goal",
        key: expect.stringMatching(/^reminder:goal-compacted:/),
        kind: "event",
      })
      expect(first[0]?.text).toContain("<untrusted_objective>\nMake CI green\n</untrusted_objective>")

      // The reviewer paused the goal; re-arm it, then compact again in the same round.
      yield* setGoal(session.id, { ...active, updatedAt: 1 })
      yield* sessions.compact({ sessionID: session.id })
      yield* sessions.wait(session.id)
      expect(reminders((yield* turn("Again"))[0])).toBe(0)
      expect(reminders((yield* turn("Once more"))[0])).toBe(1)
      const both = yield* stored
      expect(both).toHaveLength(2)
      expect(new Set(both.map((item) => item.marker.key)).size).toBe(2)
      // Compare the actual Goal requests across builds. Only fixture-generated names in receipts are pinned; the
      // request body itself only pins fixture paths embedded in instructions and the shell tool description.
      const bodies = yield* Effect.forEach([...carry, ...next], (request) =>
        compileRequest(request).pipe(Effect.map((x) => x.body)),
      )
      const full = yield* sessions.messages({ sessionID: session.id, order: "asc" })
      const relativeName = (name: string) => JSON.stringify(name).slice(1, -1)
      const temporary = relativeName(session.location.directory)
      const work = relativeName((yield* Global.Service).tmp)
      const digest = (bytes: string) => ({
        bytes: Buffer.byteLength(bytes),
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      })
      expect(enqueues).toHaveLength(2)
      const receipts = enqueues.map((event, index) => {
        const row = full.find((message) => message.id === event.inboxID)
        if (row?.type !== "synthetic" || event.item.type !== "synthetic") throw new Error("Goal notice was not stored")
        expect(row.metadata).toEqual(event.item.payload.metadata)
        const prefix = "reminder:goal-compacted:"
        const marker = SessionNotice.marker(row.metadata)!
        expect(marker.key.startsWith(prefix)).toBe(true)
        const response = marker.key.slice(prefix.length)
        expect(full.some((message) => message.type === "assistant" && message.id === response)).toBe(true)
        const stable = (value: unknown) =>
          JSON.stringify(value)
            .replaceAll(relativeName(event.inboxID), `fixture-notice-${index}`)
            .replaceAll(relativeName(session.id), "fixture-session")
            .replaceAll(relativeName(response), `fixture-response-${index}`)
        return { enqueue: digest(stable(event)), row: digest(stable({ ...row, time: { ...row.time, created: 0 } })) }
      })
      const wires = bodies.map((body) =>
        JSON.stringify(body).replaceAll(temporary, "fixture-location").replaceAll(work, "fixture-work"),
      )
      const dir = process.env.CP124_PARITY_DIR
      if (dir)
        yield* Effect.promise(() =>
          Bun.write(path.join(dir, "goal.json"), JSON.stringify({ wires, location: session.location.directory })),
        )
      console.log(`CP124 parity ${JSON.stringify({ mode: "goal", bodies: wires.map(digest), receipts })}`)
      expect(writers).toEqual(
        Array.from({ length: 2 }, () => ({ plugin_id: "opencode.goal", source: "builtin:opencode.goal" })),
      )
    }),
  )

  it.live("CP124 the built-in Plan plugin's unmarked reminder does not initialize the writer table", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: session.id, text: "Read and plan" })
      yield* sessions.wait(session.id)
      yield* Bus.Service.use((bus) =>
        bus.publish(SessionEvent.AgentSelected, {
          sessionID: session.id,
          agent: Agent.ID.make("plan"),
          previous: Agent.ID.make("build"),
        }),
      )
      const waiting = (yield* eventually(sessions.inbox(session.id), (items) =>
        items.some((item) => item.type === "synthetic" && item.payload.text.includes("You are in Plan mode")),
      )).find((item) => item.type === "synthetic" && item.payload.text.includes("You are in Plan mode"))
      expect(waiting?.type).toBe("synthetic")
      if (waiting?.type !== "synthetic") throw new Error("Missing Plan reminder")
      expect(SessionNotice.marker(waiting.payload.metadata)).toBeUndefined()
      const db = (yield* Database.Service).db
      expect(yield* db.get(sql`SELECT name FROM sqlite_master WHERE name = '_acf_notice_writer'`)).toBeUndefined()
    }),
  )

  it.live("Part2 pauses a managed goal on reviewer overflow without ever queuing compaction", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      // Stored ownership with unknown historical provenance is managed even while the owner is absent.
      // Seed through the real projector; a different Location's runtime registration would be irrelevant here.
      yield* (yield* Bus.Service).publish(AcfContextEvent.Enrolled, {
        sessionID: session.id,
        owner: "icm",
        api: 1,
        template: null,
      })
      const reviews = { count: 0 }
      yield* serve((request) => {
        if (!isReview(request)) return TestLLM.text("Working on it", "work")
        reviews.count++
        return overflow()
      })
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make CI green" })
      yield* sessions.wait(session.id)
      expect(reviews.count).toBe(1)
      expect(yield* goal(session.id)).toMatchObject({
        status: "paused",
        reason: expect.stringContaining("native compaction is disabled"),
      })
      expect(
        (yield* sessions.messages({ sessionID: session.id, order: "asc" })).filter((row) => row.type === "compaction"),
      ).toEqual([])
    }),
  )

  it.live("keeps the reminder in place after a compaction so each step extends the request before it", () =>
    Effect.gen(function* () {
      // ACF: the request-only reminder this placement is for is an opt-in here (CP-ocp-108); by default it is a
      // stored notice (next test). Under B's placement, before the final prompt, each step's reminder moved and the
      // prefix check below failed.
      yield* optIn
      const session = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const summarize = (request: LLMRequest) => JSON.stringify(request.messages.at(-1)).includes("summar")
      const calls = { remaining: 0 }
      yield* serve((request) => {
        if (summarize(request)) return TestLLM.text("## Objective\n- Make CI green", "summary")
        if (isReview(request)) return TestLLM.text('{"verdict":"paused","reason":"Stop here."}', "review")
        if (calls.remaining === 0) return TestLLM.text("On it.", "work")
        calls.remaining--
        return TestLLM.toolCall(`call-${calls.remaining}`, "missing_tool", {})
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Look at the failing CI job" })
      yield* sessions.wait(session.id)
      yield* setGoal(session.id, {
        id: "goal-compacted",
        objective: "Make CI green",
        status: "active",
        rounds: 2,
        maxRounds: 50,
        boot: "an-earlier-process",
        updatedAt: 0,
      })
      yield* sessions.compact({ sessionID: session.id })
      yield* sessions.wait(session.id)

      const before = (yield* llm.requests()).length
      calls.remaining = 3
      yield* sessions.prompt({ sessionID: session.id, text: "Carry on" })
      yield* sessions.wait(session.id)
      const steps = (yield* llm.requests())
        .slice(before)
        .filter((request) => !summarize(request) && !isReview(request))
        .map((request) => request.messages.map((message) => JSON.stringify([message.role, message.content])))

      expect(steps).toHaveLength(4)
      // The provider caches each request up to its last message, which the next step can only reuse as its prefix.
      steps
        .slice(1)
        .forEach((messages, index) => expect(messages.slice(0, steps[index]!.length)).toEqual(steps[index]!))
      steps.forEach((messages) =>
        expect(messages.filter((message) => message.includes("Keep working toward it."))).toHaveLength(1),
      )
    }),
  )

  it.live("compacts and asks again when the reviewer's request is too large", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const reviews = { count: 0 }
      yield* serve((request) => {
        if (JSON.stringify(request.messages.at(-1)).includes("summar"))
          return TestLLM.text("## Objective\n- Make CI green", "summary")
        if (!isReview(request)) return TestLLM.text("Working on it", "work")
        reviews.count++
        return reviews.count === 1 ? overflow() : TestLLM.text('{"verdict":"done","reason":"CI is green."}', "review")
      })

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make CI green" })
      yield* sessions.wait(session.id)

      expect(reviews.count).toBe(2)
      expect(yield* goal(session.id)).toMatchObject({ status: "complete", reason: "CI is green." })
      expect(
        (yield* sessions.messages({ sessionID: session.id, order: "asc" })).filter(
          (message) => message.type === "compaction",
        ),
      ).toMatchObject([{ status: "completed" }])
    }),
  )

  it.live("pauses when the reviewer's request is too large even after compacting", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      yield* serve((request) => {
        if (JSON.stringify(request.messages.at(-1)).includes("summar"))
          return TestLLM.text("## Objective\n- Make CI green", "summary")
        return isReview(request) ? overflow() : TestLLM.text("Working on it", "work")
      })

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Make CI green" })
      yield* sessions.wait(session.id)

      expect(yield* goal(session.id)).toMatchObject({
        status: "paused",
        reason: "The goal reviewer's request is too large for the model",
      })
    }),
  )

  it.live("pauses an active goal when the user stops the session", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const gate = yield* llm.gate()

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Refactor the store" })
      yield* gate.started
      yield* sessions.interrupt(session.id)
      yield* sessions.wait(session.id)

      expect(yield* eventually(goal(session.id), (state) => state?.status === "paused")).toMatchObject({
        reason: "Stopped by the user",
      })
    }),
  )

  it.live("pauses a goal set by an earlier server process instead of continuing it", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const verdicts = reviewer('{"verdict":"continue","reason":"Not yet."}')
      yield* serve(verdicts.respond)
      yield* setGoal(session.id, {
        id: "goal-earlier",
        objective: "Migrate the database",
        status: "active",
        rounds: 3,
        maxRounds: 20,
        boot: "an-earlier-process",
        updatedAt: 0,
      })

      yield* sessions.prompt({ sessionID: session.id, text: "Server came back" })
      yield* sessions.wait(session.id)

      expect(verdicts.asked()).toBe(0)
      expect(yield* goal(session.id)).toMatchObject({
        status: "paused",
        reason: "The server restarted while the goal was active",
      })
    }),
  )

  it.live("does not give a child session its parent's goal", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const verdicts = reviewer('{"verdict":"blocked","reason":"Waiting on the user."}')
      yield* serve(verdicts.respond)
      const gate = yield* llm.gate()
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Tidy the docs" })
      yield* gate.started
      // Created while the parent's goal is active.
      const child = yield* sessions.create({ parentID: session.id, title: "Helper", agent: Agent.ID.make("build") })
      yield* gate.release
      yield* sessions.wait(session.id)
      expect(verdicts.asked()).toBe(1)

      expect(yield* goal(child.id)).toBeUndefined()
      yield* sessions.prompt({ sessionID: child.id, text: "Help out" })
      yield* sessions.wait(child.id)

      expect(verdicts.asked()).toBe(1)
    }),
  )

  it.live("pauses, resumes and clears a goal through its subcommands", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const sessions = yield* Session.Service
      const verdicts = reviewer(
        '{"verdict":"paused","reason":"The user asked to stop for now."}',
        '{"verdict":"done","reason":"The changelog lists every PR."}',
      )
      yield* serve(verdicts.respond)

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Update the changelog" })
      yield* sessions.wait(session.id)
      expect(yield* goal(session.id)).toMatchObject({ status: "paused", reason: "The user asked to stop for now." })
      const paused = yield* sessions
        .command({ sessionID: session.id, command: "goal", text: "pause" })
        .pipe(Effect.exit)
      expect(paused._tag).toBe("Failure")

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Resume" })
      expect(yield* goal(session.id)).toMatchObject({ status: "active", rounds: 1 })
      yield* sessions.wait(session.id)
      expect(yield* goal(session.id)).toMatchObject({ status: "complete", rounds: 1 })
      const resumed = (yield* sessions.messages({ sessionID: session.id, order: "asc" })).filter(
        (message) => message.type === "synthetic",
      )
      expect(resumed.map((message) => message.type === "synthetic" && message.description)).toEqual([
        "Goal: Update the changelog",
        undefined,
      ])

      yield* sessions.command({ sessionID: session.id, command: "goal", text: "clear" })
      expect(yield* goal(session.id)).toBeUndefined()
    }),
  )
})

const REVIEW_MARKER = "You are now the reviewer for the session's goal"

// Answers reviewer requests from a script and every other request as ordinary assistant work.
function reviewer(...replies: ReadonlyArray<string>) {
  const queue = [...replies]
  const asked = { count: 0 }
  return {
    asked: () => asked.count,
    respond: (request: LLMRequest) => {
      if (!isReview(request)) return TestLLM.text("Working on it", "work")
      asked.count++
      return TestLLM.text(queue.shift() ?? '{"verdict":"done","reason":"Out of script."}', `review-${asked.count}`)
    },
  }
}

// Each round starts with a tool call and ends with text once the tool result is in.
function withTools(verdicts: ReturnType<typeof reviewer>) {
  return (request: LLMRequest) => {
    if (isReview(request)) return verdicts.respond(request)
    const last = JSON.stringify(request.messages.at(-1))
    return last.includes("tool") && !last.includes("untrusted_objective")
      ? TestLLM.text("Checked.", "work")
      : TestLLM.toolCall(`call-${verdicts.asked()}`, "missing_tool", {})
  }
}

function overflow() {
  return TestLLM.failAfter(
    new AIError({ reason: new InvalidRequestError({ message: "Too long", classification: "context-overflow" }) }),
  )
}

// CP-ocp-108: tests of the request-only path opt the serving model in, as a user does; the setting resets afterwards.
const optIn = Effect.acquireRelease(
  Effect.sync(() => {
    setting.requestOnly = "allow"
  }),
  () =>
    Effect.sync(() => {
      setting.requestOnly = undefined
    }),
)

function isReview(request: LLMRequest) {
  return JSON.stringify(request.messages.at(-1)).includes(REVIEW_MARKER)
}

function serve(respond: (request: LLMRequest) => TestLLM.Response) {
  return TestLLM.Test.use((llm) => llm.serve(respond))
}

// The goal plugin's own storage, as the plugin host hands it to the plugin.
const goals = KV.Service.use((kv) => Effect.succeed(PluginHost.storage(kv, GoalPlugin.Plugin.id)))
const decodeGoal = Schema.decodeUnknownOption(Goal.State)

function goal(sessionID: Session.ID) {
  return goals.pipe(
    Effect.flatMap((storage) => storage.get(`session:${sessionID}`)),
    Effect.map((value) => Option.getOrUndefined(decodeGoal(value))),
  )
}

function setGoal(sessionID: Session.ID, state: Goal.State) {
  return goals.pipe(Effect.flatMap((storage) => storage.set(`session:${sessionID}`, state)))
}

// The interrupt watcher reacts to the bus stream, after the interrupted execution has settled.
function eventually<A, R>(effect: Effect.Effect<A, unknown, R>, done: (value: A) => boolean) {
  return effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("10 seconds"),
    Effect.orDie,
  )
}

function project() {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    return yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Goal session",
      agent: Agent.ID.make("build"),
      model,
    })
  })
}
