import { describe, expect, test } from "bun:test"
import { currentValue } from "./select-options"
import { makeSession, rpcError, secondModel, startWire } from "./wire-fixture"

describe("acp catalog and config options over the wire", () => {
  test("ACP resolves the published alias without an eager commit; re-picking canonical mode is not a model reset", async () => {
    await using acp = await startWire()
    const pointer = { providerID: "test", id: secondModel.id, variant: "medium" }
    const map = { old: { agent: "plan", profile: "preferred" } }
    acp.server.catalog.agents = acp.server.catalog.agents.map((agent) => ({
      ...agent,
      roleProfiles: true as const,
      agentResolution: map,
    }))
    Object.assign(acp.server.catalog.agents[1]!, { modelProfiles: [{ alias: "preferred", model: pointer }] })
    acp.server.sessions.set(
      "ses_alias",
      makeSession("ses_alias", { agent: "old", model: { providerID: "test", id: "test-model", variant: "high" } }),
    )
    acp.server.sessions.set("ses_absent", makeSession("ses_absent", { agent: "old" }))
    await acp.initialize()
    const loaded = await acp.request("session/resume", { sessionId: "ses_alias", cwd: "/workspace", mcpServers: [] })
    const absent = await acp.request("session/resume", { sessionId: "ses_absent", cwd: "/workspace", mcpServers: [] })
    expect(currentValue(loaded, "mode")).toBe("plan")
    expect(currentValue(loaded, "model")).toBe("test/test-model")
    expect(currentValue(loaded, "effort")).toBe("high")
    expect(currentValue(absent, "model")).toBe("test/second-model")
    expect(currentValue(absent, "effort")).toBe("medium")
    const paths = ["/api/plugin", "/api/model", "/api/model/default", "/api/agent", "/api/command"]
    const count = () =>
      paths.map(
        (path) => acp.server.requests.filter((request) => request.method === "GET" && request.path === path).length,
      )
    // Non-vacuous baseline: both resumes already consumed this one complete cached catalog generation.
    const before = count()
    expect(before).toEqual([1, 1, 1, 1, 1])
    await acp.request("session/set_mode", { sessionId: "ses_alias", modeId: "plan" })
    expect(acp.server.selections).toEqual([])
    expect(count()).toEqual(before)
    const changed = await acp.request("session/set_config_option", {
      sessionId: "ses_alias",
      configId: "model",
      value: "test/second-model",
    })
    expect(currentValue(changed, "effort")).toBe("medium")
    expect(acp.server.selections).toEqual([{ sessionID: "ses_alias", model: pointer }])
  })

  test("ACP retirement map gives the exact clear reason, without selection or admission", async () => {
    await using acp = await startWire()
    const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
    acp.server.catalog.agents = acp.server.catalog.agents.map((agent) => ({
      ...agent,
      roleProfiles: true as const,
      agentResolution: { gemini: { reason } },
    }))
    acp.server.sessions.set("ses_gemini", makeSession("ses_gemini", { agent: "gemini" }))
    await acp.initialize()
    await acp.request("session/resume", { sessionId: "ses_gemini", cwd: "/workspace", mcpServers: [] })
    const error = await rpcError(
      acp.request("session/prompt", { sessionId: "ses_gemini", prompt: [{ type: "text", text: "retained input" }] }),
    )
    expect(error).toMatchObject({ code: -32602, message: `Invalid params: ${reason}` })
    expect(acp.server.selections).toEqual([])
    expect(acp.server.submissions).toEqual([])
  })
  test("catalog signal preserves a hidden saved mode and supplies omitted effort over the existing ACP transport", async () => {
    await using acp = await startWire()
    acp.server.catalog.agents.forEach((agent) => Object.assign(agent, { roleProfiles: true }))
    acp.server.catalog.agents.push({
      ...acp.server.catalog.agents[0],
      id: "old",
      name: "Old",
      hidden: true,
      mode: "subagent",
      roleProfiles: true,
      modelProfiles: [{ alias: "second", model: { providerID: "test", id: secondModel.id, variant: "medium" } }],
    })
    acp.server.sessions.set(
      "ses_old",
      makeSession("ses_old", { agent: "old", model: { providerID: "test", id: "test-model", variant: "high" } }),
    )
    await acp.initialize()
    const loaded = await acp.request("session/resume", { sessionId: "ses_old", cwd: "/workspace", mcpServers: [] })
    expect(currentValue(loaded, "mode")).toBe("old")
    expect(acp.server.selections).toEqual([])
    const changed = await acp.request("session/set_config_option", {
      sessionId: "ses_old",
      configId: "model",
      value: "test/second-model",
    })
    expect(currentValue(changed, "mode")).toBe("old")
    expect(currentValue(changed, "effort")).toBe("medium")
    expect(acp.server.selections).toEqual([
      { sessionID: "ses_old", model: { providerID: "test", id: secondModel.id, variant: "medium" } },
    ])
  })

  test("missing saved mode refuses an ACP prompt without admission or selection commits", async () => {
    await using acp = await startWire()
    acp.server.catalog.agents.forEach((agent) => Object.assign(agent, { roleProfiles: true }))
    acp.server.sessions.set(
      "ses_retired",
      makeSession("ses_retired", { agent: "retired", model: { providerID: "test", id: "test-model" } }),
    )
    await acp.initialize()
    const loaded = await acp.request("session/resume", { sessionId: "ses_retired", cwd: "/workspace", mcpServers: [] })
    expect(currentValue(loaded, "mode")).toBe("retired")
    expect(
      await rpcError(
        acp.request("session/prompt", {
          sessionId: "ses_retired",
          prompt: [{ type: "text", text: "preserve my input" }],
        }),
      ),
    ).toMatchObject({ code: -32602 })
    expect(acp.server.selections).toEqual([])
    expect(acp.server.submissions).toEqual([])
  })
  test("switches model, effort, and mode against the warm catalog", async () => {
    await using acp = await startWire()
    acp.server.catalog.models.push({ ...secondModel, providerID: "test/sub" })
    await acp.initialize()
    const sessionId = (await acp.newSession()).sessionId
    const set = (configId: string, value: string) =>
      acp.request("session/set_config_option", { sessionId, configId, value })

    const selectedModel = await set("model", "test/second-model")
    const selectedEffort = await set("effort", "medium")
    const selectedMode = await set("mode", "plan")
    await acp.request("session/set_mode", { sessionId, modeId: "build" })

    expect(currentValue(selectedModel, "model")).toBe("test/second-model")
    expect(currentValue(selectedModel, "effort")).toBe("default")
    expect(currentValue(selectedEffort, "effort")).toBe("medium")
    expect(currentValue(selectedMode, "mode")).toBe("plan")
    expect(acp.server.selections).toEqual([
      { sessionID: sessionId, model: { providerID: "test", id: secondModel.id } },
      { sessionID: sessionId, model: { providerID: "test", id: secondModel.id, variant: "medium" } },
      { sessionID: sessionId, agent: "plan" },
      { sessionID: sessionId, agent: "build" },
    ])

    expect(await rpcError(set("effort", "maximum"))).toMatchObject({ code: -32602, data: { effort: "maximum" } })
    expect(await rpcError(set("mode", "missing"))).toMatchObject({ code: -32602, data: { mode: "missing" } })
    expect(await rpcError(set("missing", "value"))).toMatchObject({ code: -32602, data: { configId: "missing" } })
    expect(await rpcError(set("model", "test/missing-model"))).toMatchObject({
      code: -32602,
      data: { modelId: "test/missing-model" },
    })
    const overlap = "test/sub/second-model"
    expect(currentValue(await set("model", overlap), "model")).toBe(overlap)
    expect(currentValue(await set("model", `${overlap}/low`), "effort")).toBe("low")
  })

  test("answers the first session after a cold location activates its plugins (#52729, #52472)", async () => {
    await using acp = await startWire()
    const plugins = acp.server.catalog.plugins.splice(0)
    acp.server.catalog.models.splice(1)
    await acp.initialize()
    const activated = Bun.sleep(200).then(() => {
      acp.server.catalog.plugins.push(...plugins)
      acp.server.catalog.models.push(secondModel)
    })

    const session = await acp.newSession()
    const selected = await acp.request("session/set_config_option", {
      sessionId: session.sessionId,
      configId: "model",
      value: "test/second-model",
    })
    await activated

    expect(session.configOptions).toContainEqual(
      expect.objectContaining({
        id: "model",
        options: [
          { value: "test/second-model", name: "test/Second Model" },
          { value: "test/test-model", name: "test/Test Model" },
        ],
      }),
    )
    expect(currentValue(selected, "model")).toBe("test/second-model")
  })
})
