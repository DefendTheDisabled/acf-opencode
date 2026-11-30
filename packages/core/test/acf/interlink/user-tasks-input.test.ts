// CP-ocp-123 U1: the User Task input (4.1) and `question` removed where User Tasks are on (4.8), through the real
// graph: T1 the definition, T2 the reversed default, T3 session sends and cancels, T29 `question`. Every case has a
// confusable control.
import path from "path"
import { beforeEach, describe, expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { call, enabled, eventually, execution, location, party, ref, scope, text, withDir, type Party } from "./harness"
import { cancelForm, config, pendingForm, reload, rows, userTask } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
})

type Definition = { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }

/** The tool definitions a request of this party is offered, as the native snapshot emits them. */
const definitions = (from: Party) =>
  Effect.gen(function* () {
    const agent = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make(from.agent))).pipe(
      Effect.provide(from.scoped),
    )
    const snapshot = yield* from.registry.snapshot(Permission.Policy.fromRules(agent!.permissions))
    return snapshot.definitions as unknown as Definition[]
  })

const names = (from: Party) => definitions(from).pipe(Effect.map((all) => all.map((definition) => definition.name)))
const interlink = (from: Party) =>
  definitions(from).pipe(Effect.map((all) => all.find((definition) => definition.name === InterlinkText.name)!))

/** A subagent session of `of`, running `worker`, as the subagent tool would start one. */
const subagent = (of: Party) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const child = yield* sessions.create({
      parentID: of.session.id,
      agent: Agent.ID.make("worker"),
      model: ref("test/parent"),
    })
    const scoped = yield* scope(child)
    const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
    return { session: child, scoped, registry, agent: "worker" } satisfies Party
  })

const write = (dir: string, value: unknown) =>
  Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(value)))

const questions = [
  {
    question: "Which order should the two merges land in?",
    header: "Merge order",
    options: [
      { label: "Core first", description: "Land Core, then the TUI" },
      { label: "TUI first", description: "Land the TUI, then Core" },
    ],
  },
]

