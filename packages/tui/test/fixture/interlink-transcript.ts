import { interlinkIDs, interlinkWindowFixture } from "./interlink-window"
export { interlinkIDs } from "./interlink-window"

export const recipientLabel = `principal-gpt:model@Reviews:${interlinkIDs.running}`
const at = Date.parse("2026-11-15T12:00:00-06:00")

/** Pure transcript INPUT for the same native PNG walk and the production-app tests. No live sessions or Core. */
function transcript(
  on = true,
  options: {
    status?: "completed" | "running" | "error"
    error?: string
    recipient?: string
    title?: string
    tool?: string
    kind?: string
    metadata?: Record<string, unknown>
  } = {},
) {
  const base = interlinkWindowFixture(on)
  const recipient = options.recipient ?? interlinkIDs.running
  const status = options.status ?? "completed"
  const send = {
    type: "tool",
    id: "call_b5send",
    name: options.tool ?? "interlink",
    time: { created: at, completed: at + 1 },
    state: {
      status,
      input: {
        kind: options.kind ?? "message",
        sessionID: interlinkIDs.running,
        description: "MODEL-WRITTEN-DO-NOT-USE",
        prompt: "Diagnostic message",
      },
      content: [{ type: "text", text: "Native receipt output" }],
      metadata:
        options.metadata ??
        (status === "completed"
          ? {
              id: "msg_b5sent",
              kind: options.kind ?? "message",
              recipient,
              recipientLabel,
              acf_interlink: { sessions: [interlinkIDs.root, recipient] },
            }
          : {}),
      ...(status === "error" ? { error: { message: options.error ?? "Fixture provider failure" } } : {}),
    },
  }
  const received = {
    type: "synthetic",
    id: "msg_b5received",
    description: "Model-written description is not the sender",
    text: "[native header]\nDiagnostic reply body",
    time: { created: at + 2 },
    metadata: {
      acf: {
        origin: {
          kind: "agent",
          channel: "interlink",
          at,
          relation: { kind: "message" },
          sender: {
            sessionID: interlinkIDs.running,
            identity: {
              sessionID: interlinkIDs.running,
              projectID: "proj_review",
              projectLabel: "Reviews",
              agentID: "principal-gpt",
              profile: { state: "none" },
              served: { state: "known", model: { providerID: "fixture", id: "model" } },
              scope: "attempt",
            },
          },
        },
      },
    },
  }
  const messages = [
    { type: "user", id: "msg_b5before", text: "Before Interlink", time: { created: at - 1 } },
    {
      type: "assistant",
      id: "msg_b5assistant",
      agent: "principal-opus",
      model: { providerID: "fixture", id: "model" },
      finish: "stop",
      time: { created: at, completed: at + 1 },
      content: [send],
    },
    received,
    { type: "user", id: "msg_b5after", text: "After Interlink", time: { created: at + 3 } },
  ]
  const titles: Record<string, string> = { [interlinkIDs.running]: options.title ?? "Running review" }
  const handler = async (url: URL, request: Request) => {
    if (url.pathname === `/api/session/${interlinkIDs.root}/message`) {
      base.state.requests.push(url.pathname)
      return Response.json({ data: messages.toReversed(), cursor: {} })
    }
    if (url.pathname === `/api/session/${interlinkIDs.running}/message`) {
      base.state.requests.push(url.pathname)
      return Response.json({
        data: [{ type: "user", id: "msg_b5peer", text: "Recipient's own transcript", time: { created: at } }],
        cursor: {},
      })
    }
    const response = await base.handler(url, request)
    const id = /^\/api\/session\/([^/]+)$/.exec(url.pathname)?.[1]
    if (response && id && id in titles) {
      const value = (await response.json()) as { data: Record<string, unknown> }
      return Response.json({ ...value, data: { ...value.data, title: titles[id] } })
    }
    return response
  }
  return { ...base, handler, send, received, titles }
}

export { transcript as interlinkWindowFixture }
