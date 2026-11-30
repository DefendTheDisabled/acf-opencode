import { afterEach, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent } from "@/runtime/server/types"
import type { AgentInfo } from "@opencode/client/promise"
import type { ModelKey } from "@/providers/models/selection"
import type {
  ActiveComposerAdapter,
  ComposerControls,
  ComposerSession,
  NewSessionComposerAdapter,
} from "@/composer/adapter"
import { ServerScope } from "@/runtime/server/scope"

// Bun does not compile Solid JSX. Compile the real context provider with the
// same presets as Vite, along with every TSX module it loads, instead of
// replacing LocalProvider's implementation.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

Bun.plugin({
  name: "selection-solid-context",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

type Commit = { agent?: string; model?: { providerID: string; id: string; variant?: string } }

type Event = { data: { sessionID: string } }

type ConfigModel = string | { providerID: string; model: string; variant?: string }

const key = (modelID: string): ModelKey => ({ providerID: "provider", modelID })

const durable = (modelID: string, variant?: string, agent = "build"): Commit => ({
  agent,
  model: { providerID: "provider", id: modelID, variant },
})

const agent = (name: string, model?: ModelKey, variant?: string): Agent => ({
  name,
  mode: "primary",
  permission: [],
  options: {},
  model,
  variant,
})

let active: ReturnType<typeof fixture>

mock.module("@solidjs/router", () => ({ useParams: () => active.state.route }))

mock.module("@/runtime/server/current", () => ({ useData: () => active.data }))

mock.module("@/runtime/server/client", () => ({ useServerSDK: () => active.sdk }))

mock.module("@/runtime/server/runtime", () => ({ useGlobal: () => ({ models: active.preferences }) }))

// Like the real provider, every read builds a new location object, and loading its info builds another.
mock.module("@/workspaces/location", () => ({
  useWorkspaceLocation: () => {
    const owner = active

    return () => ({ directory: owner.directory, loaded: owner.state.locationLoads })
  },
}))

mock.module("@/settings/model", () => ({
  useSettings: () => ({ visibility: { customAgents: () => active.state.visible } }),
}))

mock.module("@/composer/persistence", () => ({ useComposerState: () => active.prompt }))

mock.module("@/shell/state/layout", () => ({ useLayout: () => undefined }))

mock.module("@/runtime/platform/platform", () => ({
  usePlatform: () => ({
    platform: "web",
    openExternal() {},
    restart: async () => {},
    notify: async () => {},
  }),
}))

const { LocalProvider, useLocal } = await import("@/providers/models/selection")

const { ModelsProvider } = await import("@/providers/models/models")

const { Persist } = await import("@/runtime/persistence/storage")
const { flushPersisted } = await import("@/runtime/persistence/persist")

const { createMemoryComposerState } = await import("@/composer/state")

const { createComposerControls, createComposerModelSelection } = await import("@/composer/selection")
const { createComposerSubmit } = await import("@/composer/submit")
const { composerSubmitView } = await import("@/composer/machine")

const cleanups: Array<() => void> = []

afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose()),
)

function fixture(
  input: { session?: Commit; agents?: readonly (Agent | AgentInfo)[]; config?: ConfigModel; preferred?: string } = {},
) {
  const directory = `/selection-test/${crypto.randomUUID()}`

  // SAFETY: fixture transitions clear the route as well as selecting session IDs.
  const [state, set] = createStore({
    visible: true,
    configLoaded: true,
    connection: "connected",
    locationLoads: 0,
    route: { id: "ses_a" as string | undefined },
    agents: [...(input.agents ?? [agent("build"), agent("plan")])] as Array<Agent | AgentInfo> | undefined,
    config: input.config,
    sessions: Object.fromEntries([["ses_a", input.session]]),
    providers: [{ id: "provider", name: "Provider", package: "@ai-sdk/test", activation: "enabled" }],
    models: ["a", "b", "c"].map((id) => ({
      id,
      modelID: id,
      providerID: "provider",
      name: `Model ${id}`,
      settings: {},
      headers: {},
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: ["low", "high"].map((id) => ({ id, settings: {} })),
      time: { released: 1 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context: 128_000, output: 8192 },
    })),
  })

  // SAFETY: empty collections are valid preferences; tests later populate them with the declared model keys and variants.
  const [preferences, setPreferences] = createStore({
    user: [] as Array<ModelKey & { visibility: "show" | "hide" }>,
    recent: [] as ModelKey[],
    favorite: [] as ModelKey[],
    variant: (input.preferred ? { "provider/a": input.preferred } : {}) as Record<string, string>,
  })

  const events = new Map<string, Set<(event: Event) => void>>()
  const configLoads: string[] = []

  const result = {
    prompt: createMemoryComposerState(),
    directory,
    state,
    set,
    setPreferences,
    preferences: {
      store: preferences,
      set: setPreferences,
      ready: () => true,
      recent: () => preferences.recent,
      favorite: () => preferences.favorite,
    },
    data: {
      session: { get: (id: string) => state.sessions[id] },
      location: {
        agent: { list: () => state.agents, sync: async () => undefined },
        config: {
          list: () => (state.configLoaded ? [{ type: "document", info: { model: state.config } }] : undefined),
          sync: async () => {
            configLoads.push(state.connection)
          },
        },
        provider: { list: () => state.providers },
        model: { list: () => state.models },
        integration: { list: () => [] },
      },
    },
    sdk: {
      scope: ServerScope.local,
      connection: { status: () => state.connection },
      event: {
        on(type: string, handler: (event: Event) => void) {
          const handlers = events.get(type) ?? new Set()
          events.set(type, handlers)
          handlers.add(handler)

          return () => handlers.delete(handler)
        },
      },
    },
    emit(type: string, sessionID = "ses_a") {
      events.get(type)?.forEach((handler) => handler({ data: { sessionID } }))
    },
    configLoads,
    mount(draft = false, controls = false) {
      active = result
      let local!: ReturnType<typeof useLocal>
      let composer: ReturnType<typeof createComposerModelSelection> | undefined
      let ctl: ReturnType<typeof createComposerControls> | undefined

      const dispose = createRoot((dispose) => {
        createComponent(ModelsProvider, {
          directory,
          get children() {
            return createComponent(LocalProvider, {
              get children() {
                local = useLocal()

                if (draft) composer = createComposerModelSelection({ agent: local.agent.current })
                if (controls) ctl = createComposerControls()

                return null
              },
            })
          },
        })

        return dispose
      })

      cleanups.push(dispose)

      return { local, composer, controls: ctl, dispose }
    },
  }

  const target = Persist.serverWorkspace(ServerScope.local, directory, "model-selection")
  cleanups.push(() => localStorage.removeItem(`${target.storage}:${target.key}`))

  return result
}

