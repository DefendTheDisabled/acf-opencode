import type { SessionInfo } from "@opencode/client"

export const interlinkIDs = {
  root: "ses_b5root000AAAAAAAA",
  child: "ses_b5child00BBBBBBBB",
  running: "ses_b5runningCCCCCCCC",
  idle: "ses_b5idle000DDDDDDDD",
  caller: "ses_b5caller0EEEEEEEE",
  message: "ses_b5messageFFFFFFFF",
  later: "ses_b5later00GGGGGGGG",
}

const at = Date.parse("2026-11-15T12:00:00-06:00")
export const interlinkDirectory = "/work/b5"

/** Pure synthetic backend input, also shared by the real native-terminal PNG walk. No Core or live config. */
export function interlinkWindowFixture(on = true) {
  const info = (id: string, title: string, agent: string, parentID?: string, projectID = "proj_b5") =>
    ({
      id,
      title,
      agent,
      parentID,
      projectID,
      location: { directory: projectID === "proj_b5" ? interlinkDirectory : "/work/review" },
      model: { providerID: "fixture", id: "model" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: at, updated: at },
    }) as SessionInfo
  const sessions = [
    info(interlinkIDs.root, "Coordinate the review", "principal-opus"),
    info(interlinkIDs.child, "Check source", "general", interlinkIDs.root),
    info(interlinkIDs.running, "Running review", "principal-gpt", undefined, "proj_review"),
    info(interlinkIDs.idle, "Idle review", "principal-fable", undefined, "proj_review"),
    info(interlinkIDs.caller, "Requesting review", "principal-opus"),
    info(interlinkIDs.message, "Message-only contact", "principal-gpt"),
    info(interlinkIDs.later, "Later review", "principal-fable", undefined, "proj_review"),
  ]
  const identity = (id: string, scope: "selection" | "attempt") => {
    const session = sessions.find((item) => item.id === id)!
    return {
      sessionID: id,
      projectID: session.projectID,
      projectLabel: session.projectID === "proj_b5" ? "B5" : "Reviews",
      agentID: session.agent,
      ...(scope === "selection" ? { selectedModel: session.model } : {}),
      profile: { state: "none" },
      served: scope === "attempt" ? { state: "known", model: session.model } : { state: "unknown" },
      scope,
    }
  }
  const tasks = [
    { id: "msg_b5task001AAAAAAA1", sender: interlinkIDs.root, holder: interlinkIDs.running },
    { id: "msg_b5task002AAAAAAA2", sender: interlinkIDs.root, holder: interlinkIDs.running },
    { id: "msg_b5task003AAAAAAA3", sender: interlinkIDs.root, holder: interlinkIDs.idle },
    { id: "msg_b5task004AAAAAAA4", sender: interlinkIDs.caller, holder: interlinkIDs.root },
    // Another family's task must not turn a historical contact into R's open-task partner or footer count.
    { id: "msg_b5task005AAAAAAA5", sender: interlinkIDs.caller, holder: interlinkIDs.message },
  ]
  const state = {
    tasks,
    requests: [] as string[],
    stopped: [] as string[],
    active: new Set<string>([interlinkIDs.child, interlinkIDs.running, interlinkIDs.message]),
  }
  const view = (id: string) => {
    const root = sessions.find((item) => item.id === id)?.parentID ?? id
    const relevant = state.tasks.filter((task) => task.sender === root || task.holder === root)
    const peers = new Set([root, ...relevant.flatMap((task) => [task.sender, task.holder])])
    return {
      root,
      counts: Object.fromEntries(
        [...peers].map((peer) => [peer, { open: state.tasks.filter((task) => task.holder === peer).length }]),
      ),
      tasks: relevant.map((task) => {
        const incoming = task.holder === root
        const other = incoming ? task.sender : task.holder
        return {
          ...task,
          state: "open",
          admitted: "pending",
          created: at,
          age: 180_000,
          other: {
            sessionID: other,
            projectID: sessions.find((item) => item.id === other)!.projectID,
            identity: identity(other, incoming ? "attempt" : "selection"),
          },
        }
      }),
    }
  }
  const handler = async (url: URL, request: Request): Promise<Response | undefined> => {
    state.requests.push(url.pathname)
    const directory = url.searchParams.get("location[directory]") ?? interlinkDirectory
    const location = {
      directory,
      project: { id: "proj_b5", directory: interlinkDirectory, canonical: interlinkDirectory },
    }
    if (url.pathname === "/api/config")
      return Response.json([{ type: "document", info: { experimental: { interlink: { enabled: on } } } }])
    if (url.pathname === "/api/project")
      return Response.json([
        {
          id: "proj_b5",
          canonical: interlinkDirectory,
          name: "B5",
          sandboxes: [],
          time: { created: at, updated: at, active: at },
        },
        {
          id: "proj_review",
          canonical: "/work/review",
          name: "Reviews",
          sandboxes: [],
          time: { created: at, updated: at, active: at },
        },
      ])
    if (url.pathname === "/api/agent")
      return Response.json({
        location,
        data: ["principal-opus", "principal-gpt", "principal-fable", "general"].map((id) => ({
          id,
          mode: id === "general" ? "subagent" : "primary",
          hidden: false,
          permissions: [],
        })),
      })
    if (url.pathname === "/api/model")
      return Response.json({
        location,
        data: [{ id: "model", providerID: "fixture", name: "Fixture model", variants: [] }],
      })
    if (url.pathname === "/api/provider") return Response.json({ location, data: [{ id: "fixture", name: "Fixture" }] })
    if (url.pathname === "/api/session/active")
      return Response.json({ data: Object.fromEntries([...state.active].map((id) => [id, { type: "running" }])) })
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return Response.json({
        data: sessions.filter((item) => (item.parentID ?? null) === (parent === "null" ? null : parent)),
        cursor: {},
      })
    }
    const interlink = /^\/api\/experimental\/interlink\/session\/([^/]+)$/.exec(url.pathname)
    if (interlink) return Response.json(view(interlink[1]!))
    const contacts = /^\/api\/experimental\/interlink\/session\/([^/]+)\/(contacts|contact-headers)$/.exec(url.pathname)
    if (contacts) {
      const root = sessions.find((item) => item.id === contacts[1])?.parentID ?? contacts[1]!
      const ids = new Set([
        interlinkIDs.running,
        interlinkIDs.idle,
        interlinkIDs.caller,
        interlinkIDs.message,
        ...state.tasks
          .filter((task) => task.sender === root || task.holder === root)
          .flatMap((task) => [task.sender, task.holder])
          .filter((id) => id !== root),
      ])
      const members = on ? sessions.filter((item) => ids.has(item.id) && !item.parentID) : []
      if (contacts[2] === "contacts")
        return Response.json({
          root,
          contacts: members.map((item) => ({
            sessionID: item.id,
            projectID: item.projectID,
            updated: item.time.updated,
          })),
        })
      const wanted = new Set(url.searchParams.getAll("ids"))
      return Response.json({
        root,
        headers: members
          .filter((item) => wanted.has(item.id))
          .map((item) => ({
            sessionID: item.id,
            projectID: item.projectID,
            title: item.title,
            agent: item.agent,
            time: item.time,
          })),
      })
    }
    const match = /^\/api\/session\/([^/]+)(?:\/(message|inbox|permission|form|interrupt))?$/.exec(url.pathname)
    const session = sessions.find((item) => item.id === match?.[1])
    if (!match || !session) return undefined
    if (match[2] === "interrupt") {
      state.stopped.push(session.id)
      return new Response(null, { status: 204 })
    }
    if (match[2] === "message") return Response.json({ data: [], cursor: {} })
    if (match[2]) return Response.json({ data: [] })
    return Response.json({ data: session })
  }
  return { state, sessions, view, handler }
}
