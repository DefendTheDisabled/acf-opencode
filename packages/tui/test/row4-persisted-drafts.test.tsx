import { expect, test } from "bun:test"
import path from "node:path"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { emptyPrompt } from "../src/prompt/history"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// Cross-lane composition proof: restoring content is not a model/agent picker action.
test.each([{ enabled: true }, { enabled: false }])(
  "a restored draft preserves the stored full selection, role profiles=$enabled",
  async (arm) => {
    const enabled = arm.enabled
    await using state = await tmpdir()
    const id = `ses_${crypto.randomUUID()}`
    const text = "recover only this unsent text"
    const stored = { providerID: "demo", id: "gpt-6.1-sol", variant: "low" }
    const preferred = { providerID: "demo", id: "gpt-6.2-astra", variant: "max" }
    const location = { directory, project: { id: "project", directory, canonical: directory } }
    const session = {
      id,
      projectID: "project",
      title: "Stored selection survives draft restore",
      agent: "principal-old",
      model: stored,
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const changes: Array<{ type: string; body: unknown }> = []
    const sent = Promise.withResolvers<void>()
    takeDraft(id)
    await Bun.write(
      path.join(state.path, "test", "prompt-drafts.json"),
      JSON.stringify({
        version: 1,
        drafts: [
          {
            window: `closed-${crypto.randomUUID()}`,
            key: id,
            time: Date.now(),
            rev: "before-restart",
            prompt: { ...emptyPrompt(), text },
          },
        ],
      }),
    )
    try {
      await using setup = await createAppFixture({
        state: state.path,
        width: 120,
        height: 34,
        config: { animations: false, tabs: { enabled: false } },
        args: { sessionID: id },
        fetch: async (url, request) => {
          if (url.pathname === "/api/location") return json(location)
          if (url.pathname === "/api/config") return json([])
          if (url.pathname === "/api/agent")
            return json({
              location,
              data: [
                {
                  id: enabled ? "principal" : "principal-old",
                  mode: "primary",
                  hidden: false,
                  permissions: [],
                  model: preferred,
                  ...(enabled
                    ? {
                        roleProfiles: true,
                        modelProfiles: [
                          { alias: "preferred", model: preferred },
                          { alias: "older", model: { ...stored, variant: "high" } },
                        ],
                        agentResolution: { "principal-old": { agent: "principal", profile: "preferred" } },
                      }
                    : undefined),
                },
              ],
            })
          if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
          if (url.pathname === "/api/model")
            return json({
              location,
              data: [stored, preferred].map((model) => ({
                ...model,
                name: model.id === stored.id ? "Stored Sol" : "Preferred Astra",
                variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
                cost: [],
                time: { released: 0 },
              })),
            })
          if (url.pathname === `/api/session/${id}`) return json({ data: session })
          if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
            return json({ data: [], cursor: {} })
          const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|prompt)$/)?.[1]
          if (!type || request.method !== "POST") return undefined
          const body = await request.text()
          changes.push({ type, body: body ? JSON.parse(body) : undefined })
          if (type === "prompt") {
            sent.resolve()
            return json({ data: {} })
          }
          return new Response(null, { status: 204 })
        },
      })
      await setup.ready
      await setup.waitForFrame(
        (frame) =>
          setup.renderer.currentFocusedEditor?.plainText === text && frame.includes(enabled ? stored.id : "Stored Sol"),
      )
      expect(changes).toEqual([])
      expect(setup.captureCharFrame()).not.toContain("Preferred Astra")
      expect(setup.captureCharFrame()).not.toContain(preferred.id)
      setup.mockInput.pressEnter()
      await sent.promise
      expect(changes.filter((change) => change.type === "agent")).toEqual([])
      expect(changes.filter((change) => change.type === "model")).toEqual(
        enabled ? [] : [{ type: "model", body: { model: stored } }],
      )
      expect(changes.at(-1)).toMatchObject({ type: "prompt", body: { text } })
    } finally {
      takeDraft(id)
    }
  },
)