function stored(directory: string) {
  const target = Persist.serverWorkspace(ServerScope.local, directory, "model-selection")
  const raw = localStorage.getItem(`${target.storage}:${target.key}`)

  return raw === null ? undefined : JSON.parse(raw)
}

function selection(local: ReturnType<typeof useLocal>) {
  return {
    agent: local.agent.current()?.name,
    model: local.model.current()?.id,
    variant: local.model.variant.current(),
  }
}

function submission(f: ReturnType<typeof fixture>, controls: () => ComposerControls, text: string) {
  const id = f.state.route.id
  if (!id) throw new Error("This control requires a recorded saved session, not a new-session route")
  const state = createMemoryComposerState({ prompt: text }).capture()
  const calls: string[] = []
  const notices: string[] = []
  const timeline: string[] = []
  const sent = Promise.withResolvers<void>()
  const session: ComposerSession = {
    id,
    directory: f.directory,
    current: () => f.data.session.get(id),
    admitted: () => false,
    handoff: {
      hold: () => timeline.push("hold"),
      set: () => timeline.push("set"),
      clear: () => timeline.push("clear"),
      settle: () => timeline.push("settle"),
    },
    api: {
      switchAgent: async (value) => {
        expect(value.agent).not.toBe("")
        calls.push(`agent:${value.agent}`)
      },
      switchModel: async (value) => void calls.push(`model:${value.model.id}/${value.model.variant ?? "default"}`),
      command: async () => {
        calls.push("command")
        sent.resolve()
      },
      shell: async () => void calls.push("shell"),
      revert: { commit: async () => {} },
    },
    file: { list: async () => ({ data: [] }) },
    data: {
      location: { command: { list: () => [{ name: "review" }] } },
      session: {
        setStatus() {},
        acceptSend() {},
        sequence: async (_sessionID, send, prepare) => {
          await prepare?.()
          return send()
        },
        prompt: async (value) => {
          calls.push("admit")
          await value.prepare?.()
          calls.push(`prompt:${value.metadata?.agent}`)
          sent.resolve()
          return {
            id: value.id ?? "msg_admitted",
            sessionID: value.sessionID,
            type: "user",
            time: { created: 0 },
            payload: { text: value.text },
            delivery: value.delivery ?? "steer",
          }
        },
      },
    },
  }
  const adapter: ActiveComposerAdapter = {
    kind: "active-session",
    state,
    controls,
    ready: () => true,
    working: () => false,
    session: () => session,
    interrupt: async () => void calls.push("interrupt"),
    submitted() {},
    setEditor() {},
  }
  const submit = createRoot((dispose) => {
    cleanups.push(dispose)
    return createComposerSubmit({
      adapter,
      mode: () => "normal",
      commands: () => [{ name: "review" }],
      editor: () => undefined,
      queueScroll() {},
      addToHistory() {},
      removeFromHistory() {},
      resetHistory() {},
      closePopover() {},
      notify: {
        missingSelection: () => void notices.push("missing"),
        unqueueable: () => void notices.push("unqueueable"),
        failed: (_kind, error) => void notices.push(String(error)),
      },
      comments: { capture: () => [], clear() {}, remove() {}, restore() {} },
      clientCommand: (value) => (value.startsWith("/btw ") ? () => void calls.push("client-command") : undefined),
    })
  })
  return { state, calls, notices, timeline, submit, sent: sent.promise }
}

for (const profiles of [false, true]) {
  test.each(["ordinary draft", "/review saved draft"])(
    `unknown catalog uses the native send hold, then profiles=${profiles}: %s`,
    async (text) => {
      const saved = durable("a", "high", "old")
      const f = fixture({ session: saved })
      const id = `ses_${crypto.randomUUID()}`
      f.set("sessions", id, saved)
      f.set("route", "id", id)
      f.set("agents", undefined)
      const mounted = f.mount(false, true)
      if (!mounted.controls) throw new Error("Missing native composer controls")
      expect(mounted.local.agent.resolution()).toEqual({ state: "native" })
      expect(mounted.controls().agents.current).toBe("")
      expect(mounted.controls().model.loading).toBe(true)
      const value = submission(f, mounted.controls, text)
      const pending = value.submit.submit(new Event("submit"))
      expect(composerSubmitView(value.submit.state()).held).toBe(true)
      expect(value.calls).toEqual([])
      expect(value.notices).toEqual([])
      const command = text.startsWith("/")
      // ACF: a native cold hold now appears in the timeline for steers, but commands still wait in the composer.
      expect(value.timeline).toEqual(command ? [] : ["hold"])
      expect(
        value.state
          .current()
          .map((part) => ("content" in part ? part.content : ""))
          .join(""),
      ).toBe(command ? text : "")
      f.set("agents", [
        { ...agent("build"), ...(profiles ? { roleProfiles: true } : {}) },
        { ...agent("old"), mode: "subagent", hidden: true, ...(profiles ? { roleProfiles: true } : {}) },
      ])
      await pending
      await value.sent
      expect(composerSubmitView(value.submit.state()).held).toBe(false)
      expect(value.notices).toEqual([])
      expect(value.calls.filter((call) => call.startsWith("agent:"))).toEqual(profiles ? [] : ["agent:build"])
      expect(value.calls.filter((call) => call === "command" || call.startsWith("prompt:"))).toEqual([
        text.startsWith("/") ? "command" : `prompt:${profiles ? "old" : "build"}`,
      ])
      if (profiles) expect(value.calls.some((call) => call.startsWith("model:"))).toBe(false)
    },
  )
}

