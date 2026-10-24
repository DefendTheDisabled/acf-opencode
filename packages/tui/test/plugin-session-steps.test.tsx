import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { createPluginContext, type Dispose, type Registry, type usePluginHost } from "../src/plugin/api"
import { createSessionSteps, SessionStepError } from "../src/plugin/steps"
import { createAppFixture } from "./fixture/app"
import type { SessionStepsControl } from "./fixture/plugin/session-steps/tui"
import { directory, json, type FetchHandler } from "./fixture/tui-client"

// Context.session: plugin steps before the TUI creates a session and after it forks one.

const fixturePlugin = path.join(import.meta.dir, "fixture", "plugin", "session-steps")

function control() {
  const value: SessionStepsControl = { calls: [] }
  ;(globalThis as { __sessionSteps?: SessionStepsControl }).__sessionSteps = value
  return value
}

afterEach(() => {
  delete (globalThis as { __sessionSteps?: SessionStepsControl }).__sessionSteps
})

describe("createSessionSteps", () => {
  const loaded = () => undefined
  const none = () => []

  test("with no step registered and plugins loaded, nothing is awaited", () => {
    const steps = createSessionSteps({ loading: loaded, failed: none })
    expect(steps.beforeCreate("ses_a")).toBeUndefined()
    expect(steps.afterFork("ses_b", "ses_a")).toBeUndefined()
  })

  test("every step starts in the same tick, before any is awaited", async () => {
    const steps = createSessionSteps({ loading: loaded, failed: none })
    const log: string[] = []
    const held = Promise.withResolvers<void>()
    steps.register("beforeCreate", "one", (input) => {
      log.push(`one ${input.sessionID}`)
      return held.promise
    })
    steps.register("beforeCreate", "two", (input) => {
      log.push(`two ${input.sessionID}`)
    })
    const pending = steps.beforeCreate("ses_a")
    expect(log).toEqual(["one ses_a", "two ses_a"])
    held.resolve()
    await pending
  })

  test("a rejecting, throwing or slow step fails the creation and names its plugin", async () => {
    const steps = createSessionSteps({ loading: loaded, failed: none, timeoutMs: 20 })
    steps.register("beforeCreate", "rejects", () => Promise.reject(new Error("refused")))
    steps.register("beforeCreate", "throws", () => {
      throw new Error("broken")
    })
    steps.register("beforeCreate", "slow", () => new Promise<void>(() => {}))
    steps.register("beforeCreate", "fine", () => {})
    const error = await steps.beforeCreate("ses_a")?.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(SessionStepError)
    expect((error as SessionStepError).failures).toEqual([
      { plugin: "rejects", message: "refused" },
      { plugin: "throws", message: "broken" },
      { plugin: "slow", message: "did not finish within 0.02 s" },
    ])
  })

  test("an unregistered step no longer runs", () => {
    const steps = createSessionSteps({ loading: loaded, failed: none })
    const log: string[] = []
    const off = steps.register("afterFork", "one", () => {
      log.push("ran")
    })
    off()
    expect(steps.afterFork("ses_b", "ses_a")).toBeUndefined()
    expect(log).toEqual([])
  })

  test("steps wait for the startup plugins, then run", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const steps = createSessionSteps({ loading: () => loading, failed: none })
    const log: string[] = []
    const pending = steps.afterFork("ses_b", "ses_a")
    // Registered while loading, as a plugin activated by the startup reconcile would be.
    steps.register("afterFork", "late", (input) => {
      log.push(`${input.sourceID} -> ${input.sessionID}`)
    })
    await Bun.sleep(10)
    expect(log).toEqual([])
    loading = undefined
    startup.resolve()
    expect(await pending).toEqual([])
    expect(log).toEqual(["ses_a -> ses_b"])
  })

  test("a startup that does not finish in time, or fails, is a failed step: the creation is abandoned, the fork warned", async () => {
    for (const make of [() => new Promise<void>(() => {}), () => Promise.reject(new Error("inventory failed"))]) {
      const startup = make()
      startup.catch(() => undefined)
      const steps = createSessionSteps({ loading: () => startup, failed: none, timeoutMs: 20 })
      const error = await steps.beforeCreate("ses_a")?.catch((error: unknown) => error)
      expect(error).toBeInstanceOf(SessionStepError)
      const message = (error as SessionStepError).failures[0]?.message
      expect((error as SessionStepError).failures).toEqual([{ plugin: "plugin startup", message: message as string }])
      expect(message).toMatch(/did not finish within 0\.02 s|inventory failed/)
      expect(await steps.afterFork("ses_b", "ses_a")).toEqual([
        { plugin: "plugin startup", message: message as string },
      ])
    }
  })

  test("a step registered before startup ends starts at once; one registered while waiting runs after it, each once", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const steps = createSessionSteps({ loading: () => loading, failed: none })
    const log: string[] = []
    steps.register("beforeCreate", "early", (input) => {
      log.push(`early ${input.sessionID}`)
    })
    const pending = steps.beforeCreate("ses_a")
    // Captured in the creation's own tick, though startup is still running.
    expect(log).toEqual(["early ses_a"])
    steps.register("beforeCreate", "late", (input) => {
      log.push(`late ${input.sessionID}`)
    })
    await Bun.sleep(10)
    expect(log).toEqual(["early ses_a"])
    loading = undefined
    startup.resolve()
    await pending
    expect(log).toEqual(["early ses_a", "late ses_a"])
  })

  test("a retry with no step left clears the abandoned mark, so the session view reports that session again", async () => {
    const steps = createSessionSteps({ loading: loaded, failed: none })
    const off = steps.register("beforeCreate", "refuses", () => Promise.reject(new Error("no")))
    await steps.beforeCreate("ses_a")?.catch(() => undefined)
    expect(steps.abandoned("ses_a")).toBe(true)
    off()
    expect(steps.beforeCreate("ses_a")).toBeUndefined()
    expect(steps.abandoned("ses_a")).toBe(false)
  })

  test("while a plugin with a step is being replaced, a creation waits for its replacement; a plugin turned off holds nothing back", async () => {
    let settled = Promise.withResolvers<void>()
    let settles = 0
    const steps = createSessionSteps({
      loading: loaded,
      failed: none,
      settling: () => {
        settles++
        return settled.promise
      },
    })
    const log: string[] = []
    const off = steps.register("beforeCreate", "claude", () => {
      log.push("old")
    })
    // The reload's cleanup unregisters the step; the new generation has not registered yet.
    off()
    const pending = steps.beforeCreate("ses_a")
    expect(pending).toBeDefined()
    steps.register("beforeCreate", "claude", (input) => {
      log.push(`new ${input.sessionID}`)
    })
    settled.resolve()
    await pending
    expect(log).toEqual(["new ses_a"])
    // Turned off: one creation waits for the lifecycle to settle, later ones do not.
    const gone = steps.register("afterFork", "other", () => {})
    gone()
    settled = Promise.withResolvers<void>()
    const fork = steps.afterFork("ses_c", "ses_a")
    settled.resolve()
    expect(await fork).toEqual([])
    const before = settles
    expect(steps.afterFork("ses_d", "ses_a")).toBeUndefined()
    expect(settles).toBe(before)
  })

  test("a plugin replaced while a run waits does not hand the same creation over again; a new owner still runs", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const steps = createSessionSteps({ loading: () => loading, failed: none })
    const log: string[] = []
    const off = steps.register("beforeCreate", "claude", (input) => {
      log.push(`old ${input.sessionID}`)
    })
    const pending = steps.beforeCreate("ses_a")
    expect(log).toEqual(["old ses_a"])
    // The startup reconcile replaces the plugin (same owner, a new generation) and adds another.
    off()
    steps.register("beforeCreate", "claude", (input) => {
      log.push(`new ${input.sessionID}`)
    })
    steps.register("beforeCreate", "other", (input) => {
      log.push(`other ${input.sessionID}`)
    })
    loading = undefined
    startup.resolve()
    await pending
    expect(log).toEqual(["old ses_a", "other ses_a"])
    // The next creation runs the new generation.
    await steps.beforeCreate("ses_b")
    expect(log.slice(2).toSorted()).toEqual(["new ses_b", "other ses_b"])
  })

  test("a plugin that registers another step while a run waits, without replacing its first, runs both", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const steps = createSessionSteps({ loading: () => loading, failed: none })
    const log: string[] = []
    steps.register("beforeCreate", "claude", (input) => {
      log.push(`first ${input.sessionID}`)
    })
    const pending = steps.beforeCreate("ses_a")
    expect(log).toEqual(["first ses_a"])
    // Same owner, nothing unregistered: an additional step, not a replacement.
    steps.register("beforeCreate", "claude", (input) => {
      log.push(`second ${input.sessionID}`)
    })
    loading = undefined
    startup.resolve()
    await pending
    expect(log).toEqual(["first ses_a", "second ses_a"])
  })

  test("a plugin whose creation step failed to load again fails the creation; a failed plugin with no such step and one turned off do not", async () => {
    let failed: string[] = []
    const steps = createSessionSteps({ loading: loaded, failed: () => failed, settling: async () => undefined })
    const off = steps.register("beforeCreate", "claude", () => {})
    // A reload removes the step and its replacement fails to load.
    off()
    failed = ["claude"]
    const error = await steps.beforeCreate("ses_a")?.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(SessionStepError)
    expect((error as SessionStepError).failures).toEqual([
      { plugin: "claude", message: "failed to load, so its step did not run" },
    ])
    // Still failed: the next creation fails too.
    const again = await steps.beforeCreate("ses_b")?.catch((error: unknown) => error)
    expect((again as SessionStepError).failures).toHaveLength(1)
    // Turned off (no longer failed), or another plugin failed that never had a creation step: nothing.
    failed = ["unrelated"]
    expect(steps.beforeCreate("ses_c")).toBeUndefined()
  })

  test("a fork step never rejects, and a plugin that failed to load counts as a failed step", async () => {
    const steps = createSessionSteps({ loading: loaded, failed: () => ["broken.plugin"] })
    steps.register("afterFork", "rejects", () => Promise.reject(new Error("copy failed")))
    expect(await steps.afterFork("ses_b", "ses_a")).toEqual([
      { plugin: "broken.plugin", message: "failed to load, so its step did not run" },
      { plugin: "rejects", message: "copy failed" },
    ])
  })
})

