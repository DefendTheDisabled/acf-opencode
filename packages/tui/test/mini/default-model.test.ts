import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import type { SessionTurnInput } from "../../src/mini/stream-v2.transport"
import type { MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"

function deferred() {
  const value = Promise.withResolvers<void>()
  return { promise: value.promise, resolve: () => value.resolve() }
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
    signals: { sigint: { subscribe: () => () => {} }, sigusr2: { subscribe: () => () => {} } },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: { resolveVariant: async () => undefined, saveVariant: async () => {} },
  }
}

afterEach(() => mock.restore())

describe("Mini fresh-session model display", () => {
  const cases: {
    profiles: boolean
    configured: boolean
    available?: boolean
    saved?: boolean
    pick?: boolean
    native?: boolean
    action?: "cycle" | "switch" | "refresh" | "failure"
    expected: string
  }[] = [
    { profiles: true, configured: true, expected: "agent-model" },
    { profiles: false, configured: true, expected: "agent-model" },
    { profiles: true, configured: false, expected: "native-model" },
    { profiles: false, configured: false, expected: "native-model" },
    { profiles: true, configured: true, available: false, expected: "native-model" },
    { profiles: false, configured: true, available: false, expected: "native-model" },
    { profiles: true, configured: true, native: false, expected: "agent-model" },
    { profiles: false, configured: true, native: false, expected: "agent-model" },
    { profiles: true, configured: true, saved: true, expected: "saved-model" },
    { profiles: false, configured: true, saved: true, expected: "saved-model" },
    { profiles: true, configured: true, pick: true, expected: "agent-model" },
    { profiles: false, configured: true, pick: true, expected: "agent-model" },
    { profiles: true, configured: true, action: "cycle", expected: "agent-model" },
    { profiles: false, configured: true, action: "cycle", expected: "agent-model" },
    { profiles: true, configured: true, action: "switch", expected: "agent-model" },
    { profiles: false, configured: true, action: "switch", expected: "agent-model" },
    { profiles: true, configured: true, action: "refresh", expected: "agent-model" },
    { profiles: false, configured: true, action: "refresh", expected: "agent-model" },
    { profiles: true, configured: true, action: "failure", expected: "agent-model" },
    { profiles: false, configured: true, action: "failure", expected: "agent-model" },
  ]
  test.each(cases)("uses the server's agent default before its native default: %j", async (input) => {
    const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
    const ui = createFooterApiFixture()
    const catalog = deferred()
    const shown = deferred()
    const lifecycle = Promise.withResolvers<LifecycleInput>()
    const refresh = Promise.withResolvers<() => Promise<void>>()
    const sent = Promise.withResolvers<SessionTurnInput>()
    const result = Promise.withResolvers<Awaited<ReturnType<typeof sdk.model.default>>>()
    const location = { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } }
    const native = catalogModel({ id: "native-model", providerID: "native", name: "Native Model", variants: ["high"] })
    const configured = { providerID: "agent", id: "agent-model", variant: "max" }
    const alternate = { providerID: "saved", id: "saved-model", variant: "high" }
    const saved = input.saved ? { providerID: "saved", id: "saved-model", variant: "high" } : undefined
    const lists = stubCatalogLists(sdk, {
      providers: [
        catalogProvider("native", "Native Provider"),
        catalogProvider("agent", "Agent Provider"),
        catalogProvider("saved", "Saved Provider"),
      ],
      models: [
        native,
        ...(input.available === false
          ? []
          : [catalogModel({ ...configured, name: "Agent Model", variants: ["low", "max"] })]),
        catalogModel({ id: "saved-model", providerID: "saved", variants: ["low", "high"] }),
      ],
    })
    spyOn(sdk.session, "get").mockResolvedValue({
      id: "ses_fresh_model",
      projectID: "project",
      title: "Saved selection",
      location: { directory: "/tmp" },
      agent: "principal",
      model: saved,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, updated: 1 },
    })
    spyOn(sdk.message, "list").mockResolvedValue({ data: [], cursor: {} })
    const primary = {
      id: "principal",
      name: "Principal",
      mode: "primary" as const,
      hidden: false,
      permissions: [],
      request: { settings: {}, headers: {}, body: {} },
      ...(input.configured ? { model: configured } : {}),
      ...(input.profiles
        ? { roleProfiles: true as const, modelProfiles: [{ alias: "first", model: configured }] }
        : {}),
    }
    const secondary = {
      ...primary,
      id: "alternate",
      model: alternate,
      ...(input.profiles ? { modelProfiles: [{ alias: "first", model: alternate }] } : {}),
    }
    lists.agent.mockResolvedValue({
      location: { directory: "/tmp" },
      data: input.action === "switch" ? [primary, secondary] : [primary],
    })
    const fallback = spyOn(sdk.model, "default").mockImplementation(() => result.promise)
    const emit = ui.api.event.bind(ui.api)
    ui.api.event = (event) => {
      emit(event)
      if (event.type === "model" || (input.native === false && event.type === "variants")) shown.resolve()
    }
    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        agent: "principal",
        model: undefined,
        variant: undefined,
        files: [],
        target: async () => ({
          sessionID: "ses_fresh_model",
          agent: "principal",
          model: saved && { providerID: saved.providerID, modelID: saved.id },
          variant: saved?.variant,
          resume: input.saved === true,
          location,
        }),
      },
      {
        createRuntimeLifecycle: async (current) => {
          lifecycle.resolve(current)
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
          createSessionTransport: async (transport) => {
            const reload = async () => {
              await transport.onCatalogRefresh?.()
            }
            refresh.resolve(reload)
            await reload()
            catalog.resolve()
            return {
              runPromptTurn: async (turn) => {
                sent.resolve(turn)
              },
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent() {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: String,
        }),
      },
    )
    const submit = async () => {
      await ui.promptReady
      expect(ui.submit("display or choose the agent model")).toBe(true)
      return sent.promise
    }
    try {
      await catalog.promise
      expect(fallback).toHaveBeenCalledTimes(saved ? 0 : 1)
      if (input.action === "failure") {
        result.reject(new Error("native default unavailable"))
        // Completing a turn also lets the failed lookup settle; absence of a repaint fails an assertion, not a poll.
        expect((await submit()).model).toBeUndefined()
      } else {
        result.resolve({ location: { directory: "/tmp" }, data: input.native === false ? null : native })
        await shown.promise
      }
      const model = ui.events.findLast((event) => event.type === "model")
      expect(model).toMatchObject({
        type: "model",
        selection: {
          providerID: saved ? "saved" : input.expected === "agent-model" ? "agent" : "native",
          modelID: input.expected,
        },
      })
      expect(ui.events.findLast((event) => event.type === "variants")).toMatchObject({
        current: saved?.variant ?? (input.expected === "agent-model" ? configured.variant : undefined),
      })
      if (input.pick) {
        expect(await (await lifecycle.promise).onVariantSelect?.("low")).toMatchObject({ variant: "low" })
        expect(await submit()).toMatchObject({
          model: { providerID: configured.providerID, modelID: configured.id },
          variant: "low",
        })
      }
      if (input.action === "cycle") {
        const choice = (await lifecycle.promise).onCycleVariant?.()
        expect(await submit()).toMatchObject({
          model: { providerID: configured.providerID, modelID: configured.id },
          variant: undefined,
        })
        expect(choice).toMatchObject({
          modelLabel: expect.stringContaining(input.profiles ? configured.id : "Agent Model"),
          variant: undefined,
        })
      }
      if (input.action === "switch") (await lifecycle.promise).onAgentSelect?.(secondary.id)
      if (input.action === "refresh") {
        lists.agent.mockResolvedValue({
          location: { directory: "/tmp" },
          data: [{ ...secondary, id: primary.id }],
        })
        await (
          await refresh.promise
        )()
      }
      if (input.action === "switch" || input.action === "refresh") {
        expect(ui.events.findLast((event) => event.type === "model")).toMatchObject({
          selection: { providerID: alternate.providerID, modelID: alternate.id },
        })
        expect(ui.events.findLast((event) => event.type === "variants")).toMatchObject({ current: alternate.variant })
        expect(await submit()).toMatchObject({
          agent: input.action === "switch" ? secondary.id : primary.id,
          model: undefined,
        })
      }
    } finally {
      ui.api.close()
      await task
    }
  })
})