test.each(["blank", "client-command", "quote"] as const)(
  "unknown catalog keeps native %s behavior without an empty-agent selection or a later replay",
  async (kind) => {
    const saved = durable("a", "high", "old")
    const f = fixture({ session: saved })
    const id = `ses_${crypto.randomUUID()}`
    f.set("sessions", id, saved)
    f.set("route", "id", id)
    f.set("agents", undefined)
    const mounted = f.mount(false, true)
    if (!mounted.controls) throw new Error("Missing native composer controls")
    const text = kind === "blank" ? "" : kind === "client-command" ? "/btw side question" : "keep this draft"
    const value = submission(f, mounted.controls, text)
    if (kind === "quote") {
      value.state.context.add({ type: "quote", text: "Selected text", commentID: "quote", comment: "typed comment" })
      const quote = value.state.context.items()[0]
      expect(await value.submit.submitComment(quote.key, "typed comment")).toBe(false)
      expect(value.state.context.items()).toContainEqual(quote)
      expect(
        value.state
          .current()
          .map((part) => ("content" in part ? part.content : ""))
          .join(""),
      ).toBe(text)
    } else await value.submit.submit(new Event("submit"))
    expect(composerSubmitView(value.submit.state()).held).toBe(false)
    expect(value.calls).toEqual(kind === "client-command" ? ["client-command"] : [])
    // The quote's existing native missing-selection notice leaves its editor/context intact; it is not a new C5 toast.
    expect(value.notices).toEqual(kind === "quote" ? ["missing"] : [])
    f.set("agents", [
      { ...agent("build"), roleProfiles: true },
      { ...agent("old"), hidden: true, roleProfiles: true },
    ])
    await Promise.resolve()
    expect(value.calls).toEqual(kind === "client-command" ? ["client-command"] : [])
  },
)

test("restores durable agents even when the agent selector is hidden", () => {
  const f = fixture({ session: durable("b", "high", "plan") })
  f.set("visible", false)
  const { local } = f.mount()
  expect(local.agent.visible()).toBe(false)
  expect(selection(local)).toEqual({ agent: "plan", model: "b", variant: "high" })
})

test.each(["a", "c"])(
  "web supersession keeps durable listed/off-list ref before display and skips implicit selection commits: %s",
  async (id) => {
    const pointer = { providerID: "provider", id: "b", variant: "high" }

    const f = fixture({
      session: durable(id, "low", "old"),
      agents: [
        {
          id: "partner",
          name: "Partner",
          mode: "primary",
          hidden: false,
          permissions: [],
          request: { settings: {}, headers: {}, body: {} },
          roleProfiles: true,
          model: pointer,
          modelProfiles: [
            { alias: "preferred", model: pointer },
            { alias: "older", model: { providerID: "provider", id: "a", variant: "high" } },
          ],
          agentResolution: { old: { agent: "partner", profile: "preferred" } },
        },
      ],
    })

    const sessionID = `ses_${crypto.randomUUID()}`
    f.set("sessions", sessionID, durable(id, "low", "old"))
    f.set("route", "id", sessionID)
    const { local, controls } = f.mount(false, true)

    if (!controls) throw new Error("Missing native composer controls")
    expect(selection(local)).toEqual({ agent: "partner", model: id, variant: "low" })
    local.agent.set("partner")
    expect(selection(local)).toEqual({ agent: "partner", model: id, variant: "low" })
    const implicit = submission(f, controls, "keep the draft and model")
    await implicit.submit.submit(new Event("submit"))
    await implicit.sent
    expect(implicit.calls).toEqual(["admit", "prompt:partner"])
    expect(implicit.notices).toEqual([])
    local.model.set(key("b"))
    expect(local.model.variant.current()).toBe("high")
    const explicit = submission(f, controls, "commit a real model choice")
    await explicit.submit.submit(new Event("submit"))
    await explicit.sent
    expect(explicit.calls).toEqual(["admit", "model:b/high", "prompt:partner"])
  },
)

test("web pointer default fills only an absent model and retirement text stays the whole error body", async () => {
  const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
  const pointer = { providerID: "provider", id: "b", variant: "high" }

  const f = fixture({
    session: { agent: "old" },
    agents: [
      {
        id: "partner",
        name: "Partner",
        mode: "primary",
        hidden: false,
        permissions: [],
        request: { settings: {}, headers: {}, body: {} },
        roleProfiles: true,
        model: { providerID: "provider", id: "a", variant: "low" },
        modelProfiles: [
          { alias: "first", model: { providerID: "provider", id: "a", variant: "low" } },
          { alias: "preferred", model: pointer },
        ],
        agentResolution: { old: { agent: "partner", profile: "preferred" }, gemini: { reason } },
      },
    ],
  })

  const { local, controls } = f.mount(false, true)

  if (!controls) throw new Error("Missing native composer controls")
  expect(selection(local)).toEqual({ agent: "partner", model: "b", variant: "high" })
  f.set("sessions", "ses_a", { agent: "gemini" })
  const failed = submission(f, controls, "do not lose this draft")
  await failed.submit.submit(new Event("submit"))
  expect(failed.calls).toEqual([])
  expect(failed.notices).toEqual([`Error: ${reason}`])
  expect(
    failed.state
      .current()
      .map((part) => ("content" in part ? part.content : ""))
      .join(""),
  ).toBe("do not lose this draft")
  local.agent.set("partner")
  expect(local.agent.current()?.name).toBe("partner")
})

test("role catalog keeps hidden saved IDs; model writes are not agent choices and explicit agent.set still wins", () => {
  const f = fixture({
    session: durable("a", "retired-effort", "old"),
    agents: [
      { ...agent("build"), roleProfiles: true },
      { ...agent("old"), roleProfiles: true, hidden: true, mode: "subagent" },
    ],
  })
  const { local } = f.mount()
  expect(selection(local)).toEqual({ agent: "old", model: "a", variant: "retired-effort" })
  expect(local.agent.list().map((agent) => agent.name)).toEqual(["build"])
  local.model.set(key("b"))
  expect(local.agent.current()?.name).toBe("old")
  local.agent.set("build")
  expect(local.agent.current()?.name).toBe("build")
})

