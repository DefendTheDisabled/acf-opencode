import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { createPluginContext, type Dispose, type Registry, type usePluginHost } from "../src/plugin/api"
import {
  createAttachableSessionSteps,
  createSessionSteps,
  SESSION_STEP_TIMEOUT_MS,
  SESSION_STEP_WAIT_MS,
  PLUGINS_UNAVAILABLE,
  SessionStepError,
  STARTUP_WARNING,
  UNAVAILABLE_WARNING,
} from "../src/plugin/steps"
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

  test("a startup that does not finish in time, or cannot be known, lets the creation proceed with a warning once the session exists; the fork is warned", async () => {
    const cases = [
      { make: () => new Promise<void>(() => {}), warning: STARTUP_WARNING, fork: "still starting" },
      {
        make: () => Promise.reject(new Error(PLUGINS_UNAVAILABLE)),
        warning: UNAVAILABLE_WARNING,
        fork: PLUGINS_UNAVAILABLE,
      },
    ]
    for (const item of cases) {
      const startup = item.make()
      startup.catch(() => undefined)
      const warned: string[] = []
      const steps = createSessionSteps({
        loading: () => startup,
        failed: none,
        waitMs: 20,
        warn: (message) => warned.push(message),
      })
      const ran: string[] = []
      steps.register("beforeCreate", "present", (input) => {
        ran.push(input.sessionID)
      })
      // The present step still ran; the creation goes on without the steps it waited for.
      await steps.beforeCreate("ses_a")
      expect(ran).toEqual(["ses_a"])
      // The warning says the session was created, so it waits until it was.
      expect(warned).toEqual([])
      steps.created("ses_a")
      expect(warned).toEqual([item.warning])
      steps.created("ses_a")
      expect(warned).toHaveLength(1)
      const fork = await steps.afterFork("ses_b", "ses_a")
      expect(fork).toHaveLength(1)
      expect(fork?.[0]?.plugin).toBe("plugin startup")
      // Once a wait ran out the fork does not wait again; one that cannot be known says so.
      expect(fork?.[0]?.message).toBe(item.fork)
    }
  })

  test("a creation that fails after its steps shows no warning", async () => {
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: () => Promise.reject(new Error(PLUGINS_UNAVAILABLE)),
      failed: none,
      warn: (message) => warned.push(message),
    })
    await steps.beforeCreate("ses_a")
    steps.dropped("ses_a")
    steps.created("ses_a")
    expect(warned).toEqual([])
  })

  test("after a startup wait runs out once, later creations do not wait again but still warn until startup ends", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: () => loading,
      failed: none,
      waitMs: 300,
      warn: (message) => warned.push(message),
    })
    steps.register("beforeCreate", "present", () => {})
    const first = performance.now()
    await steps.beforeCreate("ses_a")
    steps.created("ses_a")
    expect(performance.now() - first).toBeGreaterThanOrEqual(250)
    const second = performance.now()
    await steps.beforeCreate("ses_b")
    steps.created("ses_b")
    expect(performance.now() - second).toBeLessThan(150)
    expect(warned).toEqual([STARTUP_WARNING, STARTUP_WARNING])
    // Startup over: nothing waits or warns.
    loading = undefined
    startup.resolve()
    await steps.beforeCreate("ses_c")
    steps.created("ses_c")
    expect(warned).toHaveLength(2)
  })

  test("a present step that refuses while startup runs out still abandons the creation, and only the refusal is reported", async () => {
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: () => new Promise<void>(() => {}),
      failed: none,
      waitMs: 20,
      warn: (message) => warned.push(message),
    })
    steps.register("beforeCreate", "refuses", () => Promise.reject(new Error("no pin")))
    const error = await steps.beforeCreate("ses_a")?.catch((error: unknown) => error)
    expect((error as SessionStepError).failures).toEqual([{ plugin: "refuses", message: "no pin" }])
    expect(steps.abandoned("ses_a")).toBe(true)
    // No warning that the session was created: it was not.
    steps.created("ses_a")
    expect(warned).toEqual([])
  })

  test("the startup wait has its own bound, longer than a step's", async () => {
    const startup = Promise.withResolvers<void>()
    let loading: Promise<void> | undefined = startup.promise
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: () => loading,
      failed: none,
      timeoutMs: 20,
      waitMs: 2_000,
      warn: (message) => warned.push(message),
    })
    const pending = steps.beforeCreate("ses_a")
    const log: string[] = []
    steps.register("beforeCreate", "late", (input) => {
      log.push(input.sessionID)
    })
    // Longer than a step may take, well within the wait.
    await Bun.sleep(150)
    loading = undefined
    startup.resolve()
    await pending
    expect(log).toEqual(["ses_a"])
    expect(warned).toEqual([])
    expect(SESSION_STEP_WAIT_MS).toBeGreaterThanOrEqual(15_000)
    expect(SESSION_STEP_TIMEOUT_MS).toBe(5_000)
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

  test("a plugin whose creation step failed to load again lets creations proceed, warning on each; a failed plugin with no such step and one turned off do not warn", async () => {
    let failed: string[] = []
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: loaded,
      failed: () => failed,
      settling: async () => undefined,
      warn: (message) => warned.push(message),
    })
    const off = steps.register("beforeCreate", "claude", () => {})
    // A reload removes the step and its replacement fails to load.
    off()
    failed = ["claude"]
    const lost =
      "claude failed to load, so its new-session step didn't run; new sessions are created without it until it loads. Check /plugins."
    await steps.beforeCreate("ses_a")
    steps.created("ses_a")
    expect(warned).toEqual([lost])
    expect(steps.abandoned("ses_a")).toBe(false)
    // Still failed: the next creation proceeds and warns again.
    await steps.beforeCreate("ses_b")
    steps.created("ses_b")
    expect(warned).toEqual([lost, lost])
    // Turned off (no longer failed), or another plugin failed that never had a creation step: nothing.
    failed = ["unrelated"]
    expect(steps.beforeCreate("ses_c")).toBeUndefined()
    expect(warned).toHaveLength(2)
  })

  test("a reload that does not settle in time lets the creation proceed, naming the plugin", async () => {
    const warned: string[] = []
    const steps = createSessionSteps({
      loading: loaded,
      failed: none,
      settling: () => new Promise<void>(() => {}),
      waitMs: 20,
      warn: (message) => warned.push(message),
    })
    const off = steps.register("beforeCreate", "claude", () => {})
    off()
    await steps.beforeCreate("ses_a")
    steps.created("ses_a")
    expect(warned).toEqual(["claude was still reloading; this session was created without its new-session step."])
    expect(steps.abandoned("ses_a")).toBe(false)
  })

  test("the TUI's runner hands its warnings to the attached plugin source", async () => {
    const steps = createAttachableSessionSteps({ waitMs: 20 })
    const warned: string[] = []
    const detach = steps.attach({
      loading: () => new Promise<void>(() => {}),
      failed: () => [],
      settling: async () => undefined,
      warn: (message) => warned.push(message),
    })
    await steps.beforeCreate("ses_a")
    steps.created("ses_a")
    expect(warned).toEqual([STARTUP_WARNING])
    detach()
    // Detached: no plugins, so nothing waits and nothing warns.
    expect(steps.beforeCreate("ses_b")).toBeUndefined()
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
  input: {
    args?: NonNullable<Parameters<typeof createAppFixture>[0]>["args"]
    fetch?: FetchHandler
    idleTimeout?: number
    // The fixture plugin reaches the TUI only through the server's plugin list (not config.plugins).
    serverOnly?: boolean
  } = {},
) {
  const attempts: string[] = []
  const prompts: string[] = []
  const forks: string[] = []
  const known = new Map<string, ReturnType<typeof session>>([["ses_source", session("ses_source")]])
  const setup = await createAppFixture({
    width: 112,
    height: 34,
    args: input.args ?? { newSessionID: "ses_chosen" },
    idleTimeout: input.idleTimeout,
    config: {
      animations: false,
      tabs: { enabled: false },
      keybinds: { "session.new": "f6" },
      plugins: input.serverOnly ? [] : [fixturePlugin],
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

describe("beforeCreate while plugins are still starting", () => {
  const where = { directory, project: { id: "proj_test", directory, canonical: directory } }
  const builtin = {
    id: "fixture-builtin",
    source: { type: "builtin" },
    state: { status: "active" },
    features: { server: true },
  }
  // The fixture plugin as a server lists a combined plugin whose package the server installed late. The server lists a
  // local plugin by its directory, where clients resolve their own part (core plugin/module.ts since v2.2.5).
  const discovered = {
    id: "fixture.session-steps",
    source: { type: "local", path: fixturePlugin },
    state: { status: "active" },
    features: { server: true, tui: true },
  }

  test("startup is not over until the server's plugin activation has settled, every batch; a step from a plugin listed only then runs before the create request", async () => {
    const steps = control()
    const order: string[] = []
    steps.beforeCreate = () => void order.push("step")
    const activation = Promise.withResolvers<void>()
    let settled = false
    const run = await launch({
      serverOnly: true,
      idleTimeout: 0,
      fetch: async (url, request) => {
        // The server's integration list answers once its plugin activation has settled.
        if (url.pathname === "/api/integration") await activation.promise
        // Until then the inventory holds only the first batch (built-ins), as a supervisor that is
        // still installing a package lists it.
        if (url.pathname === "/api/plugin")
          return json({ location: where, data: settled ? [builtin, discovered] : [builtin] })
        if (url.pathname === "/api/session" && request.method === "POST") order.push("create")
        return undefined
      },
    })
    await using setup = run.setup
    using _release = { [Symbol.dispose]: () => activation.resolve() }
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("hello")
    setup.mockInput.pressEnter()
    await Bun.sleep(1_000)
    // The non-empty first inventory did not end startup: the creation still waits.
    expect(order).toEqual([])
    expect(run.attempts).toEqual([])
    settled = true
    activation.resolve()
    await setup.waitForFrame(() => run.prompts.length === 1)
    expect(order).toEqual(["step", "create"])
    expect(steps.calls[0]).toMatchObject({ kind: "beforeCreate", input: { sessionID: "ses_chosen" } })
    expect(setup.captureCharFrame()).not.toContain("Plugins were still starting")
  })

  // Either read of the check can fail: the activation barrier (integration list) or the plugin list after it.
  test.each(["/api/integration", "/api/plugin"])(
    "when %s cannot be read, the session is created at once with a warning; a later successful check ends startup",
    async (unreadable) => {
      const steps = control()
      let failing = true
      const run = await launch({
        serverOnly: true,
        fetch: async (url) => {
          if (url.pathname === unreadable && failing) return json({ message: "unavailable" }, { status: 500 })
          if (url.pathname === "/api/plugin")
            return json({ location: where, data: failing ? [builtin] : [builtin, discovered] })
          return undefined
        },
      })
      await using setup = run.setup
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("Demo Model"))
      await setup.mockInput.typeText("hello")
      setup.mockInput.pressEnter()
      const sent = performance.now()
      await setup.waitForFrame(() => run.prompts.length === 1)
      // No wait for a list that cannot be read, and no abandoned creation: a warning once it exists.
      expect(performance.now() - sent).toBeLessThan(SESSION_STEP_WAIT_MS / 3)
      await setup.waitForFrame((frame) => frame.includes("OpenCode could not list its plugins"))
      expect(run.attempts).toEqual(["ses_chosen"])
      expect(steps.calls).toEqual([])
      // The server can answer again: the next check ends startup, and the plugin's step runs.
      failing = false
      setup.events.emit({ id: "evt_plugins", created: 1, type: "plugin.updated", data: {} })
      await Bun.sleep(1_500)
      setup.mockInput.pressKey("F6")
      await setup.renderOnce()
      await setup.mockInput.typeText("again")
      setup.mockInput.pressEnter()
      await setup.waitForFrame(() => run.prompts.length === 2)
      expect(steps.calls.map((call) => call.kind)).toEqual(["beforeCreate"])
      expect((steps.calls[0]?.input as { sessionID: string }).sessionID).toBe(run.attempts[1])
    },
  )

  test("a warning earned by a creation whose create request then fails is not shown when the retry succeeds", async () => {
    const steps = control()
    let failing = true
    let creates = 0
    const run = await launch({
      serverOnly: true,
      fetch: async (url, request) => {
        if (url.pathname === "/api/integration" && failing) return json({ message: "unavailable" }, { status: 500 })
        if (url.pathname === "/api/plugin")
          return json({ location: where, data: failing ? [builtin] : [builtin, discovered] })
        // The first create request fails after the steps earned the unreadable-list warning.
        if (url.pathname === "/api/session" && request.method === "POST" && creates++ === 0)
          return json({ message: "create failed" }, { status: 500 })
        return undefined
      },
    })
    await using setup = run.setup
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("hello")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Creating a session failed") && frame.includes("hello"))
    expect(setup.captureCharFrame()).not.toContain("OpenCode could not list its plugins")
    // Startup recovers, and the retry under the same launch ID succeeds: no stale warning.
    failing = false
    setup.events.emit({ id: "evt_plugins", created: 1, type: "plugin.updated", data: {} })
    await Bun.sleep(1_500)
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => run.prompts.length === 1)
    expect(run.prompts).toEqual(["ses_chosen"])
    expect(steps.calls.map((call) => (call.input as { sessionID: string }).sessionID)).toEqual(["ses_chosen"])
    await Bun.sleep(600)
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("OpenCode could not list its plugins")
  })

  // Takes the real wait (SESSION_STEP_WAIT_MS): the server's plugin activation is held past it.
  test("when the wait runs out, the session is created anyway, the present step ran, and a warning says so", async () => {
    const steps = control()
    const inventory = Promise.withResolvers<void>()
    // The fixture server would otherwise drop the held request after 10 idle seconds.
    const run = await launch({
      idleTimeout: 0,
      fetch: async (url) => {
        if (url.pathname === "/api/integration") await inventory.promise
        return undefined
      },
    })
    await using setup = run.setup
    // Disposed first: the held request must end before the fixture server can stop.
    using _release = { [Symbol.dispose]: () => inventory.resolve() }
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("hello")
    setup.mockInput.pressEnter()
    // Durations here use the monotonic clock: a host can step the wall clock mid-wait (seen on WSL2 under load).
    const sent = performance.now()
    // The fixture plugin loaded with the first reconcile, so its step starts at once.
    await setup.waitForFrame(() => steps.calls.length === 1)
    await Bun.sleep(1_000)
    expect(run.attempts).toEqual([])
    let warned = false
    while (performance.now() - sent < SESSION_STEP_WAIT_MS + 5_000 && !(run.attempts.length && warned)) {
      await Bun.sleep(100)
      await setup.renderOnce()
      warned ||= setup.captureCharFrame().includes("Plugins were still starting")
    }
    expect(run.attempts).toEqual(["ses_chosen"])
    expect(warned).toBe(true)
    expect(performance.now() - sent).toBeGreaterThanOrEqual(SESSION_STEP_WAIT_MS - 500)
    await setup.waitForFrame(() => run.prompts.length === 1)
    expect(run.prompts).toEqual(["ses_chosen"])
  }, 40_000)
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
