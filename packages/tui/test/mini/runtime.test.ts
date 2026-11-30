import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import type { createSessionTransport, SessionTransport, SessionTurnInput } from "../../src/mini/stream-v2.transport"
import type { FooterEvent, MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"
import { createFetch } from "../fixture/tui-client"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function ok<T>(data: T) {
  return Promise.resolve(data)
}

function host(): MiniHost {
  return {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write() {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: {
      sigint: { subscribe: () => () => {} },
      sigusr2: { subscribe: () => () => {} },
    },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async () => undefined,
      saveVariant: async () => {},
    },
  }
}

function footer(events: FooterEvent[] = []) {
  return createFooterApiFixture({ events }).api
}

afterEach(() => {
  mock.restore()
})

describe("run interactive runtime", () => {
  test("ACF: Mini keeps interrupt steps separate from releasing a blocking wait", async () => {
    const requests: { method: string; path: string }[] = []
    const client = OpenCode.make({
      baseUrl: "https://opencode.test",
      fetch: createFetch((url, request) => {
        if (request.method === "GET") return
        requests.push({ method: request.method, path: url.pathname + url.search })
        throw new Error("client went offline")
      }).fetch,
    })
    const backgroundTrace: unknown[] = []
    const miniHost = host()
    miniHost.diagnostics.trace = {
      write(type, data) {
        if (type === "send.background") backgroundTrace.push(data)
      },
    }
    const ui = createFooterApiFixture()
    const lifecycle = defer<LifecycleInput>()
    const allowTarget = defer<void>()
    const registered = defer<void>()
    const owns: Array<boolean | undefined> = []
    const interrupted = defer<void>()
    const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
    stubCatalogLists(client, { providers: [catalogProvider("test", "Provider")], models: [] })
    spyOn(client.session, "get").mockResolvedValue({ agent: "build" } as never)
    spyOn(client.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
    const transport: SessionTransport = {
      runPromptTurn: async () => {},
      admitPromptTurn: async () => {},
      waitForIdle: async () => {},
      interruptActiveTurn: async (own) => {
        owns.push(own)
        if (owns.length === 3) interrupted.resolve()
      },
      selectSubagent() {},
      replayOnResize: async () => false,
      close: async () => {},
    }
    const task = runInteractiveDeferredMode(
      {
        host: miniHost,
        sdk: client,
        directory: "/tmp",
        agent: undefined,
        model: undefined,
        variant: undefined,
        files: [],
        target: async () => {
          await allowTarget.promise
          return {
            sessionID: "ses_two_step",
            agent: "build",
            model: { providerID: "test", modelID: "first" },
            variant: undefined,
            resume: true,
            location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
          }
        },
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle.resolve(input)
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
          createSessionTransport: async () => {
            registered.resolve()
            return transport
          },
          formatUnknownError: String,
        }),
      },
    )
    try {
      const input = await lifecycle.promise
      expect(input.onBackground).toBeDefined()
      expect(input.getSessionID?.()).toBe("")
      input.onBackground?.()
      await nextTurn()
      expect(requests).toEqual([])
      expect(backgroundTrace).toEqual([])

      allowTarget.resolve()
      await registered.promise
      input.onBackground?.()
      // Let the real client's rejection settle; the test must not catch it on the callback's behalf.
      await nextTurn()
      expect(requests).toEqual([{ method: "POST", path: "/api/session/ses_two_step/background" }])
      expect(backgroundTrace).toEqual([{ sessionID: "ses_two_step" }])
      expect(owns).toEqual([])

      // CP-ocp-122: the step chooses the session-only interrupt or the branch stop.
      input.onInterrupt?.("session")
      input.onInterrupt?.("subagents")
      input.onInterrupt?.("branch")
      await interrupted.promise
      expect(owns).toEqual([true, false, false])
    } finally {
      allowTarget.resolve()
      ui.api.close()
      await task
    }
  })

  test("Mini with role profiles off ignores selection acknowledgments instead of changing its native state", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const ui = createFooterApiFixture()
    const catalog = defer<void>()
    const loaded = defer<void>()
    const registered = defer<Parameters<typeof createSessionTransport>[0]>()
    const sent = defer<void>()
    const calls: SessionTurnInput[] = []
    const stored = { providerID: "test", id: "first", variant: "low" }
    const rows = [
      catalogModel({ id: "first", providerID: "test", variants: ["low", "high"] }),
      catalogModel({ id: "second", providerID: "test", variants: ["low", "high"] }),
    ]
    const lists = stubCatalogLists(client, { providers: [catalogProvider("test", "Provider")], models: rows })
    lists.model.mockImplementation(async () => {
      await catalog.promise
      return { location: { directory: "/tmp" }, data: rows } as never
    })
    lists.agent.mockResolvedValue({
      location: { directory: "/tmp" },
      data: ["old", "other"].map((id) => ({ id, name: id, mode: "primary", hidden: false, permissions: [] })),
    } as never)
    spyOn(client.session, "get").mockResolvedValue({ agent: "old", model: stored } as never)
    spyOn(client.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
    const event = ui.api.event.bind(ui.api)
    ui.api.event = (next) => {
      event(next)
      if (next.type === "catalog") catalog.resolve()
      if (next.type === "model") loaded.resolve()
    }
    const record = async (next: SessionTurnInput) => {
      calls.push(next)
      sent.resolve()
    }
    const transport: SessionTransport = {
      runPromptTurn: record,
      admitPromptTurn: record,
      waitForIdle: async () => {},
      interruptActiveTurn: async () => {},
      selectSubagent() {},
      replayOnResize: async () => false,
      close: async () => {},
    }
    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk: client,
        directory: "/tmp",
        agent: undefined,
        model: undefined,
        variant: undefined,
        files: [],
        target: async () => ({
          sessionID: "ses_off_ack",
          agent: "old",
          model: { providerID: stored.providerID, modelID: stored.id },
          variant: stored.variant,
          resume: true,
          location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
        }),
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
          createSessionTransport: async (input: Parameters<typeof createSessionTransport>[0]) => {
            registered.resolve(input)
            return transport
          },
          formatUnknownError: String,
        }),
      },
    )
    try {
      const input = await registered.promise
      await Promise.all([catalog.promise, loaded.promise, ui.promptReady])
      input.onSelection?.({ agent: "other", model: { providerID: "test", id: "second", variant: "high" } })
      expect(ui.events.filter((next) => next.type === "agent").at(-1)).toEqual({ type: "agent", agent: "old" })
      expect(ui.events.filter((next) => next.type === "model").at(-1)).toMatchObject({
        selection: { providerID: "test", modelID: "first" },
      })
      expect(ui.events.filter((next) => next.type === "variants").at(-1)).toMatchObject({ current: "low" })
      ui.submit("native off selection")
      await sent.promise
      expect(calls[0]).toMatchObject({ agent: "old", model: { providerID: "test", modelID: "first" }, variant: "low" })
    } finally {
      ui.api.close()
      await task
    }
  })

  test.each(["agents-first", "agents-late"] as const)(
    "an absent model shows the non-first pointer's full default, without native effort fill: %s",
    async (order) => {
      const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
      const ui = createFooterApiFixture()
      const history = defer<void>()
      const catalog = defer<void>()
      const models = defer<void>()
      const sent = defer<void>()
      const calls: SessionTurnInput[] = []
      const first = { providerID: "test", id: "first", variant: "low" }
      const pointer = { providerID: "test", id: "second", variant: "max" }
      const rows = [
        catalogModel({ id: "first", providerID: "test", variants: ["low", "max"] }),
        catalogModel({ id: "second", providerID: "test", variants: ["low", "max"] }),
      ]
      const lists = stubCatalogLists(sdk, { providers: [catalogProvider("test", "Provider")], models: rows })
      lists.model.mockImplementation(async () => {
        await history.promise
        if (order === "agents-first") await catalog.promise
        return { location: { directory: "/tmp" }, data: rows } as never
      })
      lists.agent.mockImplementation(async () => {
        if (order === "agents-late") await models.promise
        return {
          location: { directory: "/tmp" },
          data: [
            {
              id: "partner",
              mode: "primary",
              hidden: false,
              roleProfiles: true,
              model: first,
              modelProfiles: [
                { alias: "first", model: first },
                { alias: "preferred", model: pointer },
              ],
              agentResolution: { old: { agent: "partner", profile: "preferred" } },
            },
          ],
        } as never
      })
      spyOn(sdk.session, "get").mockResolvedValue({ agent: "old" } as never)
      spyOn(sdk.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
      const event = ui.api.event.bind(ui.api)
      ui.api.event = (next) => {
        event(next)
        if (next.type === "history") history.resolve()
        if (next.type === "catalog") catalog.resolve()
        if (next.type === "models") models.resolve()
      }
      const record = async (next: SessionTurnInput) => {
        calls.push(next)
        sent.resolve()
      }
      const transport: SessionTransport = {
        runPromptTurn: record,
        admitPromptTurn: record,
        waitForIdle: async () => {},
        interruptActiveTurn: async () => {},
        selectSubagent() {},
        replayOnResize: async () => false,
        close: async () => {},
      }
      const task = runInteractiveDeferredMode(
        {
          host: host(),
          sdk,
          directory: "/tmp",
          agent: undefined,
          model: undefined,
          variant: undefined,
          files: [],
          target: async () => ({
            sessionID: "ses_pointer",
            agent: "old",
            model: undefined,
            variant: undefined,
            resume: true,
            location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
          }),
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
            formatUnknownError: String,
          }),
        },
      )
      try {
        await Promise.all([history.promise, catalog.promise, models.promise, ui.promptReady])
        expect(ui.events.filter((item) => item.type === "model").at(-1)).toMatchObject({
          selection: { providerID: "test", modelID: "second" },
        })
        expect(ui.events.filter((item) => item.type === "variants").at(-1)).toMatchObject({ current: "max" })
        ui.submit("first pointer send")
        await sent.promise
        expect(calls[0]).toMatchObject({ agent: undefined, model: undefined, variant: undefined })
      } finally {
        ui.api.close()
        await task
      }
    },
  )
  test.each([
    { launch: false, read: true },
    { launch: true, read: true },
    { launch: true, read: false },
  ])(
    "Mini canonical acknowledgment keeps drafts and does not reassert a legacy ID; launch=$launch, native read=$read",
    async (arm) => {
      const launch = arm.launch
      const client = OpenCode.make({ baseUrl: "https://opencode.test" })
      const ui = createFooterApiFixture()
      const ready = defer<void>()
      const turns = [defer<void>(), defer<void>(), defer<void>()]
      const calls: SessionTurnInput[] = []
      const selected = { providerID: "test", id: "gpt-6.1-sol", variant: "low" }
      const preferred = { providerID: "test", id: "gpt-6.2-sol", variant: "high" }
      const lists = stubCatalogLists(client, {
        providers: [catalogProvider("test", "Provider")],
        models: [
          catalogModel({ id: selected.id, providerID: "test", variants: ["low", "high"] }),
          catalogModel({ id: preferred.id, providerID: "test", variants: ["low", "high"] }),
        ],
      })
      lists.model.mockImplementation(async () => {
        await ready.promise
        return {
          location: { directory: "/tmp" },
          data: [
            catalogModel({ id: selected.id, providerID: "test", variants: ["low", "high"] }),
            catalogModel({ id: preferred.id, providerID: "test", variants: ["low", "high"] }),
          ],
        } as never
      })
      const map = { old: { agent: "partner", profile: "preferred" } }
      spyOn(client.agent, "list").mockResolvedValue({
        location: { directory: "/tmp" },
        data: ["partner", "other"].map((id) => ({
          id,
          name: id,
          mode: "primary",
          hidden: false,
          permissions: [],
          roleProfiles: true,
          modelProfiles: [{ alias: "preferred", model: preferred }],
          agentResolution: map,
        })),
      } as never)
      const read = spyOn(client.session, "get")
      if (arm.read) read.mockResolvedValue({ agent: "old", model: selected } as never)
      if (!arm.read) read.mockRejectedValue(new Error("native session read unavailable"))
      spyOn(client.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
      const event = ui.api.event.bind(ui.api)
      ui.api.event = (next) => {
        event(next)
        if (next.type === "catalog") ready.resolve()
      }
      let lifecycle!: LifecycleInput
      let acknowledgment: Parameters<typeof createSessionTransport>[0]["onSelection"]
      const transport: SessionTransport = {
        runPromptTurn: async (next, admitted) => {
          calls.push(next)
          admitted?.()
          turns[calls.length - 1]!.resolve()
        },
        admitPromptTurn: async (next) => {
          calls.push(next)
          turns[calls.length - 1]!.resolve()
        },
        waitForIdle: async () => {},
        interruptActiveTurn: async () => {},
        selectSubagent() {},
        replayOnResize: async () => false,
        close: async () => {},
      }
      const task = runInteractiveDeferredMode(
        {
          host: host(),
          sdk: client,
          directory: "/tmp",
          agent: launch ? "other" : undefined,
          model: launch ? { providerID: selected.providerID, modelID: selected.id } : undefined,
          variant: launch ? selected.variant : undefined,
          files: [],
          target: async () => ({
            sessionID: "ses_alias",
            agent: launch ? "other" : "old",
            model: { providerID: selected.providerID, modelID: selected.id },
            variant: selected.variant,
            resume: true,
            location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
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
            createSessionTransport: async (input: Parameters<typeof createSessionTransport>[0]) => {
              acknowledgment = input.onSelection
              return transport
            },
            formatUnknownError: String,
          }),
        },
      )
      try {
        await ready.promise
        await ui.promptReady
        ui.submit("first")
        await turns[0]!.promise
        expect(calls[0]).toMatchObject(
          launch
            ? { agent: "other", model: { providerID: "test", modelID: "gpt-6.1-sol" }, variant: "low" }
            : { agent: undefined, model: undefined, variant: undefined },
        )
        expect(ui.events.filter((item) => item.type === "model").at(-1)).toMatchObject({
          selection: { providerID: "test", modelID: "gpt-6.1-sol" },
        })
        if (launch) {
          // The explicit other-agent draft has not been acknowledged; an unrelated model update must not replace it.
          acknowledgment?.({ model: preferred })
          lifecycle.onAgentSelect?.("partner")
        }
        acknowledgment?.({ agent: "partner" })
        expect(ui.events.filter((item) => item.type === "agent").at(-1)).toEqual({ type: "agent", agent: "partner" })
        ui.submit("second")
        await turns[1]!.promise
        expect(calls[1]).toMatchObject({
          agent: "partner",
          model: { providerID: "test", modelID: "gpt-6.1-sol" },
          variant: "low",
        })
        lifecycle.onAgentSelect?.("other")
        acknowledgment?.({ agent: "partner" })
        expect(ui.events.filter((item) => item.type === "agent").at(-1)).toEqual({ type: "agent", agent: "other" })
        ui.submit("third")
        await turns[2]!.promise
        expect(calls[2]?.agent).toBe("other")
      } finally {
        ui.api.close()
        await task
      }
    },
  )
  test.each([
    { variant: undefined, choice: false, saved: "high", explicit: undefined, expected: "high" },
    { variant: "retired-effort", choice: false, saved: "high", explicit: undefined, expected: "retired-effort" },
    { variant: undefined, choice: true, saved: undefined, explicit: undefined, expected: "high" },
    { variant: undefined, choice: true, saved: "default", explicit: undefined, expected: undefined },
    { variant: undefined, choice: true, saved: "high", explicit: "low", expected: "low" },
  ])("known-on Mini keeps stored effort, fills absence and respects choice %j", async (input) => {
    const variant = input.variant
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const events: FooterEvent[] = []
    const ui = createFooterApiFixture({ events })
    const loaded = defer<void>()
    const catalogReady = defer<void>()
    let lifecycle!: LifecycleInput
    const runtimeHost = host()
    runtimeHost.preferences.resolveVariant = async (model) => (model?.modelID === "first" ? input.saved : undefined)
    const models = [
      catalogModel({ id: "first", providerID: "test", variants: ["low", "high"] }),
      catalogModel({ id: "second", providerID: "test", variants: ["low", "high"] }),
      catalogModel({ id: "unsupported", providerID: "test", variants: ["low"] }),
    ]
    const lists = stubCatalogLists(sdk, {
      providers: [catalogProvider("test", "Provider")],
      models,
    })
    // Force the catalog to win. Stored effort stays exact; a resumed absence uses native preference even then.
    // A deliberate model choice still follows its separate C2 saved-preference/profile-default precedence.
    lists.model.mockImplementation(async () => {
      await catalogReady.promise
      return { location: { directory: "/tmp" }, data: models } as never
    })
    spyOn(sdk.agent, "list").mockResolvedValue({
      location: { directory: "/tmp" },
      data: [
        {
          id: "old",
          name: "Old",
          mode: "subagent",
          hidden: true,
          permissions: [],
          roleProfiles: true,
          modelProfiles: [
            { alias: "first", model: { providerID: "test", id: "first", variant: "high" } },
            { alias: "second", model: { providerID: "test", id: "second", variant: "high" } },
            { alias: "unsupported", model: { providerID: "test", id: "unsupported", variant: "high" } },
          ],
        },
      ],
    } as never)
    spyOn(sdk.session, "get").mockResolvedValue({
      id: "ses_old",
      projectID: "project",
      title: "Saved",
      agent: "old",
      model: { providerID: "test", id: "first", variant },
      location: { directory: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    } as never)
    spyOn(sdk.message, "list").mockResolvedValue({ data: [], cursor: {} } as never)
    const emit = ui.api.event.bind(ui.api)
    ui.api.event = (event) => {
      emit(event)
      if (event.type === "model") loaded.resolve()
      if (event.type === "catalog") catalogReady.resolve()
    }
    const task = runInteractiveDeferredMode(
      {
        host: runtimeHost,
        sdk,
        directory: "/tmp",
        agent: undefined,
        model: input.choice ? { providerID: "test", modelID: "first" } : undefined,
        variant: input.explicit,
        files: [],
        target: async () => ({
          sessionID: "ses_old",
          location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
          agent: "old",
          model: { providerID: "test", modelID: "first" },
          variant,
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
      },
    )
    try {
      await loaded.promise
      await catalogReady.promise
      await ui.promptReady
      expect(events.filter((event) => event.type === "variants").at(-1)).toEqual({
        type: "variants",
        variants: ["low", "high"],
        current: input.expected,
      })
      expect(await lifecycle.onModelSelect?.({ providerID: "test", modelID: "second" })).toMatchObject({
        variant: "high",
      })
      const preference = defer<string | undefined>()
      runtimeHost.preferences.resolveVariant = async (model) =>
        model?.modelID === "first" ? preference.promise : undefined
      const changing = lifecycle.onModelSelect?.({ providerID: "test", modelID: "first" })
      await lifecycle.onVariantSelect?.(undefined)
      preference.resolve("high")
      expect(await changing).toMatchObject({ variant: undefined })
      expect(await lifecycle.onModelSelect?.({ providerID: "test", modelID: "unsupported" })).toMatchObject({
        status: expect.stringContaining("does not support effort"),
      })
      expect(lifecycle.selectionProblem?.()).toContain("does not support effort")
      ui.submit("do not admit this draft")
      expect(ui.commits).toEqual([])
    } finally {
      ui.api.close()
      await task
    }
  })

  test.each([
    { ambiguous: false, saved: undefined, expected: "high", actor: true },
    { ambiguous: true, saved: undefined, expected: undefined, actor: true },
    { ambiguous: true, saved: "low", expected: "low", actor: true },
    { ambiguous: false, saved: undefined, expected: "high", actor: false },
  ])("Mini implicit native default does not promote a derived first-profile scalar: %j", async (input) => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const events: FooterEvent[] = []
    const ui = createFooterApiFixture({ events })
    const shown = defer<void>()
    const catalog = defer<void>()
    const sent = defer<SessionTurnInput>()
    const finished = defer<void>()
    const runtimeHost = host()
    runtimeHost.preferences.resolveVariant = async (model) =>
      model?.modelID === "second" ? "high" : model?.modelID === "first" ? input.saved : undefined
    stubCatalogLists(sdk, {
      providers: [catalogProvider("test", "Provider")],
      models: [
        catalogModel({ id: "first", providerID: "test", variants: ["low", "high"] }),
        catalogModel({ id: "second", providerID: "test", variants: ["low", "high"] }),
      ],
    })
    spyOn(sdk.model, "default").mockResolvedValue({
      data: { providerID: "test", id: "first", variant: "high" },
    } as never)
    spyOn(sdk.agent, "list").mockResolvedValue({
      location: { directory: "/tmp" },
      data: [
        {
          id: "build",
          name: "Build",
          mode: "primary",
          hidden: false,
          permissions: [],
          roleProfiles: true,
          model: { providerID: "test", id: "first", variant: "high" },
          modelProfiles: [
            { alias: "one", model: { providerID: "test", id: "first", variant: "high" } },
            ...(input.ambiguous ? [{ alias: "two", model: { providerID: "test", id: "first", variant: "low" } }] : []),
          ],
        },
      ],
    } as never)
    const emit = ui.api.event.bind(ui.api)
    ui.api.event = (event) => {
      emit(event)
      if (event.type === "model" && event.selection?.modelID === "first") shown.resolve()
      if (event.type === "catalog") catalog.resolve()
      if (event.type === "turn.idle") finished.resolve()
    }
    let lifecycle!: LifecycleInput
    const task = runInteractiveDeferredMode(
      {
        host: runtimeHost,
        sdk,
        directory: "/tmp",
        agent: undefined,
        model: undefined,
        variant: undefined,
        files: [],
        target: async () => ({
          sessionID: "ses_new",
          agent: input.actor ? "build" : undefined,
          model: undefined,
          variant: undefined,
          location: { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } },
          resume: false,
        }),
      },
      {
        createRuntimeLifecycle: async (value) => {
          lifecycle = value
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
          createSessionTransport: async (input) => {
            await input.onCatalogRefresh?.()
            return {
              runPromptTurn: async (turn) => {
                sent.resolve(turn)
              },
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )
    try {
      await shown.promise
      await catalog.promise
      await ui.promptReady
      expect(events.filter((event) => event.type === "variants").at(-1)).toMatchObject({ current: input.expected })
      if (input.ambiguous && !input.saved) {
        expect(lifecycle.selectionProblem?.()).toContain("Ambiguous model profile")
        ui.submit("retain this invalid default draft")
        expect(ui.commits).toEqual([])
        await lifecycle.onVariantSelect?.("low")
      }
      expect(lifecycle.selectionProblem?.()).toBeUndefined()
      if (!input.actor) {
        // The catalog default's effort is visible, but it is not an explicit model/effort choice.
        expect(ui.submit("display is not request intent")).toBe(true)
        expect(await sent.promise).toMatchObject({ agent: undefined, model: undefined, variant: undefined })
        await finished.promise
        expect(await lifecycle.onModelSelect?.({ providerID: "test", modelID: "second" })).toMatchObject({
          variant: "high",
        })
      }
    } finally {
      ui.api.close()
      await task
    }
  })

  test("resolves the default model reactively without blocking catalog startup", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const events: FooterEvent[] = []
    const ui = createFooterApiFixture({ events })
    const api = ui.api
    const selected = defer<Awaited<ReturnType<typeof sdk.model.default>>>()
    const catalogLoaded = defer<void>()
    const defaultModelReloaded = defer<void>()
    const modelShown = defer<void>()
    const turnStarted = defer<void>()
    const model = catalogModel({
      id: "resolved",
      providerID: "test",
      name: "Resolved Model",
      variants: ["low", "high"],
    })
    let lifecycle!: LifecycleInput
    let turnAgent: string | undefined
    let turnModel: { providerID: string; modelID: string } | undefined
    let refreshCatalog: (() => Promise<unknown>) | undefined
    stubCatalogLists(sdk, {
      providers: [catalogProvider("test", "Test Provider")],
      models: [model],
    })
    let defaultModelCalls = 0
    const defaultModel = spyOn(sdk.model, "default").mockImplementation(() => {
      defaultModelCalls++
      if (defaultModelCalls === 2) defaultModelReloaded.resolve()
      return selected.promise
    })
    const emit = api.event.bind(api)
    api.event = (event) => {
      emit(event)
      if (event.type === "model") modelShown.resolve()
    }

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            refreshCatalog = () => Promise.resolve(input.onCatalogRefresh?.())
            await refreshCatalog()
            catalogLoaded.resolve()
            return {
              runPromptTurn: async (input) => {
                turnAgent = input.agent
                turnModel = input.model
                turnStarted.resolve()
                api.close()
              },
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    await catalogLoaded.promise
    expect(events.some((event) => event.type === "model")).toBe(false)
    await refreshCatalog?.()
    expect(defaultModel).toHaveBeenCalledTimes(1)
    selected.resolve({
      location: { directory: "/tmp" },
      data: model,
    })
    await defaultModelReloaded.promise
    await modelShown.promise
    expect(events).toContainEqual({
      type: "model",
      model: "Resolved Model · Test Provider",
      selection: { providerID: "test", modelID: "resolved" },
    })
    expect(lifecycle.onCycleVariant?.()).toMatchObject({ status: "variant low", variant: "low" })
    lifecycle.onAgentSelect?.("review")
    await ui.promptReady
    expect(ui.submit("hello")).toBe(true)
    await turnStarted.promise
    expect(turnAgent).toBe("review")
    expect(turnModel).toEqual({ providerID: "test", modelID: "resolved" })
    await task
  })

  test("routes form responses to their owners with global location and local settlement", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const api = footer()
    const streamStarted = defer<void>()
    let lifecycle!: LifecycleInput
    const settled: Array<{ sessionID: string; formID: string }> = []
    stubCatalogLists(sdk)
    const reply = spyOn(sdk.session.form, "reply").mockImplementation(() => ok(undefined))

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: { providerID: "test", modelID: "model" },
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async () => {
            streamStarted.resolve()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              settleForm: (sessionID: string, formID: string) => settled.push({ sessionID, formID }),
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )
    await streamStarted.promise

    await lifecycle.onFormReply({
      sessionID: "global",
      formID: "frm_global",
      answer: { value: "yes" },
      location: { directory: "/remote work" },
    })
    expect(reply).toHaveBeenCalledWith(
      {
        sessionID: "global",
        formID: "frm_global",
        answer: { value: "yes" },
        location: { directory: "/remote work" },
      },
      {
        headers: {
          "x-opencode-directory": "%2Fremote%20work",
        },
      },
    )
    expect(settled).toEqual([{ sessionID: "global", formID: "frm_global" }])

    reply.mockImplementationOnce(() => Promise.reject({ _tag: "FormInvalidAnswerError", message: "Invalid answer" }))
    await expect(
      lifecycle.onFormReply({ sessionID: "ses_child", formID: "frm_invalid", answer: { value: 3 } }),
    ).rejects.toEqual({ _tag: "FormInvalidAnswerError", message: "Invalid answer" })
    expect(settled.some((item) => item.formID === "frm_invalid")).toBe(false)

    api.close()
    await task
  })

  test("resolves the deferred session only after first paint", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const api = footer()
    let resolved = 0
    api.idle = () => painted.promise
    stubCatalogLists(sdk)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => {
          resolved++
          api.close()
          return {
            sessionID: "ses-deferred",
            sessionTitle: "Deferred",
            location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
            agent: "build",
            model: { providerID: "openai", modelID: "gpt-5" },
            variant: undefined,
            resume: false,
          }
        },
        agent: "build",
        model: { providerID: "openai", modelID: "gpt-5" },
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => {
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
      },
    )

    await lifecycleStarted.promise
    expect(resolved).toBe(0)
    painted.resolve()
    await task
    expect(resolved).toBe(1)
  })

  test("restores deferred session history and model after first paint", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const events: FooterEvent[] = []
    const titles: Array<string | undefined> = []
    const api = footer(events)
    api.idle = () => painted.promise
    const event = api.event
    api.event = (value) => {
      event(value)
      if (value.type === "model") api.close()
    }
    spyOn(sdk.session, "get").mockImplementation(
      () =>
        ok({
          id: "ses-resume",
          projectID: "pro-1",
          title: "Resume",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
          location: { directory: "/tmp" },
          model: { providerID: "openai", id: "gpt-5", variant: "high" },
        }) as never,
    )
    spyOn(sdk.message, "list").mockImplementation(
      () =>
        ok({
          data: [{ id: "msg-user", type: "user", text: "previous prompt", time: { created: 1 } }],
          cursor: {},
        }) as never,
    )
    stubCatalogLists(sdk, {
      providers: [catalogProvider("openai", "OpenAI")],
      models: [
        catalogModel({
          id: "gpt-5",
          providerID: "openai",
          name: "Little Frank",
          variants: ["high"],
        }),
      ],
    })

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses-resume",
          sessionTitle: "Resume",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "review",
          model: { providerID: "openai", modelID: "gpt-5" },
          variant: "high",
          resume: true,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => {
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: (title) => titles.push(title),
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
      },
    )

    await lifecycleStarted.promise
    expect(sdk.session.get).not.toHaveBeenCalled()
    painted.resolve()
    await task

    expect(events).toContainEqual({
      type: "history",
      history: [{ text: "previous prompt", parts: [] }],
    })
    expect(events).toContainEqual({ type: "agent", agent: "review" })
    expect(titles).toEqual(["Resume"])
    expect(events).toContainEqual({
      type: "model",
      model: "Little Frank · OpenAI · high",
      selection: { providerID: "openai", modelID: "gpt-5" },
    })
  })

  test("aborts deferred resume history on close and uses the cached exit title", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const painted = defer<void>()
    const readsStarted = defer<void>()
    const api = footer()
    api.idle = () => painted.promise
    let reads = 0
    let aborted = 0
    let closedTitle: string | undefined
    const pending = (signal: AbortSignal | undefined) =>
      new Promise<never>((_resolve, reject) => {
        reads++
        if (reads === 2) readsStarted.resolve()
        signal?.addEventListener(
          "abort",
          () => {
            aborted++
            reject(new Error("resume history aborted"))
          },
          { once: true },
        )
      })
    const messages = spyOn(sdk.message, "list").mockImplementation(
      (_request, options) => pending(options?.signal) as never,
    )
    const session = spyOn(sdk.session, "get").mockImplementation(
      (_request, options) => pending(options?.signal) as never,
    )
    stubCatalogLists(sdk)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses-resume-abort",
          sessionTitle: "Cached title",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: true,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: async (input) => {
            closedTitle = input.sessionTitle
          },
        }),
      },
    )

    painted.resolve()
    await readsStarted.promise
    api.close()
    await task

    expect(aborted).toBe(2)
    expect(messages).toHaveBeenCalledWith(
      { sessionID: "ses-resume-abort", limit: 200, order: "desc" },
      { signal: expect.any(AbortSignal) },
    )
    expect(session).toHaveBeenCalledTimes(1)
    expect(session).toHaveBeenCalledWith({ sessionID: "ses-resume-abort" }, { signal: expect.any(AbortSignal) })
    expect(closedTitle).toBe("Cached title")
  })

  test("adopts deferred target placement and supplied TUI config", async () => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const api = footer()
    api.idle = () => painted.promise
    let targets = 0
    let getDirectory: (() => string) | undefined
    let findFiles: ((query: string) => Promise<string[]>) | undefined
    let transportLocation: unknown
    let runtimeConfig: LifecycleInput["tuiConfig"] | undefined
    const tuiConfig = createTuiResolvedConfig({ keybinds: { "variant.cycle": "ctrl+g" } })
    const catalogs = stubCatalogLists(sdk, {
      location: { directory: "/session", workspaceID: "work-1" },
    })
    const fileFind = spyOn(sdk.file, "find").mockResolvedValue({
      location: {
        directory: "/session",
        workspaceID: "work-1",
        project: { id: "pro-1", directory: "/session", canonical: "/session" },
      },
      data: [{ path: "src/index.ts", type: "file" }],
    } as never)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/launch",
        target: async () => {
          targets++
          return {
            sessionID: "ses-target",
            location: {
              directory: "/session",
              workspaceID: "work-1",
              project: { id: "location-project", directory: "/session", canonical: "/session" },
            },
            agent: "review",
            model: { providerID: "openai", modelID: "gpt-5" },
            variant: "high",
            resume: false,
          }
        },
        agent: undefined,
        model: undefined,
        variant: undefined,
        files: [],
        tuiConfig,
      },
      {
        createRuntimeLifecycle: async (input) => {
          getDirectory = input.getDirectory
          findFiles = input.findFiles
          runtimeConfig = input.tuiConfig
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            transportLocation = input.location
            await findFiles?.("index")
            setTimeout(() => input.footer.close(), 0)
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    await lifecycleStarted.promise
    expect(targets).toBe(0)
    expect(getDirectory?.()).toBe("/launch")
    painted.resolve()
    await task

    const query = { location: { directory: "/session" } }
    expect(getDirectory?.()).toBe("/session")
    if (!runtimeConfig) throw new Error("runtime lifecycle did not receive TUI config")
    expect(await runtimeConfig).toBe(tuiConfig)
    expect(transportLocation).toMatchObject({ directory: "/session", workspaceID: "work-1" })
    expect(catalogs.provider).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.model).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.agent).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.reference).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.command).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(fileFind).toHaveBeenCalledWith({ query: "index", type: "file", ...query })
  })
})