test("role catalog defaults non-first model effort in both native web choice adapters", () => {
  const definition: Agent = {
    ...agent("build", key("a")),
    roleProfiles: true,
    modelProfiles: [{ alias: "second", model: { providerID: "provider", id: "b", variant: "high" } }],
  }
  const f = fixture({ session: durable("a"), agents: [definition] })
  const { local } = f.mount()
  local.model.set(key("b"))
  expect(local.model.variant.current()).toBe("high")
  local.model.variant.set(undefined)
  expect(local.model.variant.current()).toBeUndefined()
  f.set("route", "id", undefined)
  const draft = f.mount(true).composer!
  draft.set(key("b"))
  expect(draft.variant.current()).toBeUndefined() // saved explicit default beats the profile
})

test("profile-on unavailable durable model keeps its full retired effort reference", () => {
  const f = fixture({
    session: durable("removed", "retired-effort", "old"),
    agents: [{ ...agent("old"), roleProfiles: true, hidden: true }],
  })
  const { local } = f.mount()
  expect(local.model.key()).toEqual(key("removed"))
  expect(local.model.current()).toBeUndefined()
  expect(local.model.variant.current()).toBe("retired-effort")
})

test("profile-on native draft reference is not rewritten when its model leaves the catalog", () => {
  const f = fixture({ agents: [{ ...agent("build"), roleProfiles: true }] })
  f.set("route", "id", undefined)
  f.prompt.model.set({ ...key("removed"), variant: "retired-effort" })
  const selected = f.mount(true).composer!
  expect(selected.key()).toEqual(key("removed"))
  expect(selected.current()).toBeUndefined()
  expect(selected.variant.current()).toBe("retired-effort")
  expect(f.prompt.model.current()).toEqual({ ...key("removed"), variant: "retired-effort" })
})

test.each([false, true])(
  "a colliding derived scalar is not explicit effort in the native default choice; draft adapter %p",
  (draft) => {
    const f = fixture({
      agents: [
        {
          id: "build",
          name: "Build",
          mode: "primary",
          hidden: false,
          permissions: [],
          request: { settings: {}, headers: {}, body: {} },
          roleProfiles: true,
          model: { providerID: "provider", id: "a" },
        },
        {
          id: "plan",
          name: "Plan",
          mode: "primary",
          hidden: false,
          permissions: [],
          request: { settings: {}, headers: {}, body: {} },
          roleProfiles: true,
          model: { providerID: "provider", id: "a", variant: "high" },
          modelProfiles: [
            { alias: "one", model: { providerID: "provider", id: "a", variant: "high" } },
            { alias: "two", model: { providerID: "provider", id: "a", variant: "low" } },
          ],
        },
      ],
    })
    f.set("route", "id", undefined)
    const mounted = f.mount(draft)
    mounted.local.agent.set("plan")
    const selected = draft ? mounted.composer! : mounted.local.model
    if (draft) selected.set(key("a"))
    expect(mounted.local.agent.current()?.modelProfiles).toHaveLength(2)
    expect(selected.error?.()).toContain("Ambiguous model profile")
    selected.variant.set("low")
    expect(selected.error?.()).toBeUndefined()
    expect(selected.variant.current()).toBe("low")
    selected.variant.set(undefined)
    expect(selected.error?.()).toBeUndefined()
    expect(selected.variant.current()).toBeUndefined()
    f.set("sessions", "ses_a", durable("a", "high", "plan"))
    f.set("route", "id", "ses_a")
    expect(mounted.local.model.variant.current()).toBe("high")
  },
)

test.each(["a", "b"])(
  "ACF: an ambiguous session effort remains inherited when picking %s and leaving the role",
  async (id) => {
    const f = fixture({
      session: { agent: "build" },
      agents: [
        {
          ...agent("build", key("a")),
          roleProfiles: true,
          modelProfiles: ["a", "b"].flatMap((model) =>
            ["high", "low"].map((variant) => ({
              alias: `${model}-${variant}`,
              model: { providerID: "provider", id: model, variant },
            })),
          ),
        },
        { ...agent("plan", key("c")), roleProfiles: true },
      ],
    })
    const { local } = f.mount()
    await local.model.ready.promise
    expect(local.model.key()).toEqual(key("a"))
    expect(local.model.error?.()).toContain("Ambiguous model profile: provider/a")

    local.model.set(key(id))
    const inherited = { ...key(id), variant: { type: "inherit" } }
    flushPersisted()
    expect(stored(f.directory).session.ses_a.choice).toEqual(inherited)
    expect(local.model.error?.()).toContain(`Ambiguous model profile: provider/${id}`)

    local.agent.set("plan")
    expect(local.agent.current()?.name).toBe("plan")
    flushPersisted()
    expect(stored(f.directory).session.ses_a.choices.build).toEqual(inherited)
    local.agent.set("build")
    expect(local.model.key()).toEqual(key(id))
    expect(local.model.error?.()).toContain(`Ambiguous model profile: provider/${id}`)

    local.model.variant.set(undefined)
    flushPersisted()
    expect(stored(f.directory).session.ses_a.choice).toEqual({ ...key(id), variant: { type: "default" } })
    expect(local.model.error?.()).toBeUndefined()
  },
)

test("native Agent.Info survives web projection with both the role signal and model profiles", () => {
  const f = fixture({
    session: durable("a", "high", "old"),
    agents: [
      {
        id: "build",
        name: "Build",
        mode: "primary",
        hidden: false,
        permissions: [],
        request: { settings: {}, headers: {}, body: {} },
        roleProfiles: true,
      },
      {
        id: "old",
        name: "Old retained definition",
        mode: "subagent",
        hidden: true,
        permissions: [],
        request: { settings: {}, headers: {}, body: {} },
        roleProfiles: true,
        modelProfiles: [{ alias: "second", model: { providerID: "provider", id: "b", variant: "high" } }],
      },
    ],
  })
  const { local } = f.mount()
  expect(local.agent.current()?.name).toBe("old")
  local.model.set(key("b"))
  expect(local.model.variant.current()).toBe("high")
})