const session = (id: string) => ({
  id,
  title: id,
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
})

const messages = [
  {
    type: "assistant",
    id: "msg_b",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    finish: "stop",
    time: { created: 2, completed: 3 },
    content: [{ type: "text", text: "First answer" }],
  },
  { type: "user", id: "msg_a", text: "First prompt", time: { created: 1 } },
]

async function launch(
  input: { args?: NonNullable<Parameters<typeof createAppFixture>[0]>["args"]; fetch?: FetchHandler } = {},
) {
  const attempts: string[] = []
  const prompts: string[] = []
  const forks: string[] = []
  const known = new Map<string, ReturnType<typeof session>>([["ses_source", session("ses_source")]])
  const setup = await createAppFixture({
    width: 112,
    height: 34,
    args: input.args ?? { newSessionID: "ses_chosen" },
    config: {
      animations: false,
      tabs: { enabled: false },
      keybinds: { "session.new": "f6" },
      plugins: [fixturePlugin],
    },
    fetch: async (url, request) => {
      const custom = await input.fetch?.(url, request)
      if (custom) return custom
      if (url.pathname === "/api/agent")
        return json({
          location: { directory, project: { id: "proj_test", directory, canonical: directory } },
          data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }],
        })
      if (url.pathname === "/api/provider")
        return json({
          location: { directory, project: { id: "proj_test", directory, canonical: directory } },
          data: [{ id: "demo", name: "Demo" }],
        })
      if (url.pathname === "/api/model")
        return json({
          location: { directory, project: { id: "proj_test", directory, canonical: directory } },
          data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }],
        })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record = (await request.json()) as { id: string }
        attempts.push(record.id)
        known.set(record.id, session(record.id))
        return json({ data: session(record.id) })
      }
      if (url.pathname === "/api/session" && request.method === "GET")
        return json({ data: [...known.values()], cursor: {} })
      const fork = /^\/api\/session\/([^/]+)\/fork$/.exec(url.pathname)
      if (fork) {
        forks.push(fork[1] ?? "")
        known.set("ses_fork", session("ses_fork"))
        return json({ data: session("ses_fork") })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        prompts.push(url.pathname.split("/")[3] ?? "")
        return json({ data: {} })
      }
      if (/^\/api\/session\/ses_source\/message$/.test(url.pathname)) return json({ data: messages, cursor: {} })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      const one = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
      if (one) {
        const record = known.get(one[1] ?? "")
        return record ? json({ data: record }) : json({ message: "not found" }, { status: 404 })
      }
      return undefined
    },
  })
  return { setup, attempts, prompts, forks }
}

