import { afterAll, describe, expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import { createSessionTransport, formatUnknownError } from "../../src/mini/stream-v2.transport"
import type { MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"
import { createEventStream, createFetch, json } from "../fixture/tui-client"

type CapturedRequest = { method: string; path: string; url: string; headers: [string, string][]; body: string }
const captures: Array<{ profiles: boolean; mode: string; requests: CapturedRequest[]; writes: CapturedRequest[] }> = []

// Optional task-owned evidence goes outside the repository; ordinary test runs write nothing.
afterAll(async () => {
  if (process.env.ROW4_REQUEST_CAPTURE)
    await Bun.write(process.env.ROW4_REQUEST_CAPTURE, JSON.stringify(captures, null, 2) + "\n")
})

function host(preference: boolean): MiniHost {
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
    preferences: {
      resolveVariant: async (model) => (preference && model?.providerID === "native" ? "low" : undefined),
      saveVariant: async () => {},
    },
  }
}

describe("Mini default display does not choose a request model", () => {
  for (const profiles of [false, true])
    for (const mode of ["fresh", "resume-absent", "resume-saved", "native-preference"])
      test(`captures real SDK request bytes without a picker: profiles=${profiles}, ${mode}`, async () => {
        const sessionID = "ses_default_request"
        const location = { directory: "/tmp", project: { id: "project", directory: "/tmp", canonical: "/tmp" } }
        const saved = mode === "resume-saved" ? { providerID: "saved", id: "saved-model", variant: "high" } : undefined
        const configured = { providerID: "agent", id: "agent-model", variant: "max" }
        const native = catalogModel({ id: "native-model", providerID: "native", variants: ["low", "max"] })
        const info = {
          id: sessionID,
          projectID: "project",
          title: "Request capture",
          location,
          agent: "principal",
          model: saved,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
        }
        const requests: CapturedRequest[] = []
        const writes: CapturedRequest[] = []
        const idle = Promise.withResolvers<void>()
        const ready = Promise.withResolvers<void>()
        const failure = Promise.withResolvers<never>()
        const current = host(mode === "native-preference")
        current.diagnostics.trace = {
          write(type, data) {
            if (type === "recv.reconnect") failure.reject(new Error(JSON.stringify(data)))
          },
        }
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
                  name: "Principal",
                  mode: "primary",
                  hidden: false,
                  permissions: [],
                  request: { settings: {}, headers: {}, body: {} },
                  model: configured,
                  ...(profiles ? { roleProfiles: true, modelProfiles: [{ alias: "first", model: configured }] } : {}),
                },
              ],
            })
          if (url.pathname === "/api/provider")
            return json({
              location,
              data: [
                catalogProvider("native", "Native"),
                catalogProvider("agent", "Agent"),
                catalogProvider("saved", "Saved"),
              ],
            })
          if (url.pathname === "/api/model")
            return json({
              location,
              data: [
                native,
                catalogModel({ ...configured, variants: ["low", "max"] }),
                catalogModel({ id: "saved-model", providerID: "saved", variants: ["low", "high"] }),
              ],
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
          if (url.pathname === `/api/session/${sessionID}/agent` || url.pathname === `/api/session/${sessionID}/model`)
            return new Response(null, { status: 204 })
          if (url.pathname === `/api/experimental/session/${sessionID}/wait`) return new Response(null, { status: 204 })
          if (url.pathname === `/api/session/${sessionID}/prompt`)
            return json({
              data: {
                id: "msg_default_request",
                sessionID,
                type: "user",
                payload: { text: "capture this request" },
                delivery: "steer",
                time: { created: 1 },
              },
            })
        }, stream)
        const sdk = OpenCode.make({ baseUrl: "https://opencode.test", fetch: wire.fetch })
        const ui = createFooterApiFixture()
        const emit = ui.api.event.bind(ui.api)
        ui.api.event = (event) => {
          emit(event)
          if (event.type === "model") ready.resolve()
          if (event.type === "turn.idle") idle.resolve()
        }
        const append = ui.api.append.bind(ui.api)
        ui.api.append = (event) => {
          append(event)
          if (event.kind === "error") failure.reject(new Error(event.text))
        }
        const task = runInteractiveDeferredMode(
          {
            host: current,
            sdk,
            directory: "/tmp",
            agent: undefined,
            model: undefined,
            variant: undefined,
            files: [],
            target: async () => ({
              sessionID,
              location,
              agent: info.agent,
              model: saved && { providerID: saved.providerID, modelID: saved.id },
              variant: saved?.variant,
              resume: mode.startsWith("resume"),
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
            streamTransport: Promise.resolve({ createSessionTransport, formatUnknownError }),
          },
        )
        void task.catch((error) => failure.reject(error))
        try {
          await Promise.race([Promise.all([ready.promise, ui.promptReady]), failure.promise])
          expect(ui.submit({ messageID: "msg_default_request", text: "capture this request", parts: [] })).toBe(true)
          await Promise.race([idle.promise, failure.promise])
          expect(writes.filter((request) => request.path.endsWith("/prompt"))).toHaveLength(1)
          const models = writes.filter((request) => request.path.endsWith("/model"))
          if (mode === "resume-saved")
            expect(models.map((request) => JSON.parse(request.body))).toEqual([{ model: saved }])
          else if (mode === "native-preference")
            expect(models.map((request) => JSON.parse(request.body))).toEqual([
              { model: { id: native.id, providerID: native.providerID, variant: "low" } },
            ])
          else expect(models).toEqual([])
          captures.push({ profiles, mode, requests, writes })
        } finally {
          ui.api.close()
          stream.disconnect()
          await task
        }
      })
})
