import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent } from "../src/promise"

// CP-ocp-058 S3, client side: a located integration.updated refreshes integration, model and provider for the location
// it names and leaves another location's caches alone; an unlocated one (what a plugin's reload sent before S3) is
// dropped. The event feed spans all server locations, so this is resource-key isolation, not per-window traffic.
test("integration.updated refreshes only the location it names; an unlocated notice is dropped", async () => {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const requests: URL[] = []
  const current = { name: "Before" }
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      requests.push(url)
      const directory = url.searchParams.get("location[directory]") ?? "/project"
      const location = { directory, project: { id: directory, directory, canonical: directory } }
      if (url.pathname === "/api/integration")
        return Response.json({
          location,
          data: [{ id: "acme", name: current.name, methods: [], connections: [], source: "builtin" }],
        })
      if (url.pathname === "/api/provider")
        return Response.json({
          location,
          data: [{ id: "company", name: current.name, activation: "enabled", package: "aisdk:@ai-sdk/openai" }],
        })
      if (url.pathname === "/api/model")
        return Response.json({
          location,
          data: [
            {
              id: "chat",
              modelID: "chat",
              providerID: "company",
              name: current.name,
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              variants: [],
              time: { released: 0 },
              cost: [],
              status: "active",
              enabled: true,
              limit: { context: 8192, output: 1024 },
            },
          ],
        })
      throw new Error(`Unexpected request: ${request.url}`)
    },
  })
  const setup = createRoot((dispose) => ({
    data: createData({
      api: () => api,
      directory: "/project",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
      connection: { status: () => "connected" },
    }),
    dispose,
  }))
  const project = { directory: "/project" }
  const other = { directory: "/other" }
  const emit = (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event }))
  const names = (location: { directory: string }) => [
    setup.data.location.integration.list(location)?.[0]?.name,
    setup.data.location.model.list(location)?.[0]?.name,
    setup.data.location.provider.list(location)?.[0]?.name,
  ]

  try {
    await Promise.all(
      [project, other].flatMap((location) => [
        setup.data.location.integration.sync(location),
        setup.data.location.model.sync(location),
        setup.data.location.provider.sync(location),
      ]),
    )
    const untouched = [
      setup.data.location.integration.list(other),
      setup.data.location.model.list(other),
      setup.data.location.provider.list(other),
    ]
    requests.length = 0
    current.name = "After"

    emit({ id: "evt_integration_unlocated", created: 1, type: "integration.updated", data: {} })
    await Bun.sleep(100)
    expect(requests).toEqual([])
    expect(names(project)).toEqual(["Before", "Before", "Before"])

    emit({ id: "evt_integration_located", created: 2, type: "integration.updated", location: project, data: {} })
    await wait(() => names(project).every((name) => name === "After"))
    expect(requests.map((url) => [url.pathname, url.searchParams.get("location[directory]")]).toSorted()).toEqual([
      ["/api/integration", "/project"],
      ["/api/model", "/project"],
      ["/api/provider", "/project"],
    ])
    expect(setup.data.location.integration.list(other)).toBe(untouched[0])
    expect(setup.data.location.model.list(other)).toBe(untouched[1])
    expect(setup.data.location.provider.list(other)).toBe(untouched[2])
    expect(names(other)).toEqual(["Before", "Before", "Before"])
  } finally {
    setup.dispose()
  }
})

async function wait(check: () => boolean) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 2_000) throw new Error("Timed out waiting for condition")
    await Bun.sleep(10)
  }
}