test("missing/disabled role IDs remain recorded and do not resolve to build", () => {
  const f = fixture({ session: durable("a", "high", "retired"), agents: [{ ...agent("build"), roleProfiles: true }] })
  const { local } = f.mount()
  expect(local.agent.current()).toBeUndefined()
  expect(local.agent.resolution()).toEqual({ state: "blocked", id: "retired", reason: "agent-not-found" })
  local.agent.set("build")
  expect(local.agent.current()?.name).toBe("build")
})

test.each([false, true])(
  "a persisted model-write actor snapshot is not explicit agent choice; native choices marker %p",
  async (explicit) => {
    const f = fixture({
      session: durable("a", "high", "old"),
      agents: [
        { ...agent("build"), roleProfiles: true },
        { ...agent("old"), roleProfiles: true, hidden: true },
      ],
    })
    const target = Persist.serverWorkspace(ServerScope.local, f.directory, "model-selection")
    localStorage.setItem(
      `${target.storage}:${target.key}`,
      JSON.stringify({
        session: {
          ses_a: {
            agent: "build",
            model: key("b"),
            variant: "low",
            ...(explicit ? { choices: { old: { model: key("a"), variant: "high" } } } : {}),
          },
        },
      }),
    )
    const { local } = f.mount()
    await local.model.ready.promise
    expect(local.agent.current()?.name).toBe(explicit ? "build" : "old")
    if (!explicit) {
      local.model.trackSessionCommit("ses_a", { agent: "old", model: key("b"), variant: "low" })
      f.set("sessions", "ses_a", durable("b", "low", "old"))
      f.emit("session.model.selected")
      f.set("sessions", "ses_a", durable("c", "high", "old"))
      expect(local.model.current()?.id).toBe("c")
    }
  },
)

test("waits for initial configuration and reloads it after reconnecting", () => {
  const f = fixture({ config: "provider/b" })
  f.set("configLoaded", false)
  const { local } = f.mount()
  expect(local.model.ready()).toBe(false)
  expect(local.model.current()).toBeUndefined()
  f.set("connection", "reconnecting")
  f.set("connection", "connected")
  expect(f.configLoads).toEqual(["connected", "reconnecting", "connected"])
  f.set("configLoaded", true)
  expect(local.model.ready()).toBe(true)
  expect(local.model.current()?.id).toBe("b")
})

test("new-session promotion does not mask a command's durable overrides", () => {
  const f = fixture({ session: durable("a", "low") })
  const { local } = f.mount()
  local.session.promote(f.directory, "ses_a", { agent: "build", model: key("a"), variant: "low", choices: {} })
  f.set("sessions", "ses_a", durable("b", "high", "plan"))
  expect(selection(local)).toEqual({ agent: "plan", model: "b", variant: "high" })
})

test.each(["old", "build"])(
  "ACF: new-session promotion only settles on the canonical role and same model (saved %s)",
  async (saved) => {
    const f = fixture({
      agents: [
        { ...agent("build"), roleProfiles: true },
        {
          ...agent("plan", key("b")),
          roleProfiles: true,
          agentResolution: { old: { agent: "plan", profile: "plan-default" } },
          modelProfiles: [{ alias: "plan-default", model: { providerID: "provider", id: "b" } }],
        },
      ],
    })
    f.set("route", "id", undefined)
    const { local } = f.mount()
    await local.model.ready.promise
    local.agent.set("plan")
    f.set("sessions", "ses_a", durable("b", "default", saved))
    const choices = { build: { ...key("a"), variant: { type: "inherit" as const } } }
    local.session.promote(f.directory, "ses_a", { agent: "plan", model: key("b"), variant: undefined, choices })
    f.set("route", "id", "ses_a")
    flushPersisted()
    const persisted = stored(f.directory).session.ses_a
    expect(persisted.choices).toEqual(choices)
    if (saved === "old") {
      expect(persisted.choice).toBeUndefined()
      f.set("sessions", "ses_a", durable("c", "high", "old"))
      expect(selection(local)).toEqual({ agent: "plan", model: "c", variant: "high" })
    } else {
      expect(persisted).toMatchObject({ agent: "plan", choice: { ...key("b"), variant: { type: "default" } } })
      f.set("sessions", "ses_a", durable("c", "high", "build"))
      expect(local.model.key()).toEqual(key("b"))
    }
  },
)

test("new-session drafts remember each agent's model and hand off inactive choices", () => {
  const f = fixture({ agents: [agent("build", key("a")), agent("plan", key("b"))] })
  f.set("route", "id", undefined)
  const { local, composer } = f.mount(true)

  if (!composer) throw new Error("missing draft composer")
  composer.set(key("c"))
  composer.variant.set("high")
  local.agent.set("plan")
  expect(composer.current()?.id).toBe("b")
  expect(composer.variant.current()).toBeUndefined()
  local.agent.set("build")
  expect(composer.current()?.id).toBe("c")
  expect(composer.variant.current()).toBe("high")
  local.agent.set("plan")
  const choices = composer.remembered()
  f.set("sessions", "ses_a", durable("b", undefined, "plan"))
  local.session.promote(f.directory, "ses_a", { agent: "plan", model: key("b"), variant: undefined, choices })
  f.set("route", "id", "ses_a")
  local.agent.set("build")
  expect(local.model.current()?.id).toBe("c")
})

