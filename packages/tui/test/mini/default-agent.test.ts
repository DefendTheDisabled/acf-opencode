import { afterAll, expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { OpenCode } from "@opencode/client/promise"
import { Model } from "@opencode/schema/model"
import { RunFooter } from "../../src/mini/footer"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { createSessionTransport, formatUnknownError } from "../../src/mini/stream-v2.transport"
import { RUN_THEME_MONO } from "../../src/mini/theme"
import type { FooterEvent, MiniHost } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { createEventStream, createFetch, json } from "../fixture/tui-client"
import { catalogModel, catalogProvider } from "./fixture/catalog"

type RequestRecord = { method: string; path: string; url: string; headers: [string, string][]; body: string }
const captures: Array<{ profiles: boolean; mode: string; requests: RequestRecord[]; writes: RequestRecord[] }> = []
const picks: typeof captures = []

afterAll(async () => {
  if (process.env.ROW4_NO_AGENT_REQUEST_CAPTURE) {
    await Bun.write(process.env.ROW4_NO_AGENT_REQUEST_CAPTURE, JSON.stringify(captures, null, 2) + "\n")
    await Bun.write(
      process.env.ROW4_NO_AGENT_REQUEST_CAPTURE.replace(/\.json$/, ".picked.json"),
      JSON.stringify(picks, null, 2) + "\n",
    )
  }
})

const cases: { profiles: boolean; mode: "primary" | "subagent"; hidden: boolean; pick?: true }[] = [
  { profiles: false, mode: "primary", hidden: false },
  { profiles: true, mode: "primary", hidden: false },
  { profiles: true, mode: "primary", hidden: true },
  { profiles: true, mode: "subagent", hidden: false },
  { profiles: false, mode: "primary", hidden: false, pick: true },
  { profiles: true, mode: "primary", hidden: false, pick: true },
]

test.each(cases)("fresh no-agent labels follow the server's catalog-first default: %j", async (input) => {
  const sessionID = "ses_no_agent_request"
  const location = { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } }
  const configured = Model.Ref.parse("anthropic/opus-5-5#xhigh")
  const native = catalogModel({ id: "gpt-6.1-terra", providerID: "openai", name: "GPT 6.1 Terra", variants: ["high"] })
  const info = {
    id: sessionID,
    projectID: "project",
    title: "Fresh no-agent capture",
    location,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  const requests: RequestRecord[] = []
  const writes: RequestRecord[] = []
  const shown = Promise.withResolvers<void>()
  const catalog = Promise.withResolvers<void>()
  const idle = Promise.withResolvers<void>()
  const failure = Promise.withResolvers<never>()
  const lifecycle = Promise.withResolvers<LifecycleInput>()
  const events: FooterEvent[] = []
  const stream = createEventStream()
  const wire = createFetch(async (url, request) => {
    const captured = {
      method: request.method,
      path: url.pathname + url.search,
      url: request.url,
      headers: [...request.headers],
      body: request.method === "GET" ? "" : await request.clone().text(),
    }
    requests.push(captured)
    if (request.method !== "GET") writes.push(captured)
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [
          {
            id: "principal",
            name: "principal",
            mode: input.mode,
            hidden: input.hidden,
            permissions: [],
            request: { settings: {}, headers: {}, body: {} },
            model: configured,
            ...(input.profiles
              ? {
                  roleProfiles: true,
                  modelProfiles: [{ alias: "opus", model: configured }],
                  ...(input.hidden || input.mode === "subagent"
                    ? { agentResolution: { legacy: { agent: "principal", profile: "opus" } } }
                    : {}),
                }
              : {}),
          },
          {
            id: "partner",
            name: "partner",
            mode: "primary",
            hidden: false,
            permissions: [],
            request: { settings: {}, headers: {}, body: {} },
          },
        ],
      })
    if (url.pathname === "/api/provider")
      return json({ location, data: [catalogProvider("openai", "OpenAI"), catalogProvider("anthropic", "Anthropic")] })
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [native, catalogModel({ ...configured, name: "Opus 5.5", variants: ["low", "xhigh"] })],
      })
    if (url.pathname === "/api/model/default") return json({ location, data: native })
    if (url.pathname === `/api/session/${sessionID}`) return json({ data: info })
    if (url.pathname === "/api/session/active") return json({ data: {} })
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (
      [
        `/api/session/${sessionID}/permission`,
        `/api/session/${sessionID}/form`,
        `/api/session/${sessionID}/inbox`,
      ].includes(url.pathname)
    )
      return json({ data: [] })
    if (url.pathname === `/api/experimental/session/${sessionID}/wait`) return new Response(null, { status: 204 })
    if (url.pathname === `/api/session/${sessionID}/model`) return new Response(null, { status: 204 })
    if (url.pathname === `/api/session/${sessionID}/prompt`)
      return json({
        data: {
          id: "msg_no_agent_request",
          sessionID,
          type: "user",
          payload: { text: "capture the unnamed fresh session" },
          delivery: "steer",
          time: { created: 1 },
        },
      })
  }, stream)
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test", fetch: wire.fetch })
  const app = await createTestRenderer({
    width: 120,
    height: 24,
    exitOnCtrlC: false,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
    bufferedOutput: "memory",
  })
  const current: MiniHost = {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write() {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: { sigint: { subscribe: () => () => {} }, sigusr2: { subscribe: () => () => {} } },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {
      trace: {
        write(type, data) {
          if (type === "recv.reconnect") failure.reject(new Error(JSON.stringify(data)))
        },
      },
    },
    preferences: { resolveVariant: async () => undefined, saveVariant: async () => {} },
  }
  const config = createTuiResolvedConfig({})
  const ready = Promise.withResolvers<RunFooter>()
  const task = runInteractiveDeferredMode(
    {
      host: current,
      sdk,
      directory: "/tmp",
      agent: undefined,
      model: undefined,
      variant: undefined,
      files: [],
      tuiConfig: config,
      target: async () => ({ sessionID, location, model: undefined, variant: undefined, resume: false }),
    },
    {
      createRuntimeLifecycle: async (options) => {
        lifecycle.resolve(options)
        const footer = new RunFooter(app.renderer, {
          ...options,
          directory: options.getDirectory,
          agents: [],
          references: [],
          modelLabel: "",
          first: true,
          wrote: false,
          theme: RUN_THEME_MONO,
          tuiConfig: config,
          miniSettings: { current: { ...resolveMiniSettings(), mono: true } },
          onEditorOpen: async () => undefined,
          subscribeThemeSignal: () => () => {},
        })
        // Fix the fixture's input ID before runtime admission; the recorded HTTP bytes remain completely raw.
        const subscribe = footer.onPrompt.bind(footer)
        footer.onPrompt = (listener) =>
          subscribe((prompt) => listener({ ...prompt, messageID: "msg_no_agent_request" }))
        const emit = footer.event.bind(footer)
        footer.event = (event) => {
          events.push(event)
          emit(event)
          if (event.type === "catalog" && event.agents.length === 2) catalog.resolve()
          if (event.type === "model") shown.resolve()
          if (event.type === "turn.idle") idle.resolve()
        }
        ready.resolve(footer)
        return {
          footer,
          onResize: () => () => {},
          refreshTheme() {},
          setTitle() {},
          resetForReplay: async () => {},
          close: async () => {},
        }
      },
      streamTransport: Promise.resolve({ createSessionTransport, formatUnknownError }),
    },
  )
  void task.catch((error) => failure.reject(error))
  const footer = await ready.promise
  try {
    await Promise.race([Promise.all([shown.promise, catalog.promise]), failure.promise])
    await app.renderOnce()
    const before = app.captureCharFrame()
    const selection = events.findLast((event) => event.type === "model")
    if (input.pick)
      expect(await (await lifecycle.promise).onVariantSelect?.("low")).toMatchObject({
        variant: "low",
        modelLabel: expect.stringContaining(input.profiles ? "opus-5-5" : "Opus 5.5"),
      })
    await app.mockInput.typeText("capture the unnamed fresh session")
    app.mockInput.pressEnter()
    await Promise.race([idle.promise, failure.promise])
    await footer.idle()
    const summary = app.externalOutput.takeText()
    await app.renderOnce()
    const after = app.captureCharFrame()
    ;(input.pick ? picks : captures).push({
      profiles: input.profiles,
      mode: `${input.mode}-hidden=${input.hidden}`,
      requests,
      writes,
    })
    if (process.env.ROW4_F3_CAPTURE_ROOT)
      await Bun.write(
        `${process.env.ROW4_F3_CAPTURE_ROOT}/fresh-no-agent-${input.profiles}-${input.mode}-${input.hidden}${input.pick ? "-picked" : ""}.json`,
        JSON.stringify({ before, summary, after }, null, 2) + "\n",
      )
    expect(writes.filter((request) => request.path.endsWith("/prompt"))).toHaveLength(1)
    expect(writes.filter((request) => request.path.endsWith("/agent"))).toEqual([])
    const models = writes.filter((request) => request.path.endsWith("/model"))
    expect(models.map((request) => JSON.parse(request.body))).toEqual(
      input.pick ? [{ model: { ...configured, variant: "low" } }] : [],
    )
    expect(selection).toMatchObject({ selection: { providerID: "anthropic", modelID: "opus-5-5" } })
    if (!input.pick) expect(events.findLast((event) => event.type === "variants")).toMatchObject({ current: "xhigh" })
    expect(before).toContain("principal")
    expect(before).toContain(input.profiles ? "opus-5-5" : "Opus 5.5")
    expect(summary).toContain("principal")
    expect(summary).toContain(input.profiles ? "opus-5-5" : "Opus 5.5")
    expect(after).toContain(input.profiles ? "opus-5-5" : "Opus 5.5")
  } finally {
    footer.close()
    stream.disconnect()
    await task
    footer.destroy()
    app.renderer.destroy()
  }
})
