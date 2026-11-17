import type { SessionInfo } from "@opencode/client"
import { interlinkIDs, interlinkWindowFixture } from "./interlink-window"

/** A model selection as Core's contact rows and the agent catalog publish it. */
export type ContactModel = { providerID: string; id: string; variant?: string }

/** Native contact history in a cold project; its display projection never fills the full Session.Info cache. */
export function contactMapFixture(
  options: {
    on?: boolean
    inactive?: number
    contacts?: () => Promise<void>
    failContacts?: () => boolean
    gated?: () => boolean
    /** The stored model Core publishes for a role-profile root's contact, asked per read; none publishes no key. */
    models?: (id: string) => ContactModel | undefined
    /** The root Location's agent catalog carries Core's role-profile signal, which is all the display gate reads. */
    profiles?: boolean
    /** A declared default model on every catalog agent: only the native family rows may fall back to it. */
    catalogModel?: ContactModel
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
  const calls = { contacts: 0, metadata: [] as string[], requests: [] as URL[] }
  const handler = async (url: URL, request: Request): Promise<Response | undefined> => {
    calls.requests.push(url)
    const map = /^\/api\/experimental\/interlink\/session\/([^/]+)\/contacts$/.exec(url.pathname)
    if (map) {
      const root = map[1]!
      calls.contacts++
      await options.contacts?.()
      if (options.failContacts?.()) return Response.json({ message: "fixture read failure" }, { status: 500 })
      return Response.json({
        root,
        contacts:
          options.on === false || options.gated?.()
            ? []
            : records
                .filter((item) => members.has(item.id) && !removed.has(item.id) && !item.parentID)
                .map((item) => {
                  const model = options.models?.(item.id)
                  return {
                    sessionID: item.id,
                    projectID: item.projectID,
                    title: item.title,
                    agent: item.agent,
                    ...(model === undefined ? {} : { model }),
                    created: item.time.created,
                    updated: item.time.updated,
                  }
                }),
      })
    }
    if (url.pathname === "/api/agent" && options.profiles) {
      const response = await base.handler(url, request)
      const body = (await response!.json()) as { data: Record<string, unknown>[] }
      return Response.json({
        ...body,
        data: body.data.map((entry) => ({
          ...entry,
          roleProfiles: true,
          ...(options.catalogModel === undefined ? {} : { model: options.catalogModel }),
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
