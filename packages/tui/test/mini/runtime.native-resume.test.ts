import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import type { SessionTransport, SessionTurnInput } from "../../src/mini/stream-v2.transport"
import type { FooterEvent, MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"

afterEach(() => mock.restore())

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
