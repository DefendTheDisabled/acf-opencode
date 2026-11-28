// CP-ocp-126 §3.9: native projection, primary preparation and attempt lifetime on the session-runner fixture.
import { expect, spyOn } from "bun:test"
import { CacheHint, Message, SystemPart, type LLMRequest } from "@opencode/ai/effect"
import * as Anthropic from "@opencode/ai/providers/anthropic"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { LLMClient, type StreamOptions } from "@opencode/ai/route"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import type { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionMessage } from "@opencode/core/session/message"
import { MAX_STEPS_PROMPT } from "@opencode/core/session/runner/max-steps"
import { SessionSnapshot } from "@opencode/core/session/snapshot-coverage"
import { SessionStore } from "@opencode/core/session/store"
import type {
  FloorInput,
  FloorResult,
  PreparedInput,
  ProjectInput,
  Projection,
  Source,
} from "@opencode/plugin/effect/acf-context"
import { DateTime, Effect, Stream } from "effect"
import { dynamicResponse, observe, type Call } from "../../../../ai/test/lib/http"
import { sseEvents } from "../../../../ai/test/lib/sse"
import type { RunScenario, Scenario } from "../../session-runner.test"
import { ContextFixture } from "./fixture"

// Test-side observation of the contract, not a value import from the as-yet unimplemented feature.
type Key = { readonly message: string } | { readonly toolResult: string }
type Dispatch = { readonly request: LLMRequest; readonly options?: StreamOptions & { readonly cacheAnchor?: Key } }
type Block = { type: string; text?: string; id?: string; tool_use_id?: string; cache_control?: unknown }
type Body = { system: Block[]; tools?: Block[]; messages: Array<{ content: Block[] }> }
type Target = (block: Block) => boolean
type Decision = { readonly cacheAnchor?: unknown; readonly overTrigger?: boolean } | "unanswered"