test("a draft speed switch uses the target's legacy variant instead of its sibling's", () => {
  const f = fixture()
  f.set("route", "id", undefined)
  f.set("models", (models) => [
    ...models,
    { ...models[0], id: "a-fast", modelID: "a-fast", experimental: { speed: { base: "a", id: "fast", faster: true } } },
    {
      ...models[0],
      id: "a-ultrafast",
      modelID: "a-ultrafast",
      experimental: { speed: { base: "a", id: "ultrafast", faster: true } },
    },
  ])
  f.setPreferences("variant", "provider/a-fast", "low")
  f.setPreferences("variant", "provider/a-ultrafast", "high")
  const { composer } = f.mount(true)

  if (!composer) throw new Error("missing draft composer")
  expect(composer.current()?.id).toBe("a")
  expect(composer.variant.current()).toBe("low")
  composer.speed.set("ultrafast")
  expect(composer.current()?.id).toBe("a-ultrafast")
  expect(composer.variant.current()).toBe("high")

  composer.variant.set(undefined)
  f.setPreferences("variant", "provider/a", "high")
  composer.speed.set("fast")
  expect(composer.variant.current()).toBeUndefined()
})

test.each([
  { source: "agent", input: { agents: [agent("build", key("a"), "high")] } },
  { source: "global", input: { config: { providerID: "provider", model: "a", variant: "high" } } },
])("a draft speed switch falls back to the $source-configured variant", ({ input }) => {
  const f = fixture(input)
  f.set("route", "id", undefined)
  f.set("models", (models) => [
    ...models,
    ...["fast", "ultrafast"].map((id) => ({
      ...models[0],
      id: `a-${id}`,
      modelID: `a-${id}`,
      experimental: { speed: { base: "a", id, faster: true } },
    })),
  ])
  const { composer } = f.mount(true)

  if (!composer) throw new Error("missing draft composer")
  expect(composer.current()?.id).toBe("a")
  expect(composer.variant.current()).toBe("high")
  composer.speed.set("fast")
  expect(composer.current()?.id).toBe("a-fast")
  expect(composer.variant.current()).toBe("high")

  f.setPreferences("variant", "provider/a-ultrafast", "low")
  expect(composer.variant.current()).toBe("high")
  f.setPreferences("variant", "provider/a-fast", "low")
  expect(composer.variant.current()).toBe("low")
})

test.each([false, true])("legacy fast ID and its picker affordance follow published speed metadata=%s", (speeds) => {
  const f = fixture()
  f.set("route", "id", undefined)
  // The same real model ID is published in both modes. Only the flag-on catalog marks it as a speed.
  f.set("models", (models) => [
    ...models,
    {
      ...models[0],
      id: "a-fast",
      modelID: "a-fast",
      ...(speeds ? { experimental: { speed: { base: "a", id: "fast", faster: true } } } : {}),
    },
  ])
  const { composer } = f.mount(true)
  if (!composer) throw new Error("missing draft composer")

  expect(composer.current()?.id).toBe("a")
  expect(composer.list().some((model) => model.id === "a-fast")).toBe(!speeds)
  expect(composer.speed.list()).toEqual(speeds ? [{ id: "fast", faster: true }] : [])
  if (speeds) composer.speed.set("fast")
  else composer.set(key("a-fast"))
  expect(composer.current()?.id).toBe("a-fast")
  expect(composer.standard()?.id).toBe(speeds ? "a" : "a-fast")
  expect(composer.speed.current()).toBe(speeds ? "fast" : undefined)
})

test("a promoted draft leaves the next draft empty even when its Session is never opened", () => {
  const f = fixture()
  f.set("route", "id", undefined)
  const { local } = f.mount()
  local.agent.set("plan")
  local.model.set(key("b"))
  local.model.variant.set("high")
  local.session.promote(f.directory, "ses_a", { agent: "plan", model: key("b"), variant: "high", choices: {} })
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: undefined })
  f.set("route", "id", "ses_a")
  expect(selection(local)).toEqual({ agent: "plan", model: "b", variant: "high" })
})

test("promoting into a workspace no provider shows writes it there and only there", () => {
  const draft = fixture()
  const worktree = fixture()
  draft.set("route", "id", undefined)
  const { local } = draft.mount()
  const choices = { plan: { providerID: "provider", modelID: "c", variant: { type: "named", value: "low" } } } as const
  local.session.promote(worktree.directory, "ses_wt", { agent: "build", model: key("b"), variant: "high", choices })
  local.session.promote(worktree.directory, "ses_other", {
    agent: "build",
    model: key("a"),
    variant: undefined,
    choices,
  })
  expect(stored(worktree.directory).session).toEqual({
    ses_wt: {
      agent: "build",
      explicitAgent: false,
      choice: { providerID: "provider", modelID: "b", variant: { type: "named", value: "high" } },
      choices,
    },
    ses_other: {
      agent: "build",
      explicitAgent: false,
      choice: { providerID: "provider", modelID: "a", variant: { type: "default" } },
      choices,
    },
  })
  expect(stored(draft.directory)).toBeUndefined()

  worktree.set("route", "id", "ses_wt")
  const opened = worktree.mount().local
  expect(selection(opened)).toEqual({ agent: "build", model: "b", variant: "high" })
  opened.agent.set("plan")
  expect(selection(opened)).toEqual({ agent: "plan", model: "c", variant: "low" })
  worktree.set("route", "id", "ses_other")
  expect(selection(opened)).toEqual({ agent: "build", model: "a", variant: undefined })
  opened.agent.set("plan")
  expect(selection(opened)).toEqual({ agent: "plan", model: "c", variant: "low" })
})

test("session model picks snapshot the variant rather than following another session's preferences", () => {
  const f = fixture({ session: durable("a") })
  const { local } = f.mount()
  f.setPreferences("variant", "provider/b", "low")
  local.model.set(key("b"))
  f.setPreferences("variant", "provider/b", "high")
  expect(local.model.variant.current()).toBe("low")
})

test("remembers distinct variants for agents using the same model, scoped to the session", () => {
  const f = fixture({ session: durable("a", "low"), agents: [agent("build", key("a")), agent("plan", key("a"))] })
  const { local } = f.mount()
  local.model.variant.set("high")
  local.agent.set("plan")
  local.model.variant.set("low")
  local.agent.set("build")
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: "high" })
  local.agent.set("plan")
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "low" })

  f.set("sessions", "ses_b", durable("b", "high"))
  f.set("route", "id", "ses_b")
  expect(selection(local)).toEqual({ agent: "build", model: "b", variant: "high" })
  f.set("route", "id", "ses_a")
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "low" })
})

