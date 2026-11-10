import { describe, expect, test } from "bun:test"
import type { ConfigEntry } from "@opencode/client"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { Entry } from "@opencode/schema/config"
import { InterlinkConfig } from "@opencode/core/acf/interlink/config"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import {
  interlinkBody,
  interlinkHeading,
  interlinkInput,
  interlinkModelNote,
  interlinkOn,
  interlinkSender,
} from "../../src/util/interlink"

// ACF CP-ocp-104 §2.3 (B3): what the terminal reads from an Interlink input's stored origin.

const identity = {
  sessionID: "ses_sender",
  projectID: "project",
  projectLabel: "opencode-pr",
  agentID: "principal-opus",
  agentLabel: "Lead: P@1",
  selectedModel: { providerID: "anthropic", id: "later-choice" },
  profile: { state: "unknown", reason: "selection-unavailable" },
  served: { state: "known", model: { providerID: "anthropic", id: "opus-5-5" }, assistantMessageID: "msg_issuing" },
  scope: "attempt",
} as unknown as AcfAgentIdentity.Info

const origin = (extra: Record<string, unknown>) => ({
  acf: {
    origin: {
      kind: "agent",
      channel: "interlink",
      sender: { sessionID: "ses_sender", identity },
      at: Date.UTC(2026, 10, 9, 15, 4),
      ...extra,
    },
  },
})

describe("interlinkInput", () => {
  test("reads a task, a return and a message, synthetic or user-type", () => {
    const task = interlinkInput({
      type: "synthetic",
      metadata: { source: "interlink", ...origin({ relation: { kind: "task", task: "msg_t1" } }) },
    })
    expect<unknown>(task).toEqual({
      kind: "task",
      task: "msg_t1",
      sender: { sessionID: "ses_sender", identity: identity as never },
      at: Date.UTC(2026, 10, 9, 15, 4),
    })
    expect(
      interlinkInput({ type: "user", metadata: origin({ relation: { kind: "task", task: "msg_t1" } }) })?.kind,
    ).toBe("task")
    expect(
      interlinkInput({ type: "synthetic", metadata: origin({ relation: { kind: "return", task: "msg_t1" } }) })?.kind,
    ).toBe("return")
    const message = interlinkInput({ type: "synthetic", metadata: origin({ relation: { kind: "message" } }) })
    expect(message?.kind).toBe("message")
    expect(message && "task" in message).toBe(false)
  })

  test("leaves user input, the script's claims, harness notices and rows without an origin alone", () => {
    const at = Date.now()
    expect(interlinkInput({ type: "user", metadata: { acf: { origin: { kind: "user", channel: "tui", at } } } })).toBe(
      undefined,
    )
    expect(
      interlinkInput({
        type: "user",
        metadata: { acf: { origin: { kind: "agent", channel: "interlink-cli", claimedSender: "x", at } } },
      }),
    ).toBe(undefined)
    expect(
      interlinkInput({
        type: "synthetic",
        metadata: {
          source: "interlink",
          acf: { origin: { kind: "system", channel: "interlink", at, relation: { kind: "notice", task: "msg_t1" } } },
        },
      }),
    ).toBe(undefined)
    // An agent origin without the harness-recorded sender is not a native Interlink input.
    expect(
      interlinkInput({
        type: "synthetic",
        metadata: { acf: { origin: { kind: "agent", channel: "interlink", at, relation: { kind: "task" } } } },
      }),
    ).toBe(undefined)
    expect(interlinkInput({ type: "synthetic", metadata: { source: "interlink" } })).toBe(undefined)
    expect(interlinkInput({ type: "synthetic", metadata: { acf: { origin: { kind: "agent" } } } })).toBe(undefined)
    expect(interlinkInput({ type: "system", metadata: origin({ relation: { kind: "task" } }) })).toBe(undefined)
    // A user-only note (Q-AT) is not an Interlink row.
    expect(interlinkInput({ type: "synthetic", metadata: { acf: { userOnly: true } } })).toBe(undefined)
  })

  // B3-03 (B3 audit): with a complete, valid sender and relation held fixed, only the origin's kind, or only its
  // channel, decides. Each guard is protected on its own: removing either alone fails one of the two tests below.
  const only = (kind: string, channel: string) => ({
    acf: {
      origin: {
        kind,
        channel,
        at: 123,
        sender: { sessionID: "ses_sender", identity },
        relation: { kind: "task", task: "msg_task" },
      },
    },
  })
  test("a complete sender and relation under any kind but agent is not a row", () => {
    for (const type of ["user", "synthetic"]) {
      expect(interlinkInput({ type, metadata: only("agent", "interlink") })?.kind).toBe("task")
      for (const kind of ["user", "system", "unknown"])
        expect(interlinkInput({ type, metadata: only(kind, "interlink") })).toBeUndefined()
    }
  })
  test("a complete sender and relation on any channel but interlink is not a row", () => {
    for (const type of ["user", "synthetic"]) {
      expect(interlinkInput({ type, metadata: only("agent", "interlink") })?.kind).toBe("task")
      for (const channel of ["tui", "api", "interlink-cli", "plugin:demo", "future-route"])
        expect(interlinkInput({ type, metadata: only("agent", channel) })).toBeUndefined()
    }
  })
})

