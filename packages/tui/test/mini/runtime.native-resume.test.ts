import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import {
  createSessionTransport,
  formatUnknownError,
  type SessionTransport,
  type SessionTurnInput,
} from "../../src/mini/stream-v2.transport"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import { createEventStream, createFetch } from "../fixture/tui-client"
import type { FooterEvent, MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"

afterEach(() => mock.restore())

// Exercise actual runtime/transport; SDK requests and simulated native selection writes are different evidence.
test.each([
  {
    name: "listed 6.1 profile low",
    preferred: "gpt-6.1-sol",
    stored: undefined,
    preference: "high",
    choice: false,
    effort: "high",
    fill: true,
  },
  {
    name: "unlisted 6.1 versus preferred 6.2/max",
    preferred: "gpt-6.2-sol",
    stored: undefined,
    preference: "high",
    choice: false,
    effort: "high",
    fill: true,
  },
  {
    name: "stored low defeats preference high",
    preferred: "gpt-6.2-sol",
    stored: "low",
    preference: "high",
    choice: false,
    effort: "low",
    fill: false,
  },
  {
    name: "missing preference is not profile low",
    preferred: "gpt-6.1-sol",
    stored: undefined,
    preference: undefined,
    choice: false,
    effort: undefined,
    fill: false,
  },
  {
    name: "missing preference is not a preferred 6.2/max default",
    preferred: "gpt-6.2-sol",
    stored: undefined,
    preference: undefined,
    choice: false,
    effort: undefined,
    fill: false,
  },
  {
    name: "real 6.2 model choice remains explicit",
    preferred: "gpt-6.2-sol",
    stored: undefined,
    preference: "high",
    choice: true,
    effort: "max",
    fill: false,
  },
  {
    name: "already-durable high choice ends without a native ACK",
    preferred: "gpt-6.2-sol",
    stored: "high",
    preference: "high",
    choice: "satisfied",
    effort: "high",
    fill: false,
  },
  {
    name: "missing durable effort satisfies a native default choice",
    preferred: "gpt-6.2-sol",
    stored: undefined,
    preference: undefined,
    choice: "satisfied",
    effort: undefined,
    fill: false,
  },
  {
    name: "stored native default satisfies missing picker effort without being rewritten",
    preferred: "gpt-6.2-sol",
    stored: "default",
    preference: "high",
    choice: "satisfied",
    effort: undefined,
    fill: false,
  },
])("alias resume preserves independent native fill through real transport: $name", async (arm) => {
  const stream = createEventStream()
  const wire = createFetch(undefined, stream)
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test", fetch: wire.fetch })
  const ui = createFooterApiFixture()
  const catalog = Promise.withResolvers<void>()
  const acknowledged = Promise.withResolvers<void>()
  const modelAcknowledged = Promise.withResolvers<void>()
  const idle = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const failure = Promise.withResolvers<never>()
  const requests: Array<
    { type: "agent"; agent: string } | { type: "model"; model: { providerID: string; id: string; variant?: string } }
  > = []
  const modelWrites: Array<{ providerID: string; id: string; variant?: string }> = []
  const prompts: string[] = []
  const current: { agent: string; model: { providerID: string; id: string; variant?: string } } = {
    agent: "old",
    model: { providerID: "openai", id: "gpt-6.1-sol", variant: arm.stored },
  }
  const location = { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } }
  const models = [
    catalogModel({ id: "gpt-6.1-sol", providerID: "openai", variants: ["low", "high"] }),
    catalogModel({ id: "gpt-6.2-sol", providerID: "openai", variants: ["low", "high", "max"] }),
  ]
  const preferred = {
    providerID: "openai",
    id: arm.preferred,
    variant: arm.preferred === "gpt-6.1-sol" ? "low" : "max",
  }
  const explicit = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
  const lists = stubCatalogLists(sdk, { providers: [catalogProvider("openai", "OpenAI")], models })
  lists.model.mockImplementation(async () => {
    await catalog.promise
    return { location, data: models } as never
  })
  lists.agent.mockResolvedValue({
    location,
    data: [
      {
        id: "partner",
        name: "Partner",
        mode: "primary",
        hidden: false,
        permissions: [],
        roleProfiles: true,
        model: preferred,
        modelProfiles: [
          { alias: "preferred", model: preferred },
          ...(arm.preferred === "gpt-6.1-sol" ? [{ alias: "explicit", model: explicit }] : []),
        ],
        agentResolution: { old: { agent: "partner", profile: "preferred" } },
      },
    ],
  } as never)
  spyOn(sdk.session, "get").mockImplementation(
    async () =>
      ({
        id: "ses_native_alias",
        projectID: "project",
        title: "Alias",
        location,
        agent: current.agent,
        model: { ...current.model },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 1 },
      }) as never,
  )
  spyOn(sdk.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
  spyOn(sdk.session, "list").mockResolvedValue({ location, data: [] } as never)
  spyOn(sdk.permission, "list").mockResolvedValue([] as never)
  spyOn(sdk.session.form, "list").mockResolvedValue([] as never)
  spyOn(sdk.form, "list").mockResolvedValue({ location, data: [] } as never)
  spyOn(sdk.session, "active").mockResolvedValue({} as never)
  spyOn(sdk.session.inbox, "list").mockResolvedValue([] as never)
  spyOn(sdk.experimental.session, "wait").mockResolvedValue(undefined as never)
  let seq = 0
  const acknowledgeModel = (model: typeof current.model) => {
    current.model = { ...model }
    stream.emit({
      id: `evt_model_${++seq}`,
      type: "session.model.selected",
      created: seq,
      durable: { aggregateID: "ses_native_alias", seq, version: 1 },
      data: { sessionID: "ses_native_alias", model: { ...model } },
    })
  }
  const acknowledgeAgent = () => {
    // Fixture acknowledgment of Core primary preparation, not a client standalone agent request.
    current.agent = "partner"
    stream.emit({
      id: `evt_agent_${++seq}`,
      type: "session.agent.selected",
      created: seq,
      durable: { aggregateID: "ses_native_alias", seq, version: 1 },
      data: { sessionID: "ses_native_alias", agent: "partner" },
    })
  }
  spyOn(sdk.session, "switchAgent").mockImplementation(async (input) => {
    requests.push({ type: "agent", agent: input.agent })
    current.agent = input.agent
    return undefined as never
  })
  spyOn(sdk.session, "switchModel").mockImplementation(async (input) => {
    requests.push({ type: "model", model: { ...input.model } })
    // Native Session.switchModel returns without a write OR ACK for this exact native-equivalent full ref.
    if (
      current.model.providerID === input.model.providerID &&
      current.model.id === input.model.id &&
      (current.model.variant ?? "default") === (input.model.variant ?? "default")
    )
      return undefined as never
    modelWrites.push({ ...input.model })
    acknowledgeModel(input.model)
    return undefined as never
  })
  spyOn(sdk.session, "prompt").mockImplementation(async (input) => {
    prompts.push(input.text ?? "")
    // Keep the durable agent legacy across two sends for intent-lifetime arms; no canonical ACK can hide a loop.
    if (prompts.length === 1 && arm.choice === false) acknowledgeAgent()
    return {
      id: input.id,
      sessionID: "ses_native_alias",
      type: "user",
      payload: { text: input.text },
      delivery: input.delivery ?? "steer",
      time: { created: 1 },
    } as never
  })
  let settled = 0
  const event = ui.api.event.bind(ui.api)
  ui.api.event = (next) => {
    event(next)
    if (next.type === "catalog") catalog.resolve()
    if (next.type === "agent" && next.agent === "partner") acknowledged.resolve()
    if (next.type === "turn.idle") idle[settled++]?.resolve()
  }
  const append = ui.api.append.bind(ui.api)
  ui.api.append = (next) => {
    append(next)
    if (next.kind === "error") failure.reject(new Error(next.text))
  }
  const host: MiniHost = {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write() {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: { sigint: { subscribe: () => () => {} }, sigusr2: { subscribe: () => () => {} } },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async (model) => (model?.modelID === "gpt-6.1-sol" ? arm.preference : undefined),
      saveVariant: async () => {},
    },
  }
  let lifecycle!: LifecycleInput
  const task = runInteractiveDeferredMode(
    {
      host,
      sdk,
      directory: "/tmp",
      agent: undefined,
      model: undefined,
      variant: undefined,
      files: [],
      target: async () => ({
        sessionID: "ses_native_alias",
        location,
        agent: "old",
        model: { providerID: "openai", modelID: "gpt-6.1-sol" },
        variant: arm.stored,
        resume: true,
      }),
    },
    {
      createRuntimeLifecycle: async (input) => {
        lifecycle = input
        return {
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme() {},
          setTitle() {},
          resetForReplay: async () => {},
          close: async () => {},
        }
      },
      streamTransport: Promise.resolve({
        createSessionTransport: (input: Parameters<typeof createSessionTransport>[0]) =>
          createSessionTransport({
            ...input,
            onSelection: (patch) => {
              input.onSelection?.(patch)
              if (patch.model) modelAcknowledged.resolve()
            },
          }),
        formatUnknownError,
      }),
    },
  )
  try {
    await catalog.promise
    await ui.promptReady
    if (arm.choice === true) await lifecycle.onModelSelect?.({ providerID: "openai", modelID: "gpt-6.2-sol" })
    const picked = arm.choice === "satisfied" ? await lifecycle.onVariantSelect?.(arm.effort) : undefined
    ui.submit("first")
    // Admission/idle proves the SDK selection calls have returned; missing-write mutants must fail before ACK waits.
    await Promise.race([idle[0]!.promise, failure.promise])
    const selected = {
      providerID: "openai",
      id: arm.choice === true ? "gpt-6.2-sol" : "gpt-6.1-sol",
      variant: arm.effort,
    }
    const written = arm.fill || arm.choice === true
    const expected = written ? selected : { providerID: "openai", id: "gpt-6.1-sol", variant: arm.stored }
    expect(requests).toEqual(written ? [{ type: "model", model: selected }] : [])
    expect(modelWrites).toEqual(written ? [selected] : [])
    expect(current.model).toEqual(expected)
    // Still observe the real callback before any second send: no timing assumption may stand in for intent reset.
    await Promise.race([
      Promise.all([
        arm.choice === false ? acknowledged.promise : Promise.resolve(),
        written ? modelAcknowledged.promise : Promise.resolve(),
      ]),
      failure.promise,
    ])
    if (arm.choice === "satisfied") expect(picked).toMatchObject({ variant: arm.effort })
    if (arm.choice !== "satisfied")
      expect(ui.events.filter((item) => item.type === "variants").at(-1)).toMatchObject({ current: arm.effort })
    if (arm.choice === "satisfied") {
      // An external model ACK must replace the now-ended choice, not resurrect that stale draft on the next send.
      // This baseline update is distinct from SDK-requested modelWrites; it does not execute real Core.
      acknowledgeModel(explicit)
      await Promise.race([modelAcknowledged.promise, failure.promise])
    }
    const nextModel = arm.choice === "satisfied" ? explicit : selected
    const before = requests.length
    ui.submit("second")
    await Promise.race([idle[1]!.promise, failure.promise])
    if (arm.choice !== false) {
      expect(current.agent).toBe("old")
      // A real different model wrote once; a satisfied choice wrote zero times. Both intents have ended.
      expect(requests).toHaveLength(before)
      expect(modelWrites).toEqual(written ? [selected] : [])
      expect(current.model).toEqual(nextModel)
      acknowledgeAgent()
      await Promise.race([acknowledged.promise, failure.promise])
      ui.submit("third")
      await Promise.race([idle[2]!.promise, failure.promise])
    }
    expect(requests.filter((item) => item.type === "agent")).toEqual([{ type: "agent", agent: "partner" }])
    expect(requests.filter((item) => item.type === "model").at(-1)).toEqual({ type: "model", model: nextModel })
    // Canonical direct-ID native requests may recur, but the unchanged model setter emits no new write/ACK.
    expect(modelWrites).toEqual(written ? [selected] : [])
    expect(prompts).toEqual(arm.choice === false ? ["first", "second"] : ["first", "second", "third"])
    expect(current.model).toEqual(arm.choice === "satisfied" ? explicit : expected)
  } finally {
    ui.api.close()
    await task
    stream.disconnect()
  }
})

