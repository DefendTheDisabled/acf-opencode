import type { SessionInfo } from "@opencode/client"
import { directory, json, type FetchHandler } from "./tui-client"

// Three Sessions behind one fake backend for the CP-ocp-099 sidebar tests and native walk: a root with a transcript,
// another root, and a child of the first. A tag keeps IDs unique per test, because prompt drafts outlive an app
// instance.
export function sidebarSessions(tag = "") {
  const create = (name: "root" | "other" | "child", parentID?: string) => {
    const id = `ses_cp099_${name}${tag}`
    const title = `CP099 NATIVE ${name.toUpperCase()}`
    return {
      id,
      title,
      message: { id: `msg_cp099_${name}${tag}`, type: "user", text: `CP099 transcript ${name}`, time: { created: 1 } },
      info: {
        id,
        title,
        projectID: "proj_cp099",
        location: { directory },
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 },
        ...(parentID ? { parentID } : {}),
      } satisfies SessionInfo,
    }
  }
  const root = create("root")
  return { root, other: create("other"), child: create("child", root.id) }
}

// Everything the native session screen asks for beyond tui-client's defaults. The prompt is only usable with an agent
// and a model, so those are the session-panel fixture's.
export function sidebarBackend(sessions: ReturnType<typeof sidebarSessions>): FetchHandler {
  const location = { directory, project: { id: "proj_cp099", directory, canonical: directory } }
  const all = [sessions.root, sessions.other, sessions.child]
  return (url) => {
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "fixture", name: "Model", variants: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
    const match = /^\/api\/session\/([^/]+)(?:\/(message|inbox))?$/.exec(url.pathname)
    const session = all.find((item) => item.id === match?.[1])
    if (!match || !session) return undefined
    if (match[2] === "inbox") return json({ data: [] })
    if (match[2] === "message") return json({ data: [session.message], cursor: {} })
    return json({ data: session.info })
  }
}
