import { describe, expect, test } from "bun:test"
import { currentValue } from "./select-options"
import {
  durableEvent,
  ephemeralEvent,
  makeSession,
  rpcError,
  secondModel,
  startSession,
  startWire,
} from "./wire-fixture"

describe("acp catalog and config options over the wire", () => {
  // ACF: aliases are projected, never eagerly written on resume; an explicitly picked model may write effort.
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
    const paths = [
      "/api/plugin",
      "/api/model",
      "/api/model/default",
      "/api/agent",
      "/api/command",
      "/api/skill",
      "/api/provider",
    ]
    const count = () =>
      paths.map(
        (path) => acp.server.requests.filter((request) => request.method === "GET" && request.path === path).length,
      )
    // Non-vacuous baseline: both resumes already consumed this one complete cached catalog generation.
    const before = count()
    expect(before).toEqual(paths.map(() => 1))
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

  test.each(["gemini", "build"])("ACF: ACP checks saved mode %s before restoring MCP servers", async (agent) => {
    await using acp = await startWire()
    const sessionID = "ses_mcp_resume"
    const cwd = "/workspace"
    const reason = "Cannot resume this session: its Gemini model is no longer available. Start a new session."
    acp.server.catalog.agents = acp.server.catalog.agents.map((item) => ({
      ...item,
      roleProfiles: true as const,
      agentResolution: { gemini: { reason } },
    }))
    acp.server.sessions.set(sessionID, makeSession(sessionID, { agent }))
    await acp.initialize()
    await acp.request("session/resume", {
      sessionId: sessionID,
      cwd,
      mcpServers: [{ name: "fixture-tools", command: "bun", args: ["fixture.ts"], env: [] }],
    })

    // ACF: observe the native registration method, not the later prompt POST.
    const registration = (request: (typeof acp.server.requests)[number]) =>
      request.method === "PUT" && request.path === "/api/experimental/mcp/fixture-tools"
    const adds = () => acp.server.requests.filter(registration)
    expect(adds()).toHaveLength(1)
    expect(acp.server.mcp).toMatchObject([{ name: "fixture-tools", directory: cwd }])
    acp.server.send(
      ephemeralEvent("location.shutdown", {}, { directory: cwd }),
      durableEvent("session.renamed", { sessionID, title: "After shutdown" }),
    )
    // This title arrives on the same subscription, after the cached MCP registration was cleared.
    await acp.waitForUpdate(
      (item) =>
        item.sessionId === sessionID &&
        item.update.sessionUpdate === "session_info_update" &&
        item.update.title === "After shutdown",
    )

    if (agent === "gemini") {
      expect(await rpcError(acp.prompt(sessionID, "retained input"))).toMatchObject({
        code: -32602,
        message: `Invalid params: ${reason}`,
      })
      expect(adds()).toHaveLength(1)
      expect(acp.server.submissions).toEqual([])
    } else {
      await acp.prompt(sessionID, "retained input")
      expect(adds()).toHaveLength(2)
      expect(acp.server.prompts).toHaveLength(1)
      const requests = acp.server.requests
      const prompt = requests.findIndex(
        (request) => request.method === "POST" && request.path === `/api/session/${sessionID}/prompt`,
      )
      expect(prompt).toBeGreaterThan(requests.findLastIndex(registration))
    }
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

  test("keeps the previous selection when a model or agent switch fails (#59789)", async () => {
    const failing = new Set<string>()
    await using acp = await startSession({
      fetch: (request) => {
        const kind = request.path.split("/").at(-1) ?? ""
        if (request.method !== "POST" || !failing.delete(kind)) return undefined
        return Response.json({ _tag: "ServiceUnavailableError", message: "unavailable" }, { status: 503 })
      },
    })
    const set = (configId: string, value: string) =>
      acp.request("session/set_config_option", { sessionId: acp.sessionId, configId, value })
    await set("effort", "high")
    failing.add("model").add("agent")

    await rpcError(set("model", "test/second-model"))
    await rpcError(set("mode", "plan"))
    const selected = await set("effort", "high")

    expect(currentValue(selected, "model")).toBe("test/test-model")
    expect(currentValue(selected, "effort")).toBe("high")
    expect(currentValue(selected, "mode")).toBe("build")
  })

  test("answers with the newest selection when an earlier switch's echo lands late (#60316)", async () => {
    await using acp = await startSession()
    const sessionID = acp.sessionId
    const set = (configId: string, value: string) =>
      acp.request("session/set_config_option", { sessionId: sessionID, configId, value })
    const echo = (id: string, variant?: string) =>
      durableEvent("session.model.selected", {
        sessionID,
        model: { providerID: "test", id, ...(variant ? { variant } : {}) },
      })

    await set("model", "test/second-model")
    await set("model", "test/test-model")
    acp.server.send(
      echo("second-model"),
      // Selection and title events share one stream, so the title arriving means the echo was seen.
      durableEvent("session.renamed", { sessionID, title: "seen" }),
    )
    await acp.waitForUpdate((item) => item.update.sessionUpdate === "session_info_update")
    const selected = await set("effort", "high")

    expect(currentValue(selected, "model")).toBe("test/test-model")
    expect(currentValue(selected, "effort")).toBe("high")
    expect(acp.updates.filter((item) => item.update.sessionUpdate === "config_option_update")).toEqual([])

    // Once its own switches are echoed, another client's switch still reaches this one.
    acp.server.send(echo("test-model"), echo("test-model", "high"), echo("second-model"))
    const update = await acp.waitForUpdate((item) => item.update.sessionUpdate === "config_option_update")
    expect(
      currentValue(update.update.sessionUpdate === "config_option_update" ? update.update : undefined, "model"),
    ).toBe("test/second-model")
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
          { value: "test/second-model", name: "Test Provider / Second Model" },
          { value: "test/test-model", name: "Test Provider / Test Model" },
        ],
      }),
    )
    expect(currentValue(selected, "model")).toBe("test/second-model")
  })
})