const model = Anthropic.configure({ apiKey: "fixture-not-a-secret" }).model("claude-sonnet-4-5")
const ref = Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make(model.id) })
const overrideKey = "ANTHROPIC_BASE_URL"
const setOverride = (value: string | undefined) => {
  if (value === undefined) delete process.env[overrideKey]
  else process.env[overrideKey] = value
}
const stop = sseEvents(
  {
    type: "message_start",
    message: {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: model.id,
      content: [],
      usage: { input_tokens: 12 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fixture reply" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
)

// The test client used by session-runner.test drops options. Intercept only that fixture's stream method:
// the actual options then reach the native client, compiler, encoder and HTTP executor. No fetch/server.
const offline = (calls: Call[], failures = 0) =>
  dynamicResponse((input) =>
    Effect.gen(function* () {
      yield* observe(calls, input)
      return calls.length <= failures
        ? input.respond("fixture overload", { status: 529 })
        : input.respond(stop, { headers: { "content-type": "text/event-stream" } })
    }),
  )

const connect = Effect.fn(function* (s: Scenario, failures = 0) {
  const saved = process.env[overrideKey]
  yield* Effect.addFinalizer(() => Effect.sync(() => setOverride(saved)))
  setOverride(undefined)
  s.currentModel = model
  s.notices = { requestOnly: "allow" }
  const llm = yield* LLMClient.Service
  const attempts: Dispatch[] = []
  const calls: Call[] = []
  const native = offline(calls, failures)
  const spy = spyOn(llm, "stream").mockImplementation((request, options) => {
    attempts.push({ request, options })
    return Stream.unwrap(
      LLMClient.Service.pipe(
        Effect.map((client) => client.stream(request, options)),
        Effect.provide(native),
      ),
    )
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => void spy.mockRestore()))
  return { attempts, calls }
})

const parse = (call: Call): Body => JSON.parse(call.body)
const blocks = (body: Body) => body.messages.flatMap((message) => message.content)
const text =
  (value: string): Target =>
  (part) =>
    part.type === "text" && part.text === value
const result =
  (id: string): Target =>
  (part) =>
    part.type === "tool_result" && part.tool_use_id === id

const carrier = (attempt: Dispatch, key: Key | undefined) => {
  expect(Object.hasOwn(attempt.request, "cacheAnchor")).toBe(false)
  expect(Object.hasOwn(attempt.request.providerOptions ?? {}, "cacheAnchor")).toBe(false)
  expect(attempt.options).toBeDefined()
  expect(Object.hasOwn(attempt.options!, "cacheAnchor")).toBe(key !== undefined)
  expect(attempt.options?.cacheAnchor).toEqual(key)
}

// Same precompile request with no carrier; run the same native encoder, not an option-less surrogate for the arm.
const ordinary = Effect.fn(function* (attempt: Dispatch, actual: Call) {
  const calls: Call[] = []
  const { cacheAnchor: _, ...options } = attempt.options ?? {}
  yield* LLMClient.stream(attempt.request, options).pipe(Stream.runDrain, Effect.provide(offline(calls)))
  expect(calls).toHaveLength(1)
  expect(calls[0]!.method).toBe(actual.method)
  expect(calls[0]!.url).toBe(actual.url)
  return calls[0]!
})

const unchanged = Effect.fn(function* (attempt: Dispatch, actual: Call, key?: Key) {
  if (key === undefined) carrier(attempt, undefined)
  expect(actual.body).toBe((yield* ordinary(attempt, actual)).body)
  if (key !== undefined) carrier(attempt, key)
})

const moved = Effect.fn(function* (attempt: Dispatch, actual: Call, key: Key, target: Target) {
  const before = parse(yield* ordinary(attempt, actual))
  const after = parse(actual)
  const old = blocks(before).filter(target)
  const next = blocks(after).filter(target)
  expect(old).toHaveLength(1)
  expect(next).toHaveLength(1)
  const donor = before.system[0]!
  expect(donor.cache_control).toMatchObject({ type: "ephemeral" })
  expect(old[0]!.cache_control).toBeUndefined()
  carrier(attempt, key)
  expect(after.system[0]!.cache_control).toBeUndefined()
  expect(next[0]!.cache_control).toEqual(donor.cache_control)
  // Nothing but these two keys may differ, including the tail and every other marker.
  delete donor.cache_control
  delete next[0]!.cache_control
  expect(JSON.stringify(after)).toBe(JSON.stringify(before))
})

const projectMessages = (input: ProjectInput, row: Source["row"]) =>
  input.request.messages.filter((message) => input.sources.get(message)?.row === row)
const declaration = (row: Source["row"]): Decision => ({ cacheAnchor: { row } })
const enforceLayout = (call: Call, tail: string) => {
  // Independent pin of the existing AUTO layout: also rejects an automatic earlier marker shared by both arms.
  const body = parse(call)
  expect(body.system.length).toBeGreaterThanOrEqual(2)
  expect(body.system.map((part) => part.cache_control !== undefined)).toEqual(
    body.system.map((_part, index) => index === 0 || index === body.system.length - 1),
  )
  expect(body.tools?.at(-1)?.cache_control).toBeDefined()
  expect(body.tools?.filter((tool) => tool.cache_control !== undefined)).toHaveLength(1)
  expect(
    blocks(body)
      .filter((part) => part.cache_control !== undefined)
      .map((part) => part.text),
  ).toEqual([tail])
}

const id = (label: string) => SessionMessage.ID.make(`msg_cp126_${label}`)
const when = DateTime.makeUnsafe(0)
const user = (label: string, value: string, files?: SessionMessage.User["files"]): SessionMessage.User => ({
  id: id(label),
  type: "user",
  text: value,
  files,
  time: { created: when },
})
const assistant = (
  label: string,
  content: SessionMessage.Assistant["content"],
  other: Partial<Pick<SessionMessage.Assistant, "finish" | "snapshotNotice">> = {},
): SessionMessage.Assistant => ({
  id: id(label),
  type: "assistant",
  agent: Agent.ID.make("build"),
  model: ref,
  finish: "stop",
  content,
  time: { created: when, completed: when },
  ...other,
})
const tool = (callID: string, hosted = false): SessionMessage.AssistantTool => ({
  type: "tool",
  id: callID,
  name: hosted ? "web_search" : "echo",
  executed: hosted,
  time: { created: when, completed: when },
  state: { status: "completed", input: {}, content: [{ type: "text", text: "Fixture tool result" }] },
  ...(hosted ? { native: { result: [] } } : {}),
})
const a = user("a", "Earlier target A")
const b = user("b", "Earlier target B")
const tail = "Current ordinary tail"

export const registerCacheAnchorTests = ({ scenario, sessionID }: { scenario: RunScenario; sessionID: Session.ID }) => {
  const seed = (...rows: SessionMessage.Info[]) =>
    ContextFixture.rows(
      sessionID,
      rows.map((message, index) => ({ message, seq: index + 1 })),
    )

  const manage = Effect.fn(function* (
    decide: (input: ProjectInput, index: number) => Decision,
    floor: (input: FloorInput) => FloorResult = () => ({}),
  ) {
    const owners = yield* ContextOwners.Service
    const context = yield* SessionContext.Service
    const projects: ProjectInput[] = []
    const prepared: PreparedInput[] = []
    const floors: FloorInput[] = []
    yield* owners.register(
      "icm",
      ContextFixture.registration({
        labels: null,
        hooks: {
          ...ContextFixture.hooks,
          project: (input) =>
            Effect.suspend(() => {
              const answer = decide(input, projects.length)
              projects.push(input)
              // Option.none from the real hook failure path, not a successful projection with undefined fields.
              if (answer === "unanswered") return Effect.die("fixture project gives no answer")
              return Effect.succeed({ figure: 0, overTrigger: false, ...answer } as Projection)
            }),
          floor: (input) => Effect.sync(() => (floors.push(input), floor(input))),
          prepared: (input) => Effect.sync(() => void prepared.push(input)),
        },
      }),
    )
    const selection = yield* context.select(sessionID)
    const serving = yield* context.serving(selection.session)
    const enrolled = yield* owners.enroll({
      sessionID,
      parentID: selection.session.parentID,
      agent: selection.agent.id,
      model: serving.served.ref,
    })
    if (enrolled?.owner !== "icm") throw new Error("Fixture did not enroll the context owner")
    return { projects, prepared, floors, enrolled }
  })

  const expectRequests = (run: Effect.Success<ReturnType<typeof connect>>, count: number) => {
    expect(run.attempts).toHaveLength(count)
    expect(run.calls).toHaveLength(count)
  }

  const retryImmediately = Effect.fn(function* () {
    const hooks = yield* PluginHooks.Service
    const retries: number[] = []
    yield* hooks.register("session", "retry", (event) =>
      Effect.sync(() => {
        retries.push(event.attempt)
        event.decision = { retry: true, delay: 0 }
      }),
    )
    return retries
  })

  for (const kind of ["blank", "thinking", "call-only", "hosted", "recovered"] as const)
    for (const earlier of [true, false])
      scenario(
        `CP126 #3 ${kind}: ${earlier ? "walks to the nearest earlier endpoint" : "no earlier endpoint declines"}`,
        function* (s) {
          const run = yield* connect(s)
          const candidate = (() => {
            switch (kind) {
              case "blank":
                return user(kind, " \t ")
              case "thinking":
                return assistant(kind, [
                  { type: "reasoning", text: "Signed fixture reasoning", native: { signature: "fixture-signature" } },
                ])
              case "call-only":
                return assistant(kind, [tool("call_only")])
              case "hosted":
                return assistant(kind, [tool("call_hosted", true)])
              case "recovered":
                return assistant(kind, [], {
                  snapshotNotice: {
                    scope: "fixture",
                    episode: "one",
                    fingerprint: "one",
                    condition: "fixture",
                    resumed: true,
                  },
                })
            }
          })()
          yield* seed(...(earlier ? [a, b, candidate] : [candidate]))
          if (kind === "call-only") {
            // An unfinished persisted tool is settled by the runner before loading. Remove only its rendered
            // client result via the ordinary context hook; observe still gets the original sourced call object.
            const hooks = yield* PluginHooks.Service
            yield* hooks.register("session", "context", (event) =>
              Effect.sync(() => {
                event.messages = event.messages.filter(
                  (message) =>
                    !Message.make(message).content.some(
                      (part) => part.type === "tool-result" && part.id === "call_only",
                    ),
                )
              }),
            )
          }
          const owner = yield* manage(() => declaration(candidate.id))
          yield* s.runPrompt(tail)
          expectRequests(run, 1)
          expect(owner.projects).toHaveLength(1)
          const projected = projectMessages(owner.projects[0]!, candidate.id)
          expect(projected).toHaveLength(1)
          const body = blocks(parse(run.calls[0]!))
          switch (kind) {
            case "blank":
              expect(projected[0]!.content).toMatchObject([{ type: "text", text: " \t " }])
              expect(body.some(text(" \t "))).toBe(false)
              break
            case "thinking":
              expect(projected[0]!.content).toMatchObject([{ type: "reasoning", text: "Signed fixture reasoning" }])
              expect(body.filter((part) => part.type === "thinking")).toHaveLength(1)
              break
            case "call-only":
              expect(projected[0]!.content).toMatchObject([{ type: "tool-call", id: "call_only" }])
              expect(body.find(result("call_only"))).toMatchObject({ content: "Tool result missing" })
              break
            case "hosted":
              expect(projected[0]!.content).toMatchObject([
                { type: "tool-call" },
                { type: "tool-result", providerExecuted: true },
              ])
              expect(
                body.filter((part) => part.type === "web_search_tool_result" && part.tool_use_id === "call_hosted"),
              ).toHaveLength(1)
              break
            case "recovered":
              expect(projected[0]!.id).toBeUndefined()
              expect(projected[0]).toMatchObject({
                role: "user",
                content: [{ type: "text", text: SessionSnapshot.RECOVERED }],
              })
              expect(body.find(text(SessionSnapshot.RECOVERED))?.cache_control).toBeUndefined()
              expect(body.some(text(SessionSnapshot.RECOVERED))).toBe(true)
              break
          }
          if (earlier) yield* moved(run.attempts[0]!, run.calls[0]!, { message: b.id }, text(b.text))
          else yield* unchanged(run.attempts[0]!, run.calls[0]!)
        },
      )

  scenario("CP126 #3 a stored user image is the last emitted part, not the earlier text", function* (s) {
    const run = yield* connect(s)
    const image = user("image", "Caption before media", [
      {
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHr8AAAAASUVORK5CYII=",
        mime: "image/png",
        source: { type: "inline" },
        name: "fixture.png",
      },
    ])
    yield* seed(a, image)
    const owner = yield* manage(() => declaration(image.id))
    yield* s.runPrompt(tail)
    expectRequests(run, 1)
    expect(projectMessages(owner.projects[0]!, image.id)[0]!.content.map((part) => part.type)).toEqual([
      "text",
      "media",
    ])
    yield* moved(run.attempts[0]!, run.calls[0]!, { message: image.id }, (part) => part.type === "image")
  })

  scenario("CP126 R11 Source.row selects the last split-row tool message even though it has no id", function* (s) {
    const run = yield* connect(s)
    const row = assistant("split", [{ type: "text", text: "Assistant before client result" }, tool("call_split")])
    yield* seed(a, row)
    const owner = yield* manage(() => declaration(row.id))
    yield* s.runPrompt(tail)
    expectRequests(run, 1)
    const projected = owner.projects[0]!
    expect(
      projectMessages(projected, row.id).map((message) => [
        message.role,
        message.id,
        projected.sources.get(message)?.row,
        projected.sources.get(message)?.item,
      ]),
    ).toEqual([
      ["assistant", row.id, row.id, undefined],
      ["tool", undefined, row.id, 1],
    ])
    yield* moved(run.attempts[0]!, run.calls[0]!, { toolResult: "call_split" }, result("call_split"))
  })

  scenario("CP126 #3 a presented carrier resolves by its own ctx_ row, not the raw row it precedes", function* (s) {
    const run = yield* connect(s)
    const row = "ctx_cache-anchor-fixture"
    const label = "Presented carrier text"
    yield* seed(a, b)
    const owner = yield* manage(() => declaration(row))
    const commit = yield* ContextCommit.make(() => Effect.void)
    expect(
      yield* commit.commit("icm", sessionID, {
        base: owner.enrolled.revision,
        author: { kind: "operator" },
        records: [{ id: "cache-anchor-fixture", kind: "carrier", anchor: b.id, text: label }],
      }),
    ).toMatchObject({ ok: true })
    yield* s.runPrompt(tail)
    expectRequests(run, 1)
    const projected = owner.projects[0]!
    expect(projectMessages(projected, row).map((message) => message.id)).toEqual([row])
    expect(projectMessages(projected, b.id).map((message) => message.id)).toEqual([b.id])
    yield* moved(run.attempts[0]!, run.calls[0]!, { message: row }, text(label))
  })

  for (const kind of ["omit", "dropItem"] as const)
    scenario(`CP126 #3 a real ${kind} removes a formerly selectable stored row from Sources`, function* (s) {
      const run = yield* connect(s)
      const row = kind === "omit" ? user("omitted", "Omitted target") : assistant("dropped", [tool("call_drop")])
      const key = row.type === "user" ? { message: row.id } : { toolResult: "call_drop" }
      const target = row.type === "user" ? text(row.text) : result("call_drop")
      yield* seed(a, row, b)
      const owner = yield* manage(() => declaration(row.id))
      yield* s.runPrompt(tail)
      const before = projectMessages(owner.projects[0]!, row.id)
      expect(before.length).toBeGreaterThan(0)
      const commit = yield* ContextCommit.make(() => Effect.void)
      expect(
        yield* commit.commit("icm", sessionID, {
          base: owner.prepared[0]!.revision,
          author: { kind: "operator" },
          records: [
            kind === "omit"
              ? { id: "omit-fixture", kind, intervals: [{ lo: 2, hi: 2 }] }
              : { id: "drop-fixture", kind, target: { messageID: row.id, callID: "call_drop" } },
          ],
        }),
      ).toMatchObject({ ok: true })
      const store = yield* SessionStore.Service
      expect((yield* store.message(row.id))?.message).toMatchObject({ id: row.id, type: row.type })
      yield* s.runPrompt("Tail after the context edit")
      expectRequests(run, 2)
      expect(projectMessages(owner.projects[1]!, row.id)).toEqual([])
      expect(blocks(parse(run.calls[1]!)).some(target)).toBe(false)
      yield* unchanged(run.attempts[1]!, run.calls[1]!)
      yield* moved(run.attempts[0]!, run.calls[0]!, key, target)
    })

  for (const [name, value] of [
    ["non-object", "no"],
    ["non-string row", { row: 17 }],
    ["unknown row", { row: id("unknown") }],
  ] as const)
    scenario(`CP126 #3 ${name} declines instead of choosing an existing earlier row`, function* (s) {
      const run = yield* connect(s)
      yield* seed(a, b)
      const owner = yield* manage(() => ({ cacheAnchor: value }))
      yield* s.runPrompt(tail)
      expectRequests(run, 1)
      expect(owner.projects).toHaveLength(1)
      expect(projectMessages(owner.projects[0]!, a.id)).toHaveLength(1)
      expect(projectMessages(owner.projects[0]!, id("unknown"))).toEqual([])
      yield* unchanged(run.attempts[0]!, run.calls[0]!)
      enforceLayout(run.calls[0]!, tail)
    })

  for (const choice of ["earlier", "at", "after"] as const)
    scenario(`CP126 #3 ${choice} the request-only cutoff, before walk-back; real step limit survives`, function* (s) {
      const run = yield* connect(s)
      const at = user("cutoff", " \t ")
      const after = user("after_cutoff", "   ")
      yield* seed(a, at, after)
      const agent = yield* Agent.Service
      yield* agent.transform((editor) =>
        editor.update(Agent.ID.make("build"), (draft) => {
          draft.steps = 1
        }),
      )
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          // Native step-limit text is unsourced and last. Create the confusable *sourced* pair in the regular
          // context hook, retaining their exact objects, so the real current Sources map still identifies them.
          const first = event.messages.find((message) => message.id === at.id)!
          const second = event.messages.find((message) => message.id === after.id)!
          Object.assign(first, { requestOnly: true })
          event.messages = event.messages.flatMap((message) =>
            message === first || message === second ? [] : message.requestOnly ? [first, second, message] : [message],
          )
        }),
      )
      const owner = yield* manage(() => declaration(choice === "earlier" ? a.id : choice === "at" ? at.id : after.id))
      yield* s.runPrompt(tail)
      expectRequests(run, 1)
      const projected = owner.projects[0]!
      const messages = projected.request.messages
      const cutoff = messages.findIndex((message) => message.requestOnly)
      expect(cutoff).toBeGreaterThan(0)
      expect(projected.sources.get(messages[cutoff]!)).toMatchObject({ row: at.id })
      expect(projected.sources.get(messages[cutoff + 1]!)).toMatchObject({ row: after.id })
      expect(messages[cutoff + 1]?.requestOnly).not.toBe(true)
      expect(messages[cutoff - 1]?.content).toMatchObject([{ type: "text", text: tail }])
      expect(messages.at(-1)).toMatchObject({ requestOnly: true, content: [{ type: "text", text: MAX_STEPS_PROMPT }] })
      const content = blocks(parse(run.calls[0]!))
      expect(content.at(-1)).toEqual({ type: "text", text: MAX_STEPS_PROMPT })
      expect(content.find(text(tail))?.cache_control).toBeDefined()
      if (choice === "earlier") yield* moved(run.attempts[0]!, run.calls[0]!, { message: a.id }, text(a.text))
      else yield* unchanged(run.attempts[0]!, run.calls[0]!) // The wire tail check alone could mask a bad carrier.
    })

  for (const kind of [
    "blank tail",
    "system tail",
    "manual hint",
    "no manual hint",
    "single system part",
    "empty first system part",
  ] as const)
    scenario(
      `CP126 #3 ${kind}: ${kind === "no manual hint" ? "tool-less move control" : "resolved key declines byte-identically"}`,
      function* (s) {
        const run = yield* connect(s)
        yield* seed(a, b)
        const owner = yield* manage(() => declaration(a.id))
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "context", (event) =>
          Effect.sync(() => {
            switch (kind) {
              case "blank tail":
                event.messages.push(Message.user(" \t "))
                break
              case "system tail":
                event.messages.push(Message.system("Final chronological update"))
                break
              case "manual hint":
              case "no manual hint": {
                // Tool-less leaves one spare slot: AUTO still marks both system boundaries and the tail in both arms.
                for (const name of Object.keys(event.tools)) delete event.tools[name]
                if (kind === "manual hint") {
                  const block = Message.make(event.messages.find((message) => message.id === b.id)!).content[0]!
                  Object.assign(block, { cache: new CacheHint({ type: "ephemeral" }) })
                }
                break
              }
              case "single system part":
                event.system.splice(1)
                break
              case "empty first system part":
                event.system[0] = SystemPart.make("")
                break
            }
          }),
        )
        yield* s.runPrompt(tail)
        expectRequests(run, 1)
        const projected = owner.projects[0]!.request
        const body = parse(run.calls[0]!)
        switch (kind) {
          case "blank tail":
            expect(projected.messages.at(-1)?.content).toMatchObject([{ type: "text", text: " \t " }])
            expect(blocks(body).filter((part) => part.cache_control !== undefined)).toEqual([])
            break
          case "system tail":
            expect(projected.messages.at(-1)).toMatchObject({ role: "system" })
            expect(
              blocks(body).find((part) => part.text?.includes("Final chronological update"))?.cache_control,
            ).toBeDefined()
            break
          case "no manual hint":
          case "manual hint":
            expect(projected.tools).toEqual([])
            expect(projected.messages.find((message) => message.id === b.id)?.content[0]).toMatchObject({
              type: "text",
              text: b.text,
            })
            expect(blocks(body).find(text(tail))?.cache_control).toBeDefined()
            if (kind === "no manual hint") {
              yield* moved(run.attempts[0]!, run.calls[0]!, { message: a.id }, text(a.text))
              return
            }
            expect(blocks(body).find(text(b.text))?.cache_control).toBeDefined()
            expect(body.system[0]?.cache_control).toBeDefined()
            expect(body.system.at(-1)?.cache_control).toBeDefined()
            break
          case "single system part":
            expect(projected.system).toHaveLength(1)
            break
          case "empty first system part":
            expect(projected.system.length).toBeGreaterThanOrEqual(2)
            expect(projected.system[0]?.text).toBe("")
            break
        }
        yield* unchanged(run.attempts[0]!, run.calls[0]!, { message: a.id })
      },
    )

  for (const [name, override] of [
    ["unset", undefined],
    ["empty", ""],
    ["whitespace-only", " \t "],
    ["nonblank", " https://alternate.invalid/v1 "],
  ] as const)
    scenario(`CP126 #2 ${name} late Anthropic override affects only the anchor, not Core routing`, function* (s) {
      const run = yield* connect(s)
      yield* seed(a, b)
      // Set only during the final projection, after the model is selected and model.request runs.
      const owner = yield* manage(() => (setOverride(override), declaration(a.id)))
      yield* s.runPrompt(tail)
      expectRequests(run, 1)
      expect(owner.projects).toHaveLength(1)
      expect(process.env[overrideKey]).toBe(override)
      expect(projectMessages(owner.projects[0]!, a.id)).toHaveLength(1)
      for (const request of [owner.projects[0]!.request, run.attempts[0]!.request]) {
        expect(String(request.model.provider)).toBe("anthropic")
        expect(request.model.route.id).toBe("anthropic-messages")
        expect(request.model.route.endpoint.baseURL).toBe(AnthropicMessages.DEFAULT_BASE_URL)
      }
      const url = new URL(run.calls[0]!.url)
      expect(`${url.origin}${url.pathname}`).toBe(`${AnthropicMessages.DEFAULT_BASE_URL}/messages`)
      if (name === "nonblank") yield* unchanged(run.attempts[0]!, run.calls[0]!)
      else yield* moved(run.attempts[0]!, run.calls[0]!, { message: a.id }, text(a.text))
    })

  scenario("CP126 #2 a real model.request hook changing only the base URL declines the move", function* (s) {
    const run = yield* connect(s, 1)
    const retries = yield* retryImmediately()
    yield* seed(a, b)
    const owner = yield* manage(() => declaration(a.id))
    const alternate = "https://alternate.invalid/v1"
    const hookBases: Array<string | undefined> = []
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "model.request", (event) =>
      Effect.sync(() => {
        hookBases.push(event.baseURL)
        if (hookBases.length === 2) event.baseURL = alternate
      }),
    )

    yield* s.runPrompt(tail)
    expect(retries).toHaveLength(1)
    expectRequests(run, 2)
    expect(hookBases).toEqual([AnthropicMessages.DEFAULT_BASE_URL, AnthropicMessages.DEFAULT_BASE_URL])
    expect(owner.projects.map((input) => input.request.model.route.endpoint.baseURL)).toEqual([
      AnthropicMessages.DEFAULT_BASE_URL,
      alternate,
    ])
    expect(process.env[overrideKey]).toBeUndefined()
    const key = { message: a.id }
    const first = run.attempts[0]!
    const second = run.attempts[1]!
    expect(second.request.model.provider).toBe(first.request.model.provider)
    expect(second.request.model.route.id).toBe(first.request.model.route.id)
    expect(second.request.model.route.protocol).toBe(first.request.model.route.protocol)
    expect(first.request.model.route.endpoint.baseURL).toBe(AnthropicMessages.DEFAULT_BASE_URL)
    expect(second.request.model.route.endpoint.baseURL).toBe(alternate)
    const url = new URL(run.calls[1]!.url)
    expect(`${url.origin}${url.pathname}`).toBe(`${alternate}/messages`)
    expect(url.search).toBe(new URL(run.calls[0]!.url).search)
    yield* moved(first, run.calls[0]!, key, text(a.text))
    yield* unchanged(second, run.calls[1]!, key)
  })

  scenario("CP126 #7 a committed floor re-render A to B dispatches only B", function* (s) {
    const run = yield* connect(s)
    const changed = user("floor", "Before floor edit")
    yield* seed(a, b, changed)
    const owner = yield* manage(
      (_input, index) => ({ cacheAnchor: { row: index === 0 ? a.id : b.id }, overTrigger: index === 0 }),
      (facts) => ({
        commit: {
          base: facts.revision,
          records: [
            {
              id: "floor-fixture",
              kind: "replace",
              field: "text",
              target: { messageID: changed.id },
              value: "After floor edit",
            },
          ],
        },
      }),
    )
    yield* s.runPrompt(tail)
    expectRequests(run, 1)
    expect(owner.projects.map((input) => input.attempt)).toEqual([0, 0])
    expect(owner.projects[0]!.assistantMessageID).toBe(owner.projects[1]!.assistantMessageID)
    expect(owner.projects[1]!.revision).toBeGreaterThan(owner.projects[0]!.revision)
    expect(projectMessages(owner.projects[0]!, a.id)).toHaveLength(1)
    expect(projectMessages(owner.projects[1]!, b.id)).toHaveLength(1)
    expect(owner.floors.map((input) => input.mode)).toEqual(["prepare"])
    expect(owner.prepared).toHaveLength(1)
    expect(owner.prepared[0]!.floor).toEqual({ mode: "prepare", accepted: "commit" })
    expect(owner.prepared[0]!.revision).toBe(owner.projects[1]!.revision)
    expect(run.calls[0]!.body).toContain("After floor edit")
    expect(run.calls[0]!.body).not.toContain("Before floor edit")
    yield* moved(run.attempts[0]!, run.calls[0]!, { message: b.id }, text(b.text))
  })

  for (const choice of ["B", "none"] as const)
    scenario(`CP126 #7 transport retry A to ${choice} uses only the new attempt's declaration`, function* (s) {
      const run = yield* connect(s, 1)
      const retries = yield* retryImmediately()
      yield* seed(a, b)
      const owner = yield* manage((_input, index) =>
        index === 0 ? declaration(a.id) : choice === "B" ? declaration(b.id) : {},
      )
      yield* s.runPrompt(tail)
      expectRequests(run, 2)
      expect(retries).toHaveLength(1)
      expect(owner.projects.map((input) => input.attempt)).toEqual([0, 1])
      expect(owner.prepared.map((input) => input.attempt)).toEqual([0, 1])
      expect(owner.projects[0]!.assistantMessageID).toBe(owner.projects[1]!.assistantMessageID)
      if (choice === "B") yield* moved(run.attempts[1]!, run.calls[1]!, { message: b.id }, text(b.text))
      else yield* unchanged(run.attempts[1]!, run.calls[1]!)
      yield* moved(run.attempts[0]!, run.calls[0]!, { message: a.id }, text(a.text))
    })

  scenario("CP126 lead 3: managed byte equality without a declaration or when declined", function* (s) {
    // Same logical step: no field before any declaration, an unresolved field, a genuine move, then no answer.
    const run = yield* connect(s, 3)
    const retries = yield* retryImmediately()
    yield* seed(a, b)
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        // Keep the byte witness independent of directory/platform guidance and the fixture's other tools.
        event.system.splice(
          0,
          event.system.length,
          SystemPart.make("First system part"),
          SystemPart.make("Last system part"),
        )
        for (const name of Object.keys(event.tools)) if (name !== "echo") delete event.tools[name]
      }),
    )
    const answers: Decision[] = [{}, declaration(id("unknown")), declaration(a.id), "unanswered"]
    const owner = yield* manage((_input, index) => answers[index]!)
    yield* s.runPrompt(tail)
    expectRequests(run, 4)
    expect(retries).toHaveLength(3)
    expect(owner.projects.map((input) => input.attempt)).toEqual([0, 1, 2, 3])
    expect(owner.prepared.map((input) => input.attempt)).toEqual([0, 1, 2, 3])
    // Bytes captured at the native HTTP sink before the carrier was implemented. Recompiling with
    // no option alone could miss a change shared by all three no-anchor arms.
    const marker = { cache_control: { type: "ephemeral" } }
    const golden = JSON.stringify({
      model: "claude-sonnet-4-5",
      system: ["First system part", "Last system part"].map((text) => ({ type: "text", text, ...marker })),
      messages: [
        { role: "user", content: [{ type: "text", text: a.text }] },
        { role: "user", content: [{ type: "text", text: b.text }] },
        { role: "user", content: [{ type: "text", text: tail, ...marker }] },
      ],
      tools: [
        {
          name: "echo",
          description: "Echo text",
          input_schema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          },
          ...marker,
        },
      ],
      stream: true,
      max_tokens: 32_000,
    })
    for (const index of [0, 1, 3]) {
      carrier(run.attempts[index]!, undefined)
      expect(run.calls[index]!.body).toBe(golden)
    }
    yield* moved(run.attempts[2]!, run.calls[2]!, { message: a.id }, text(a.text))
  })

  scenario("CP126 lead 4: (d1) stays fallback-only; settled native history never invents an anchor", function* (s) {
    const run = yield* connect(s)
    const settled = "Earlier settled assistant text"
    yield* seed(
      a,
      assistant("settled_a", [{ type: "text", text: settled }]),
      b,
      assistant("settled_b", [{ type: "text", text: "Most recent settled answer" }]),
    )
    // No owner and no declaration. Both earlier user and completed assistant candidates reach the real wire.
    yield* s.runPrompt(tail)
    expectRequests(run, 1)
    expect(
      blocks(parse(run.calls[0]!))
        .filter((part) => part.type === "text")
        .map((part) => part.text),
    ).toEqual([a.text, settled, b.text, "Most recent settled answer", tail])
    carrier(run.attempts[0]!, undefined)
    enforceLayout(run.calls[0]!, tail)
  })
}