test("restores each agent's model and variant after provider remount", () => {
  const f = fixture({ agents: [agent("build", key("a")), agent("plan", key("b"))] })
  const first = f.mount()
  first.local.model.variant.set("high")
  first.local.agent.set("plan")
  first.local.model.set(key("c"))
  first.local.model.variant.set("low")
  first.dispose()
  const { local } = f.mount()
  expect(selection(local)).toEqual({ agent: "plan", model: "c", variant: "low" })
  local.agent.set("build")
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: "high" })
  local.agent.set("plan")
  expect(selection(local)).toEqual({ agent: "plan", model: "c", variant: "low" })
})

test("changing models drops the old variant even when both models support it", () => {
  const f = fixture({ session: durable("a", "high") })
  const { local } = f.mount()
  local.model.set(key("b"))
  expect(selection(local)).toEqual({ agent: "build", model: "b", variant: undefined })
  f.setPreferences("variant", "provider/c", "low")
  local.model.set(key("c"))
  expect(local.model.variant.current()).toBe("low")
})

test("restores durable selection ahead of agent, global, and saved variant defaults", () => {
  const f = fixture({
    session: durable("a", "low", "plan"),
    agents: [agent("build"), agent("plan", key("b"), "high")],
    config: { providerID: "provider", model: "c", variant: "high" },
    preferred: "high",
  })

  const { local } = f.mount()
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "low" })
  local.session.restore({ sessionID: "ses_a", agent: "build", model: key("c") })
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "low" })
})

test("uses historical message selection only when durable and local selection are absent", () => {
  const f = fixture()
  const { local } = f.mount()
  local.session.restore({ sessionID: "ses_b", agent: "plan", model: key("b") })
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: undefined })
  local.session.restore({ sessionID: "ses_a", agent: "plan", model: { ...key("b"), variant: "low" } })
  expect(selection(local)).toEqual({ agent: "plan", model: "b", variant: "low" })
  local.model.variant.set("high")
  local.session.restore({ sessionID: "ses_a", agent: "build", model: key("c") })
  expect(selection(local)).toEqual({ agent: "plan", model: "b", variant: "high" })
})

for (const profiles of [false, true])
  test(`new sessions and sessions without a selection prefer the agent before native defaults (profiles=${profiles})`, () => {
    const configured = { providerID: "provider", id: "b", variant: "low" }

    const definition = agent("build", key("b"), "low")

    if (profiles)
      Object.assign(definition, { roleProfiles: true, modelProfiles: [{ alias: "first", model: configured }] })

    const f = fixture({
      agents: [definition],
      config: "provider/c",
    })

    const { local } = f.mount()
    expect(selection(local)).toEqual({ agent: "build", model: "b", variant: "low" })
    f.set("route", "id", undefined)
    expect(selection(local)).toEqual({ agent: "build", model: "b", variant: "low" })
    f.set("agents", [agent("build", key("removed"))])
    expect(local.model.current()?.id).toBe("c")
    f.setPreferences("recent", [key("removed"), key("b")])
    f.set("config", "provider/removed")
    expect(local.model.current()?.id).toBe("b")
    f.setPreferences("recent", [key("removed")])
    expect(local.model.current()?.id).toBe("a")
    f.set("providers", [])
    expect(local.model.current()).toBeUndefined()
  })

test("global and agent model/variant defaults react to configuration replacement", () => {
  const f = fixture({ config: { providerID: "provider", model: "a", variant: "low" } })
  const { local } = f.mount()
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: "low" })
  f.set("config", { providerID: "provider", model: "b", variant: "high" })
  expect(selection(local)).toEqual({ agent: "build", model: "b", variant: "high" })
  f.set("agents", [agent("build", key("a"), "low")])
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: "low" })
  f.set("agents", [agent("build", key("c"), "high")])
  expect(selection(local)).toEqual({ agent: "build", model: "c", variant: "high" })
  f.set("agents", [agent("build")])
  f.set("config", "provider/b")
  expect(selection(local)).toEqual({ agent: "build", model: "b", variant: undefined })
})

test("durable and explicitly selected Default override a saved variant preference", () => {
  const f = fixture({
    session: durable("a"),
    preferred: "high",
    config: { providerID: "provider", model: "a", variant: "low" },
  })

  const { local } = f.mount()
  expect(local.model.variant.current()).toBeUndefined()
  local.model.variant.set(undefined)
  expect(f.preferences.store.variant["provider/a"]).toBe("default")
  f.set("route", "id", "ses_b")
  expect(local.model.variant.current()).toBeUndefined()
  f.set("route", "id", "ses_a")
  f.setPreferences("variant", "provider/a", "high")
  expect(local.model.variant.current()).toBeUndefined()
  f.set("route", "id", "ses_b")
  expect(local.model.variant.current()).toBe("high")
  f.set("route", "id", "ses_a")
  expect(local.model.variant.current()).toBeUndefined()
})

test("waits for both commit acknowledgments, then releases only the matching draft", () => {
  const f = fixture({ session: durable("b", "low") })
  const { local } = f.mount()
  local.agent.set("plan")
  local.model.set(key("a"))
  local.model.variant.set("high")
  local.model.trackSessionCommit("ses_a", { agent: "plan", model: key("a"), variant: "high" })
  f.set("sessions", "ses_a", durable("b", "low", "plan"))
  f.emit("session.agent.selected")
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "high" })
  f.set("sessions", "ses_a", durable("a", "high", "plan"))
  f.emit("session.model.selected")
  f.set("sessions", "ses_a", durable("c", "low", "plan"))
  expect(selection(local)).toEqual({ agent: "plan", model: "c", variant: "low" })
})

test.each(["a", "b"])("a delayed commit preserves the newer %s/low selection", (model) => {
  const f = fixture()
  const { local } = f.mount()
  local.model.set(key("a"))
  local.model.variant.set("high")
  local.model.trackSessionCommit("ses_a", { agent: "build", model: key("a"), variant: "high" })
  local.model.set(key(model))
  local.model.variant.set("low")
  f.set("sessions", "ses_a", durable("a", "high"))
  f.emit("session.model.selected")
  expect(selection(local)).toEqual({ agent: "build", model, variant: "low" })
})

