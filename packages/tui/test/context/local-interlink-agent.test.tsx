import { expect, test } from "bun:test"
import type { AgentInfo, ConfigEntry, SessionInfo } from "@opencode/client"
import { agent, renderLocal, session } from "../fixture/local"
import { json } from "../fixture/tui-client"

// ACF CP-ocp-104 §2.3 (B3; audit M-3, CP-103 proof 29): a top-level session Interlink started with an agent the picker
// does not list keeps that agent where Interlink is on in its Location. Everything else resolves as upstream does.

const agents: AgentInfo[] = [
  agent("build"),
  agent("plan"),
  { ...agent("general"), mode: "subagent" },
  { ...agent("secret"), hidden: true },
]
const sessions: SessionInfo[] = [
  session("ses_general", undefined, "general"),
  session("ses_plan", undefined, "plan"),
  session("ses_secret", undefined, "secret"),
  { ...session("ses_child", undefined, "general"), parentID: "ses_plan" },
]
const on: ConfigEntry[] = [{ type: "document", info: { interlink: { enabled: true } } }]
const off: ConfigEntry[] = [
  { type: "document", info: { interlink: { enabled: true } } },
  { type: "document", info: { interlink: { enabled: false } } },
]

async function current(input: { entries: ConfigEntry[]; sessionID: string; args?: { agent?: string } }) {
  await using setup = await renderLocal({
    agents,
    sessions,
    args: input.args,
    fetch: (url) => {
      if (url.pathname === "/api/config") return json(input.entries)
    },
  })
  await setup.data.session.sync(input.sessionID)
  setup.route.navigate({ type: "session", sessionID: input.sessionID })
  return setup.local.agent.current()?.id
}

test("with Interlink on, a top-level session keeps its unlisted saved agent", async () => {
  expect(await current({ entries: on, sessionID: "ses_general" })).toBe("general")
})

test("controls: Interlink off or unset, a child session and a listed agent resolve as upstream", async () => {
  expect(await current({ entries: off, sessionID: "ses_general" })).toBe("build")
  expect(await current({ entries: [], sessionID: "ses_general" })).toBe("build")
  expect(await current({ entries: on, sessionID: "ses_child" })).toBe("build")
  expect(await current({ entries: on, sessionID: "ses_plan" })).toBe("plan")
})

// ACF: upstream #66795 keeps a saved hidden primary active (e.g. after a command selects it).
// This is native selection, not the Interlink exception for an unlisted subagent, and cannot add a picker row.
test("a saved hidden primary stays active with Interlink on or off but never enters the picker", async () => {
  for (const entries of [on, off]) {
    await using setup = await renderLocal({
      agents,
      sessions,
      fetch: (url) => {
        if (url.pathname === "/api/config") return json(entries)
      },
    })
    await setup.data.session.sync("ses_secret")
    setup.route.navigate({ type: "session", sessionID: "ses_secret" })
    expect(setup.local.agent.current()?.id).toBe("secret")
    expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  }
})

test("a launch argument keeps native precedence, listed or not (audit n-5)", async () => {
  expect(await current({ entries: on, sessionID: "ses_general", args: { agent: "plan" } })).toBe("plan")
  expect(await current({ entries: on, sessionID: "ses_general", args: { agent: "general" } })).toBe("build")
})

test("an explicit choice still switches, and the picker still lists only selectable agents", async () => {
  await using setup = await renderLocal({
    agents,
    sessions,
    fetch: (url) => {
      if (url.pathname === "/api/config") return json(on)
    },
  })
  await setup.data.session.sync("ses_general")
  setup.route.navigate({ type: "session", sessionID: "ses_general" })
  expect(setup.local.agent.current()?.id).toBe("general")
  expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  setup.local.agent.set("plan")
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.local.agent.set("general")
  expect(setup.local.agent.current()?.id).toBe("plan")
})
