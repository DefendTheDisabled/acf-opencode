import { describe, expect, test } from "bun:test"
import type { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { interlinkInput, peerHeading, peerInput } from "../../src/util/interlink"
import { openTaskLine, peerTaskLine } from "../../src/util/interlink-view"

// ACF: CP-ocp-113 slice 7 (c) (CP 2.16; K 6). K-T-ORIGIN's transcript half: a peer input reaches its own attested
// branch, never native's first-hand one; and K-T-VIEWS' terminal half: a task with another service is named by its
// service as reported, never linked, and sent ones are counted apart. Synthetic IDs only.

const at = Date.UTC(2026, 10, 9, 15, 4)
const attested = {
  service: `srv_${"a".repeat(52)}`,
  host: "host-fixture",
  context: "host:host-fixture",
  sessionID: "ses_0123456789abFixture0000000",
  label: "workstation:daily",
  identity: { projectID: "project-fixture", agentID: "principal", scope: "authorship" },
  sentAt: new Date(at).toISOString(),
}
const peer = (kind: string, task?: string) => ({
  acf: {
    origin: {
      kind: "agent",
      channel: "interlink-peer",
      at,
      relation: { kind, ...(task === undefined ? {} : { task }) },
      attested,
    },
  },
})
const identity = {
  sessionID: "ses_sender",
  projectID: "project",
  agentID: "principal",
  profile: { state: "unknown", reason: "selection-unavailable" },
  served: { state: "unknown" },
  scope: "attempt",
} as unknown as AcfAgentIdentity.Info
const native = {
  acf: {
    origin: {
      kind: "agent",
      channel: "interlink",
      sender: { sessionID: "ses_sender", identity },
      at,
      relation: { kind: "task", task: "msg_native" },
    },
  },
}

describe("K-T-ORIGIN (transcript): a peer input has its own branch", () => {
  test("a peer task (synthetic) and a peer start's first prompt (user) read as peer inputs, named as reported", () => {
    const task = peerInput({ type: "synthetic", metadata: peer("task", "msg_peer") })
    expect(task).toEqual({ kind: "task", task: "msg_peer", label: "workstation:daily", at })
    expect(peerHeading(task!)).toBe("Interlink: task from workstation:daily, as reported by it")
    expect(peerInput({ type: "user", metadata: peer("task", "msg_start") })?.kind).toBe("task")
    expect(peerInput({ type: "synthetic", metadata: peer("return", "msg_peer") })?.kind).toBe("return")
    // Native's first-hand branch never takes it: no sender, another channel.
    expect(interlinkInput({ type: "synthetic", metadata: peer("task", "msg_peer") })).toBeUndefined()
  })

  test("controls: a native input, a notice, and a peer origin without its attested account are not peer inputs", () => {
    expect(peerInput({ type: "synthetic", metadata: native })).toBeUndefined()
    expect(interlinkInput({ type: "synthetic", metadata: native })?.kind).toBe("task")
    expect(peerInput({ type: "synthetic", metadata: peer("notice", "msg_peer") })).toBeUndefined()
    const bare = peer("task", "msg_peer")
    delete (bare.acf.origin as { attested?: unknown }).attested
    expect(peerInput({ type: "synthetic", metadata: bare })).toBeUndefined()
    expect(peerInput({ type: "system", metadata: peer("task") })).toBeUndefined()
  })
})

const root = "ses_root"
const task = (id: string, extra: Partial<AcfInterlinkView.Task> = {}): AcfInterlinkView.Task => ({
  id: id as never,
  state: "open",
  admitted: "admitted",
  holder: root as never,
  created: 1,
  age: 120_000,
  ...extra,
})
const peerTask = (
  id: string,
  direction: "held" | "sent",
  extra: Partial<AcfInterlinkView.PeerTask> = {},
): AcfInterlinkView.PeerTask => ({
  id: id as never,
  direction,
  kind: "task",
  sessionID: root as never,
  service: attested.service,
  label: "workstation:daily",
  created: 1,
  age: 120_000,
  ...extra,
})

describe("K-T-VIEWS (terminal): tasks with other services", () => {
  test("pair: a held peer task is named by its service as reported, with no ID to title; without its peer entry it stays unknown", () => {
    const titles: string[] = []
    const view: AcfInterlinkView.Info = {
      root: root as never,
      counts: { [root]: { open: 1 } },
      tasks: [task("msg_held")],
      peerTasks: [peerTask("msg_held", "held")],
    }
    const line = openTaskLine(view, undefined, { title: (id) => (titles.push(id), undefined) })
    expect(line).toContain("from workstation:daily (as reported)")
    expect(titles).toEqual([])
    // The confusable side: the same native entry without its peer entry keeps native's own wording.
    expect(openTaskLine({ ...view, peerTasks: undefined })).toContain("unknown caller")
  })

  test("pair: sent tasks are counted by service with their delivery; another session's are not, and none means no line", () => {
    const view: AcfInterlinkView.Info = {
      root: root as never,
      counts: { [root]: { open: 0 } },
      tasks: [],
      peerTasks: [
        peerTask("msg_a", "sent", { delivery: "owed" }),
        peerTask("msg_b", "sent", { delivery: "accepted", holder: attested.sessionID }),
        peerTask("msg_c", "sent", { label: "laptop:daily", delivery: "uncertain" }),
        peerTask("msg_d", "sent", { sessionID: "ses_other" as never }),
        peerTask("msg_e", "held"),
      ],
    }
    expect(peerTaskLine(view)).toBe(
      "Sent to other services: 3 · 2 to workstation:daily (1 not delivered yet); 1 to laptop:daily (1 delivery unknown)",
    )
    expect(peerTaskLine({ ...view, peerTasks: [peerTask("msg_e", "held")] })).toBeUndefined()
    expect(peerTaskLine({ ...view, peerTasks: undefined })).toBeUndefined()
  })
})