type Route = { type: string; sessionID?: string }
const routeOf = (steps: SessionStepsControl) => steps.context?.ui.router.current() as Route | undefined

test("a step registered through a plugin context ends with that activation", async () => {
  const steps = createSessionSteps({ loading: () => undefined, failed: () => [] })
  const owned: Dispose[] = []
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const host = {
    app: { version: "test", channel: "test" },
    client: { api: {} },
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
  } as unknown as ReturnType<typeof usePluginHost>
  const context = createPluginContext({ host, id: "fixture", options: undefined, owned, registry, steps })
  context.session.beforeCreate(() => {})
  context.session.afterFork(() => {})
  expect(steps.beforeCreate("ses_a")).toBeDefined()
  for (const dispose of owned.toReversed()) await dispose()
  expect(steps.beforeCreate("ses_a")).toBeUndefined()
  expect(steps.afterFork("ses_b", "ses_a")).toBeUndefined()
})

describe("beforeCreate", () => {
  test("runs with the new session's ID before the create request, which waits for it", async () => {
    const steps = control()
    const held = Promise.withResolvers<void>()
    steps.beforeCreate = () => held.promise
    const run = await launch()
    await using setup = run.setup
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("hello")
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => steps.calls.length === 1)
    expect(steps.calls[0]).toMatchObject({ kind: "beforeCreate", input: { sessionID: "ses_chosen" } })
    await Bun.sleep(200)
    expect(run.attempts).toEqual([])
    expect(run.prompts).toEqual([])
    held.resolve()
    await setup.waitForFrame(() => run.prompts.length === 1)
    expect(run.attempts).toEqual(["ses_chosen"])
    expect(run.prompts).toEqual(["ses_chosen"])
  })

  test("a failed step abandons the creation, restores the draft, and the retry reuses the launch ID", async () => {
    const steps = control()
    steps.beforeCreate = () => Promise.reject(new Error("PINFAIL"))
    const run = await launch()
    await using setup = run.setup
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("hello")
    setup.mockInput.pressEnter()
    // The toast gives the step's reason, and the session view, which mounts on the rolled-back
    // optimistic session, does not replace it with its own "Session not found".
    await setup.waitForFrame(
      (frame) => frame.includes("Creating a session failed") && frame.includes("PINFAIL") && frame.includes("hello"),
    )
    await Bun.sleep(600)
    expect(setup.captureCharFrame()).toContain("PINFAIL")
    expect(setup.captureCharFrame()).not.toContain("Session not found")
    expect(run.attempts).toEqual([])
    expect(run.prompts).toEqual([])
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("hello")

    steps.beforeCreate = undefined
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => run.prompts.length === 1)
    expect(steps.calls.map((call) => (call.input as { sessionID: string }).sessionID)).toEqual([
      "ses_chosen",
      "ses_chosen",
    ])
    expect(run.attempts).toEqual(["ses_chosen"])
  })
})

