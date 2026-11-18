import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { loadRunAgents, loadRunReferences, runProviders } from "../../src/mini/catalog.shared"
import { resolveRunAgent } from "../../src/mini/footer"
import { catalogModel, catalogProvider } from "./fixture/catalog"

afterEach(() => {
  mock.restore()
})

describe("run catalog shared", () => {
  test("the existing agent HTTP response carries the role signal through Mini projection into saved-ID resolution", async () => {
    for (const enabled of [true, false]) {
      const client = OpenCode.make({
        baseUrl: "https://opencode.test",
        fetch: Object.assign(
          async () =>
            Response.json({
              location: { directory: "/tmp" },
              data: [
                {
                  id: "build",
                  name: "Build",
                  mode: "primary",
                  hidden: false,
                  ...(enabled ? { roleProfiles: true } : {}),
                },
                {
                  id: "old",
                  name: "Exact old agent",
                  mode: "subagent",
                  hidden: true,
                  modelProfiles: [{ alias: "one", model: { providerID: "test", id: "one", variant: "high" } }],
                  ...(enabled ? { roleProfiles: true } : {}),
                },
              ],
            }),
          { preconnect: fetch.preconnect },
        ),
      })
      const agents = await loadRunAgents(client, { directory: "/tmp" })
      expect(resolveRunAgent(agents, "old")?.id).toBe(enabled ? "old" : undefined)
      expect(agents[1].modelProfiles?.[0].model.variant).toBe("high")
    }
  })
  test("one Mini list projection retains the same resolution snapshot with the profile rows", async () => {
    const map = { old: { agent: "partner", profile: "preferred" } }
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const list = spyOn(client.agent, "list").mockResolvedValue({
      location: { directory: "/tmp" },
      data: [
        {
          id: "partner",
          name: "Partner",
          mode: "primary",
          hidden: false,
          roleProfiles: true,
          modelProfiles: [{ alias: "preferred", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" } }],
          agentResolution: map,
        },
      ],
    } as never)
    const agents = await loadRunAgents(client, { directory: "/tmp" })
    expect(list).toHaveBeenCalledTimes(1)
    expect(agents[0]?.agentResolution).toBe(map)
    expect(resolveRunAgent(agents, "old")?.id).toBe("partner")
  })
  test("loads visible project references from the current reference catalog", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const list = spyOn(client.reference, "list").mockImplementation(
      () =>
        Promise.resolve({
          location: { directory: "/tmp", project: { id: "proj_1", directory: "/tmp" } },
          data: [
            {
              name: "effect",
              path: "/repos/effect",
              description: "Effect v4 sources",
              source: { type: "local", path: "/repos/effect" },
            },
            {
              name: "secret",
              path: "/repos/secret",
              hidden: true,
              source: { type: "local", path: "/repos/secret" },
            },
          ],
        }) as never,
    )

    const references = await loadRunReferences(client, { directory: "/tmp" })

    expect(list).toHaveBeenCalledWith({ location: { directory: "/tmp" } })
    expect(references).toMatchObject([{ name: "effect", path: "/repos/effect", description: "Effect v4 sources" }])
  })

  test("merges current providers and models into the footer catalog shape", () => {
    const providers = runProviders(
      [catalogProvider("openai", "OpenAI")],
      [
        catalogModel({
          id: "gpt-5",
          modelID: "openai",
          providerID: "openai",
          name: "Little Frank",
          variants: ["high"],
        }),
      ],
    )

    expect(providers).toEqual([
      {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-5": {
            name: "Little Frank",
            cost: {
              input: 0,
            },
            limit: {
              context: 128_000,
            },
            status: "active",
            variants: {
              high: {},
            },
          },
        },
      },
    ])
  })
})