// The on-path arms carry the auditor's narrow probe: saved preference high, profile default low, stored low or absent.
for (const arm of [
  { name: "native", profiles: false, stored: undefined, initial: [false, true] },
  { name: "profiles missing effort", profiles: true, stored: undefined, initial: [true] },
  { name: "profiles stored low", profiles: true, stored: "low", initial: [true] },
] as const) {
  for (const order of ["agents-first", "agents-late"] as const) {
    for (const initial of arm.initial) {
      test(`resume keeps native stored-or-filled effort: ${arm.name}, ${order}, initial=${initial}`, async () => {
        const effort = arm.stored ?? "high"
        const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
        const events: FooterEvent[] = []
        const ui = createFooterApiFixture({ events })
        const catalog = Promise.withResolvers<void>()
        const agents = Promise.withResolvers<void>()
        const progress = Promise.withResolvers<"admitted" | "compact" | "blocked">()
        const calls: SessionTurnInput[] = []
        const compact: string[] = []
        const providers = [catalogProvider("openai", "OpenAI")]
        const models = [
          catalogModel({ id: "gpt-5", providerID: "openai", name: "Little Frank", variants: ["low", "high"] }),
        ]
        const lists = stubCatalogLists(sdk, { providers, models })
        lists.model.mockImplementation(async () => {
          if (order === "agents-first") await catalog.promise
          return { location: { directory: "/tmp" }, data: models } as never
        })
        if (order === "agents-first") agents.resolve()
        lists.agent.mockImplementation(async () => {
          await agents.promise
          return {
            location: { directory: "/tmp" },
            data: [
              {
                id: "review",
                name: "Review",
                mode: "primary",
                hidden: false,
                permissions: [],
                ...(arm.profiles
                  ? {
                      roleProfiles: true,
                      modelProfiles: [
                        { alias: "standard", model: { providerID: "openai", id: "gpt-5", variant: "low" } },
                      ],
                    }
                  : {}),
              },
            ],
          } as never
        })
        spyOn(sdk.session, "get").mockResolvedValue({
          id: "ses_native_resume",
          projectID: "project",
          title: "Resume",
          agent: "review",
          model: { providerID: "openai", id: "gpt-5", ...(arm.stored ? { variant: arm.stored } : {}) },
          location: { directory: "/tmp" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
        } as never)
        spyOn(sdk.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
        spyOn(sdk.session, "compact").mockImplementation(async (input) => {
          compact.push(input.sessionID)
          progress.resolve("compact")
          return undefined as never
        })
        const event = ui.api.event.bind(ui.api)
        ui.api.event = (next) => {
          event(next)
          if (next.type === "catalog") catalog.resolve()
          if (next.type === "stream.patch" && next.patch.status?.startsWith("Agent ")) progress.resolve("blocked")
        }
        const host: MiniHost = {
          version: "local",
          terminal: { stdin: process.stdin },
          platform: "linux",
          stdout: { write() {} },
          files: { readText: async () => "" },
          editor: { open: async () => undefined },
          paths: { home: "/home/test" },
          signals: { sigint: { subscribe: () => () => {} }, sigusr2: { subscribe: () => () => {} } },
          startup: { showTiming: false, now: () => 0 },
          diagnostics: {},
          preferences: {
            resolveVariant: async (model) => (model?.modelID === "gpt-5" ? "high" : undefined),
            saveVariant: async () => {},
          },
        }
        const transport: SessionTransport = {
          runPromptTurn: async (input, admitted) => {
            calls.push(input)
            admitted?.()
            progress.resolve("admitted")
          },
          admitPromptTurn: async (input) => {
            calls.push(input)
            progress.resolve("admitted")
          },
          waitForIdle: async () => {},
          interruptActiveTurn: async () => {},
          selectSubagent: () => {},
          replayOnResize: async () => false,
          close: async () => {},
        }
        const task = runInteractiveDeferredMode(
          {
            host,
            sdk,
            directory: "/tmp",
            target: async () => ({
              sessionID: "ses_native_resume",
              agent: "review",
              model: { providerID: "openai", modelID: "gpt-5" },
              variant: undefined,
              resume: true,
              location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
            }),
            agent: "review",
            model: undefined,
            variant: undefined,
            files: [],
            ...(initial ? { initialInput: "initial prompt" } : {}),
          },
          {
            createRuntimeLifecycle: async () => ({
              footer: ui.api,
              onResize: () => () => {},
              refreshTheme() {},
              setTitle() {},
              resetForReplay: async () => {},
              close: async () => {},
            }),
            streamTransport: Promise.resolve({
              createSessionTransport: async () => transport,
              formatUnknownError: (error: unknown) => String(error),
            }),
          },
        )
        try {
          await ui.promptReady
          if (!initial) ui.submit("/compact")
          expect(await progress.promise).toBe(initial ? "admitted" : "compact")
          expect(calls).toHaveLength(initial ? 1 : 0)
          if (initial)
            expect(calls[0]).toMatchObject({
              agent: "review",
              model: { providerID: "openai", modelID: "gpt-5" },
              variant: effort,
              prompt: { text: "initial prompt" },
            })
          expect(compact).toEqual(initial ? [] : ["ses_native_resume"])
          // In the late case the exact-ID admission/Compact must occur BEFORE the catalog is released.
          agents.resolve()
          await catalog.promise
        } finally {
          agents.resolve()
          ui.api.close()
          await task
        }
        expect(calls).toHaveLength(initial ? 1 : 0)
        if (!arm.profiles)
          expect(events.filter((event) => event.type === "model")).toEqual([
            {
              type: "model",
              model: "Little Frank · OpenAI · high",
              selection: { providerID: "openai", modelID: "gpt-5" },
            },
          ])
        const variants = events.filter((event) => event.type === "variants")
        if (!arm.profiles) expect(variants).toEqual([{ type: "variants", variants: ["low", "high"], current: "high" }])
        expect(variants.at(-1)).toEqual({ type: "variants", variants: ["low", "high"], current: effort })
      })
    }
  }
}