describe("afterFork", () => {
  test("a startup --session --fork waits for the step before the fork is shown", async () => {
    const steps = control()
    const held = Promise.withResolvers<void>()
    steps.afterFork = () => held.promise
    const run = await launch({ args: { sessionID: "ses_source", fork: true } })
    await using setup = run.setup
    await setup.ready
    await setup.waitForFrame(() => steps.calls.length === 1)
    expect(steps.calls[0]).toMatchObject({
      kind: "afterFork",
      input: { sessionID: "ses_fork", sourceID: "ses_source" },
    })
    await Bun.sleep(200)
    expect(routeOf(steps)?.sessionID).not.toBe("ses_fork")
    held.resolve()
    await setup.waitForFrame(() => routeOf(steps)?.sessionID === "ses_fork")
    expect(run.forks).toEqual(["ses_source"])
  })

  test("the /fork dialog keeps forking until the step finishes, then shows the fork", async () => {
    const steps = control()
    const held = Promise.withResolvers<void>()
    steps.afterFork = () => held.promise
    const run = await launch({ args: { sessionID: "ses_source" } })
    await using setup = run.setup
    await setup.waitForFrame((frame) => frame.includes("First answer"))
    await setup.mockInput.typeText("/fork")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => steps.calls.length === 1)
    expect(steps.calls[0]).toMatchObject({
      kind: "afterFork",
      input: { sessionID: "ses_fork", sourceID: "ses_source" },
      route: { type: "session", sessionID: "ses_source" },
    })
    await Bun.sleep(200)
    expect(setup.captureCharFrame()).toContain("Forking session")
    expect(routeOf(steps)?.sessionID).toBe("ses_source")
    held.resolve()
    await setup.waitForFrame((frame) => frame.includes("Forked session"))
    expect(routeOf(steps)?.sessionID).toBe("ses_fork")
  })

  test("a failed fork step still shows the fork, with a warning", async () => {
    const steps = control()
    steps.afterFork = () => Promise.reject(new Error("copy failed"))
    const run = await launch({ args: { sessionID: "ses_source" } })
    await using setup = run.setup
    await setup.waitForFrame((frame) => frame.includes("First answer"))
    await setup.mockInput.typeText("/fork")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("a plugin step did not complete"))
    expect(routeOf(steps)?.sessionID).toBe("ses_fork")
  })
})
