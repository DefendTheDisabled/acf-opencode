import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { homeDraftKey, takeDraft } from "../src/component/prompt/draft-stash"
import { waitForHighlightedFrame } from "./fixture/frame"

const session = {
  id: "ses_interrupt_undo",
  title: "Interrupt undo",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const ask = { type: "user", id: "msg_ask", text: "Reword this prompt", time: { created: 1 } }
const peer = {
  ...ask,
  text: "Interlink: task\nPeer work that must remain in this transcript",
  metadata: {
    source: "interlink",
    acf: {
      origin: {
        kind: "agent",
        channel: "interlink",
        at: 1,
        sender: {
          sessionID: "ses_peer",
          identity: {
            sessionID: "ses_peer",
            projectID: "proj_test",
            scope: "attempt",
            agentID: "build",
            profile: { state: "none" },
            served: { state: "unknown" },
          },
        },
        relation: { kind: "task", task: "msg_ask" },
      },
    },
  },
}

const INTERRUPT = `POST /api/session/${session.id}/interrupt`
const WAIT = `POST /api/experimental/session/${session.id}/wait`
const REVERT = `POST /api/session/${session.id}/revert/stage`
const COMMIT = `POST /api/session/${session.id}/revert/commit`

/** Opens a running session whose last prompt got `content` back so far. `calls` records requests with side effects. */
async function open(input: { content: unknown[]; delivery?: typeof ask; newLook?: boolean }) {
  // Drafts are stashed per tab for the whole process, so an earlier test or test file would prefill the composer.
  for (const id of [homeDraftKey({ directory }), session.id]) takeDraft(id)
  const calls: string[] = []
  const respond: Partial<Record<string, () => Response>> = {
    [INTERRUPT]: () => json({ interrupted: true }),
    [WAIT]: () => new Response(null, { status: 204 }),
    [REVERT]: () => json({ data: session }),
    [COMMIT]: () => new Response(null, { status: 204 }),
  }
  const app = await createAppFixture({
    width: 100,
    height: 30,
    config: {
      animations: false,
      tabs: { enabled: false },
      ...(input.newLook ? { experimental: { "new-designs": true }, theme: { name: "opencode" } } : {}),
    },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              type: "assistant",
              id: "msg_reply",
              agent: "build",
              model: { providerID: "fixture", id: "fixture" },
              time: { created: 2 },
              content: input.content,
            },
            input.delivery ?? ask,
          ],
          cursor: {},
        })
      const key = `${request.method} ${url.pathname}`
      const response = respond[key]?.()
      if (response) calls.push(key)
      return response
    },
  })
  return Object.assign(app, { calls })
}

// ACF: Stop alone must not undo the prompt, even while the model is still reasoning. Explicit Undo remains separate.
const stopCases: [string, { content: unknown[]; draft?: string; delivery?: typeof ask }][] = [
  ["before the model answered", { content: [{ type: "reasoning", text: "Thinking it over" }] }],
  ["after the model answered", { content: [{ type: "text", text: "Here you go" }] }],
  ["with a draft in the composer", { content: [], draft: "something else" }],
  [
    "after a peer's delivered Interlink task",
    { content: [{ type: "reasoning", text: "Working on the peer task" }], delivery: peer },
  ],
]
test.each(stopCases)(
  "interrupting %s only interrupts",
  async (_name, input) => {
    await using app = await open(input)
    const transcript = input.delivery ? "Interlink: task" : ask.text
    await waitForHighlightedFrame(app, (frame) => frame.includes(transcript) && frame.includes("interrupt"))
    if (input.draft) await app.mockInput.typeText(input.draft)
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => frame.includes("again to interrupt"))
    app.mockInput.pressEscape()

    await app.waitForFrame(() => app.calls.includes(INTERRUPT))
    // Let the local reply and any follow-up (wait, stage, commit) reach the fixture before checking the receipt.
    await Bun.sleep(100)
    const frame = await app.waitForFrame(() => true)
    expect(frame.split(transcript).length - 1).toBe(1)
    if (input.delivery) expect(frame).not.toContain("Peer work that must remain in this transcript")
    expect(app.calls).toEqual([INTERRUPT])
  },
  20000,
)

// ACF V2-17: the shortcut is discoverable for an already-running blocking subagent in either look.
test.each([false, true])(
  "show the delayed blocking subagent hint (new look: %s)",
  async (newLook) => {
    const ran = Date.now() - 4_000 // Past the three-second delay without a wall-clock wait.
    await using app = await open({
      newLook,
      content: [
        {
          type: "tool",
          id: "call_blocking",
          name: "subagent",
          time: { created: ran, ran },
          state: {
            status: "running",
            input: { description: "Blocking check", subagent_type: "general", prompt: "Check this", async: false },
            metadata: {},
          },
        },
      ],
    })
    const frame = await app.waitForFrame((value) => value.includes("to let running work continue asynchronously"))
    expect(frame).toContain("Press ctrl+b to let running work continue asynchronously")
  },
  20000,
)