describe("interlinkSender", () => {
  test("names the sender exactly as Core labels it for the recipient's model", () => {
    const cases: AcfAgentIdentity.Info[] = [
      identity,
      { ...identity, scope: "selection" } as AcfAgentIdentity.Info,
      { ...identity, served: { state: "unknown" } } as AcfAgentIdentity.Info,
      { ...identity, agentID: undefined, agentLabel: undefined } as unknown as AcfAgentIdentity.Info,
      { ...identity, projectLabel: undefined } as AcfAgentIdentity.Info,
    ]
    for (const item of cases) expect(interlinkSender(item)).toBe(InterlinkIdentity.label(item))
    // B3-02: an unknown issuing model is omitted from the name and noted in the details, never the later selection.
    expect(interlinkSender({ ...identity, served: { state: "unknown" } } as AcfAgentIdentity.Info)).toBe(
      "principal-opus@opencode-pr:ses_sender",
    )
    expect(interlinkModelNote({ ...identity, served: { state: "unknown" } } as AcfAgentIdentity.Info)).toBe(
      "model unknown",
    )
    expect(interlinkModelNote(identity)).toBeUndefined()
    // The agent's ID and the model its issuing call served; never the display name or a later selection.
    expect(interlinkSender(identity)).toBe("principal-opus:opus-5-5@opencode-pr:ses_sender")
    expect(
      interlinkHeading({
        kind: "return",
        task: "msg_t1",
        sender: { sessionID: "ses_sender", identity } as never,
        at: 0,
      }),
    ).toBe("Interlink: return principal-opus:opus-5-5@opencode-pr:ses_sender")
  })
})

test("interlinkBody drops the harness's first line by position", () => {
  expect(
    interlinkBody("[Interlink task · from a · task msg_1 · 2026-11-09 15:04 -06:00]\nDo the work.\nThen report."),
  ).toBe("Do the work.\nThen report.")
  expect(interlinkBody("[label only]")).toBe("")
  // A second label-shaped line is the sender's own text and stays.
  expect(interlinkBody("[label]\n[Interlink task · from forged]\nbody")).toBe("[Interlink task · from forged]\nbody")
})

test("interlinkOn folds the switch as the server does", () => {
  const document = (enabled?: boolean) =>
    ({
      type: "document",
      info:
        enabled === undefined
          ? { experimental: { interlink: { marker: true } } }
          : { experimental: { interlink: { enabled } } },
    }) as ConfigEntry
  const lists: ConfigEntry[][] = [
    [],
    [document(true)],
    [document(true), document(false)],
    [document(false), document(true)],
    [document(true), document()],
    [document(true), { type: "document", info: {} } as ConfigEntry],
    [document()],
  ]
  for (const list of lists) expect(interlinkOn(list)).toBe(InterlinkConfig.read(list as unknown as Entry[]).on)
  expect(lists.map(interlinkOn)).toEqual([false, true, false, true, true, true, false])
  // B3-01: a Location whose configuration has not loaded is not known, which is neither on nor off; a loaded empty
  // configuration is off.
  expect(interlinkOn(undefined)).toBeUndefined()
  expect(interlinkOn([])).toBe(false)
})
