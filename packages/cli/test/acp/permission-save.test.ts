import { describe, expect, test } from "bun:test"
import type { RequestPermissionResponse } from "@agentclientprotocol/sdk"
import { permissionAsked, startSession, turn } from "./wire-fixture"

const select = (optionId: string): RequestPermissionResponse => ({ outcome: { outcome: "selected", optionId } })

// An Always reply saves the request's `save` patterns, so Always is offered, and honored, only when it lists some.
describe("acp permission options follow the request's save list", () => {
  const asks = (sessionID: string) => [
    permissionAsked(sessionID, "perm_omitted"),
    permissionAsked(sessionID, "perm_empty", { save: [] }),
    permissionAsked(sessionID, "perm_listed", { save: ["git status *"] }),
  ]

  test("offers Always only to a request that lists what it would save", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => turn(sessionID, id, ...asks(sessionID)),
      permission: () => select("once"),
    })

    expect(await acp.prompt(acp.sessionId, "hello")).toMatchObject({ stopReason: "end_turn" })

    expect(
      acp.permissions.map((request) => [request.toolCall.toolCallId, request.options.map((option) => option.optionId)]),
    ).toEqual([
      ["perm_omitted", ["once", "reject"]],
      ["perm_empty", ["once", "reject"]],
      ["perm_listed", ["once", "always", "reject"]],
    ])
    expect(acp.permissions[2]?.options).toMatchObject([
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "reject", kind: "reject_once", name: "Reject" },
    ])
  })

  test("honors an Always selection only for a request that offered it", async () => {
    await using acp = await startSession({
      onPrompt: ({ sessionID, id }) => turn(sessionID, id, ...asks(sessionID)),
      // A client that picks Always whether or not the request offered it.
      permission: () => select("always"),
    })

    expect(await acp.prompt(acp.sessionId, "hello")).toMatchObject({ stopReason: "end_turn" })

    // An unoffered Always rejects instead of reaching Core as an Always reply that saves nothing.
    expect(acp.server.replies.map((reply) => [reply.requestID, reply.decision])).toEqual([
      ["perm_omitted", "reject"],
      ["perm_empty", "reject"],
      ["perm_listed", "always"],
    ])
  })
})
