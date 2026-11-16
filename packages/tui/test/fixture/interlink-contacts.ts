import type { SessionInfo } from "@opencode/client"
import { interlinkIDs, interlinkWindowFixture } from "./interlink-window"

/** Sparse history in a cold project. Native session listing intentionally does not prefill its display headers. */
export function contactMapFixture(
  options: {
    on?: boolean
    inactive?: number
    contacts?: () => Promise<void>
    failContacts?: () => boolean
    failHeaders?: () => boolean
  } = {},
) {
  const base = interlinkWindowFixture(options.on ?? true)
  base.state.active.delete(interlinkIDs.message)
  const template = base.sessions[0]!
  const history = Array.from(
    { length: options.inactive ?? 120 },
    (_, index) =>
      ({
        ...template,
        id: `ses_contact${String(index).padStart(6, "0")}HHHHHHHH`,
        title: `History ${String(index).padStart(3, "0")}`,
        agent: "principal-gpt",
        projectID: "proj_history",
        location: { directory: "/cold/history" },
        time: { created: index + 1, updated: index + 1 },
      }) as SessionInfo,
  )
  const records = [...base.sessions, ...history]
  const members = new Set([
    interlinkIDs.running,
    interlinkIDs.idle,
    interlinkIDs.caller,
    interlinkIDs.message,
    ...history.map((item) => item.id),
  ])
  const removed = new Set<string>()
  const calls = { contacts: 0, headers: [] as string[][], metadata: [] as string[], requests: [] as URL[] }
  const handler = async (url: URL, request: Request): Promise<Response | undefined> => {
    calls.requests.push(url)
    const map = /^\/api\/experimental\/interlink\/session\/([^/]+)\/(contacts|contact-headers)$/.exec(url.pathname)
    if (map) {
      const root = map[1]!
      if (map[2] === "contacts") {
        calls.contacts++
        await options.contacts?.()
        if (options.failContacts?.()) return Response.json({ message: "fixture read failure" }, { status: 500 })
        return Response.json({
          root,
          contacts:
            options.on === false
              ? []
              : records
                  .filter((item) => members.has(item.id) && !removed.has(item.id) && !item.parentID)
                  .map((item) => ({ sessionID: item.id, projectID: item.projectID, updated: item.time.updated })),
        })
      }
      const ids = url.searchParams.getAll("ids")
      calls.headers.push(ids)
      if (options.failHeaders?.()) return Response.json({ message: "fixture header failure" }, { status: 500 })
      return Response.json({
        root,
        headers:
          options.on === false
            ? []
            : records
                .filter((item) => ids.includes(item.id) && !removed.has(item.id) && !item.parentID)
                .map((item) => ({
                  sessionID: item.id,
                  projectID: item.projectID,
                  title: item.title,
                  agent: item.agent,
                  time: item.time,
                })),
      })
    }
    if (url.pathname === "/api/project") {
      const response = await base.handler(url, request)
      const existing = (await response!.json()) as { id: string }[]
      return Response.json([
        ...existing,
        {
          id: "proj_history",
          canonical: "/cold/history",
          name: "Z history",
          sandboxes: [],
          time: { created: 1, updated: 1, active: 1 },
        },
      ])
    }
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return Response.json({
        data: base.sessions.filter((item) =>
          parent === "null" ? item.id === interlinkIDs.root : item.parentID === parent,
        ),
        cursor: {},
      })
    }
    const id = /^\/api\/session\/([^/]+)$/.exec(url.pathname)?.[1]
    if (id && id !== "active") {
      calls.metadata.push(id)
      const session = records.find((item) => item.id === id && !removed.has(id))
      return session ? Response.json({ data: session }) : Response.json({ message: "missing" }, { status: 404 })
    }
    return base.handler(url, request)
  }
  return { ...base, records, history, members, removed, calls, handler }
}