test("a delayed commit preserves a newer agent even when model and variant match", () => {
  const f = fixture({ agents: [agent("build", key("a")), agent("plan", key("a"))] })
  const { local } = f.mount()
  local.model.variant.set("high")
  local.model.trackSessionCommit("ses_a", { agent: "build", model: key("a"), variant: "high" })
  local.agent.set("plan")
  f.set("sessions", "ses_a", durable("a", "high"))
  f.emit("session.model.selected")
  expect(selection(local)).toEqual({ agent: "plan", model: "a", variant: "high" })
})

test("a commit received while its session is inactive does not discard its local selection", () => {
  const f = fixture()
  const { local } = f.mount()
  local.model.set(key("a"))
  local.model.variant.set("high")
  local.model.trackSessionCommit("ses_a", { agent: "build", model: key("a"), variant: "high" })
  f.set("sessions", "ses_b", durable("b", "low"))
  f.set("route", "id", "ses_b")
  f.set("sessions", "ses_a", durable("a", "high"))
  f.emit("session.model.selected")
  expect(selection(local)).toEqual({ agent: "build", model: "b", variant: "low" })
  f.set("sessions", "ses_a", durable("c", "low"))
  f.set("route", "id", "ses_a")
  expect(selection(local)).toEqual({ agent: "build", model: "a", variant: "high" })
})

test("a commit keeps waiting for its echo when the same folder's location reloads", () => {
  const f = fixture()
  const { local } = f.mount()
  local.model.set(key("a"))
  local.model.variant.set("high")
  local.model.trackSessionCommit("ses_a", { agent: "build", model: key("a"), variant: "high" })
  f.set("locationLoads", 1)
  f.set("sessions", "ses_a", durable("a", "high"))
  f.emit("session.model.selected")
  f.set("sessions", "ses_a", durable("c", "low"))
  expect(selection(local)).toEqual({ agent: "build", model: "c", variant: "low" })
})

test("cancelling a failed commit retains the draft and does not cancel a newer commit", () => {
  const f = fixture()
  const { local } = f.mount()
  local.model.set(key("a"))
  local.model.variant.set("high")
  const cancel = local.model.trackSessionCommit("ses_a", { agent: "build", model: key("a"), variant: "high" })
  cancel()
  f.set("sessions", "ses_a", durable("a", "high"))
  f.emit("session.model.selected")
  f.set("sessions", "ses_a", durable("c", "low"))
  expect(local.model.current()?.id).toBe("a")

  local.model.set(key("b"))
  local.model.variant.set("low")
  local.model.trackSessionCommit("ses_a", { agent: "build", model: key("b"), variant: "low" })
  cancel()
  f.set("sessions", "ses_a", durable("b", "low"))
  f.emit("session.model.selected")
  f.set("sessions", "ses_a", durable("c", "high"))
  expect(selection(local)).toEqual({ agent: "build", model: "c", variant: "high" })
})

test.each([1, -1] as const)("cycles %p from outside recents to the correct end and wraps", (direction) => {
  const f = fixture({ session: durable("a") })
  f.setPreferences("recent", [key("removed"), key("b"), key("c")])
  const { local } = f.mount()
  local.model.cycle(direction)
  expect(local.model.current()?.id).toBe(direction === 1 ? "b" : "c")
  local.model.cycle(direction)
  expect(local.model.current()?.id).toBe(direction === 1 ? "c" : "b")
  local.model.cycle(direction)
  expect(local.model.current()?.id).toBe(direction === 1 ? "b" : "c")
})

// Row 4 stage 3a (a6fee87a §6.2): at 12ad, with role profiles on, a new session's composer built its identity from an
// empty session ID, which the Session ID schema refuses, so the controls threw and the first send never started. The
// controls are built as the new-session adapter builds them (new-session/composer-adapter.ts:37-38).
test.each([true, false])(
  "a brand-new session's web composer keeps native labels and sends; profiles %p",
  async (on) => {
    const build = agent("build", key("a"))
    const f = fixture({ agents: [on ? { ...build, roleProfiles: true } : build] })

    f.set("route", "id", undefined)
    active = f
    let controls!: () => ComposerControls

    const dispose = createRoot((dispose) => {
      createComponent(ModelsProvider, {
        directory: f.directory,
        get children() {
          return createComponent(LocalProvider, {
            get children() {
              const local = useLocal()
              const model = createComposerModelSelection({ agent: () => local.agent.current() })
              controls = createComposerControls({ model })

              return null
            },
          })
        },
      })

      return dispose
    })

    cleanups.push(dispose)
    // The model control is the catalog's own label; no combined `agent:model` identity.
    expect(controls().model.label).toMatchObject({ model: "Model a", provider: "Provider" })
    expect(JSON.stringify(controls())).not.toContain("build:a")
    expect(controls().agents.current).toBe("build")

    const started: Parameters<NewSessionComposerAdapter["start"]>[0][] = []

    const adapter: NewSessionComposerAdapter = {
      kind: "new-session",
      state: createMemoryComposerState({ prompt: "FIRST_SEND" }).capture(),
      ready: () => true,
      controls,
      working: () => false,
      submitted() {},
      start: async (selection) => {
        started.push(selection)

        return undefined
      },
    }

    const submit = createRoot((dispose) => {
      cleanups.push(dispose)

      return createComposerSubmit({
        adapter,
        mode: () => "normal",
        commands: () => [],
        editor: () => undefined,
        queueScroll() {},
        addToHistory() {},
        removeFromHistory() {},
        resetHistory() {},
        closePopover() {},
        notify: { missingSelection() {}, unqueueable() {}, failed() {} },
        comments: { capture: () => [], clear() {}, remove() {}, restore() {} },
      })
    })

    await submit.submit(new Event("submit"))
    expect(started).toMatchObject([{ agent: "build", model: key("a") }])
  },
)