describe("CP-ocp-123 U1: the User Task input", () => {
  // T1: on, `async` and `questions` follow `user`, last; the items are upstream's question with `header` optional.
  // Off, none of the three is offered, and the description carries the scope words (4.13).
  enabled.live("T1: on adds async and questions after user, with upstream's items; off offers none of them", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: true } }))
        const principal = yield* party(where, "principal")
        const off = yield* interlink(principal)
        expect(Object.keys(off.inputSchema.properties)).not.toContain("user")
        expect(Object.keys(off.inputSchema.properties)).not.toContain("async")
        expect(Object.keys(off.inputSchema.properties)).not.toContain("questions")
        expect(off.description).toContain(
          'A "task" to a session asks that session for work and an answer. The call returns at once with the task\'s ID; it never waits for the work.',
        )
        // Upstream's own question item, read where it is offered (User Tasks off).
        const upstream = (yield* definitions(principal)).find((definition) => definition.name === QuestionTool.name)!
        const item = (upstream.inputSchema.properties.questions as { items: Record<string, unknown> }).items

        yield* write(dir, config())
        yield* reload(principal.scoped)
        yield* eventually(
          interlink(principal).pipe(Effect.map((definition) => "questions" in definition.inputSchema.properties)),
        )
        const on = yield* interlink(principal)
        expect(on.description).toBe(off.description)
        const keys = Object.keys(on.inputSchema.properties)
        expect(keys.slice(-3)).toEqual(["user", "async", "questions"])
        expect(keys.slice(0, -3)).toEqual(Object.keys(off.inputSchema.properties))
        expect(on.inputSchema.properties.async).toEqual({ type: "boolean", description: InterlinkText.field.async })
        const field = on.inputSchema.properties.questions as { type: string; description: string; items: unknown }
        expect(field.type).toBe("array")
        expect(field.description).toBe(InterlinkText.field.questions)
        // Upstream's item, word for word, except that `header` is optional and says so, and that `multiple` carries
        // the annotation upstream's schema gives it but doesn't emit.
        const properties = item.properties as Record<string, { description?: string }>
        expect(field.items).toEqual({
          ...item,
          properties: {
            ...properties,
            header: { ...properties.header, description: "Optional very short label (max 30 chars)" },
            multiple: { ...properties.multiple, description: "Allow selecting multiple choices" },
          },
          required: (item.required as string[]).filter((key) => key !== "header"),
        })
        expect(item.required).toContain("header")
        expect(properties.multiple).not.toHaveProperty("description")
      }),
    ),
  )

  // T2, the reversed default (2.3): `questions` need `async: false`; an omitted `async` or `async: true` doesn't wait.
  for (const [name, extra] of [
    ["omitted", {}],
    ["true", { async: true }],
  ] as const)
    enabled.live(`T2: questions with async ${name} are refused and write nothing; without them the task is sent`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const refused = yield* userTask(principal, "Choose the merge order", { ...extra, questions })
          expect(text(refused)).toBe(InterlinkText.refusal.asyncQuestions)
          expect(yield* rows()).toEqual([])
          // An empty `questions` counts as none.
          const empty = yield* userTask(principal, "Choose the merge order", { ...extra, questions: [] })
          expect(text(empty)).toStartWith("Accepted User Task ")
          const sent = yield* userTask(principal, "Choose the merge order", extra)
          expect(text(sent)).toStartWith("Accepted User Task ")
          expect(yield* rows()).toHaveLength(2)
        }),
      ),
    )

  enabled.live("T2: questions with async false are accepted: the task is written and its form shown", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const running = yield* userTask(principal, "Choose the merge order", { async: false, questions }).pipe(
          Effect.forkScoped,
        )
        const form = yield* pendingForm(principal.scoped)
        expect(yield* rows()).toHaveLength(1)
        yield* cancelForm(principal.scoped, form.id)
        const sent = yield* Fiber.join(running)
        expect(text(sent)).not.toBe(InterlinkText.refusal.asyncQuestions)
      }),
    ),
  )

  // T3: a send to a session takes neither field, whatever its kind and whether `user` is false; a cancel ignores both.
  for (const [fields, extra] of [
    [["async"], { async: false }],
    [["async"], { async: true }],
    [["questions"], { questions }],
    [["async", "questions"], { async: false, questions }],
  ] as const)
    enabled.live(`T3: a session send with ${JSON.stringify(extra).slice(0, 40)} is refused before its gates`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          for (const input of [
            { kind: "task", sessionID: b.session.id, prompt: "work" },
            { kind: "message", sessionID: b.session.id, prompt: "hello" },
            { sessionID: b.session.id, prompt: "hello", user: false },
          ]) {
            const refused = yield* call(a, "interlink", { ...input, ...extra })
            expect(text(refused)).toBe(InterlinkText.refusal.userOnly(fields))
          }
          // Nothing was sent: the idle recipient was never woken, and no User Task was written.
          expect(execution.wakes).toEqual([])
          expect(yield* rows()).toEqual([])
          // The control: the same send without them goes through and wakes it.
          const sent = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "work" })
          expect(text(sent)).toStartWith("Accepted task ")
          expect(execution.wakes).toEqual([b.session.id])
        }),
      ),
    )

  enabled.live("T3: a cancel ignores async and questions, of a session task and of a User Task", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const sent = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "work" })
        const id = (sent.metadata as { id: string }).id
        const cancelled = yield* call(a, "interlink", { cancel: id, async: false, questions })
        expect(text(cancelled)).toBe(InterlinkText.receipt.cancelled(id))
        yield* userTask(a, "close me")
        const [row] = yield* rows()
        const closed = yield* call(a, "interlink", { cancel: row!.id, user: true, async: true, questions })
        expect(text(closed)).toBe(InterlinkText.receipt.userClosed(row!.id))
      }),
    ),
  )
})

describe("CP-ocp-123 U1: question removed where User Tasks are on", () => {
  // T29: absent where User Tasks are on, for an agent and a subagent alike; present where they are off, and where
  // Interlink itself is off; it follows a reload off, on, off.
  enabled.live("T29: question follows the User Tasks switch for agents and subagents, through reloads", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: true } }))
        const principal = yield* party(where, "principal")
        const worker = yield* subagent(principal)
        expect(yield* names(principal)).toContain(QuestionTool.name)
        expect(yield* names(worker)).toContain(QuestionTool.name)

        yield* write(dir, config())
        yield* reload(principal.scoped)
        yield* eventually(names(principal).pipe(Effect.map((all) => !all.includes(QuestionTool.name))))
        expect(yield* names(worker)).not.toContain(QuestionTool.name)
        expect(yield* names(principal)).toContain(InterlinkText.name)

        yield* write(dir, config({ interlink: { enabled: true, user_tasks: false } }))
        yield* reload(principal.scoped)
        yield* eventually(names(principal).pipe(Effect.map((all) => all.includes(QuestionTool.name))))
        expect(yield* names(worker)).toContain(QuestionTool.name)
      }),
    ),
  )

  enabled.live("T29: with Interlink off, question is offered whatever user_tasks says", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ interlink: { enabled: false, user_tasks: true } }))
        const principal = yield* party(where, "principal")
        const all = yield* names(principal)
        expect(all).toContain(QuestionTool.name)
        expect(all).not.toContain(InterlinkText.name)
      }),
    ),
  )
})
