import { describe, expect, test } from "bun:test"
import { AcfPermissionState } from "@opencode/core/acf/permission/state"
import { AcfPermissionText } from "@opencode/core/acf/permission/text"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"

const sessionID = Session.ID.make("ses_permission")
const other = Session.ID.make("ses_other")
const call: Permission.Source = {
  type: "tool",
  messageID: SessionMessage.ID.make("msg_petition"),
  id: Tool.CallID.make("call_petition"),
}

function request(input: Partial<Permission.Request> = {}): Permission.Request {
  return { id: Permission.ID.create(), sessionID, action: "read", resources: ["a"], ...input }
}

function petition(state: ReturnType<typeof AcfPermissionState.make>, original = request()) {
  state.remember(original)
  const result = state.claim(original.id, original.sessionID, call)
  if (result.type !== "ready") throw new Error(`Expected ready, got ${result.type}`)
  const event: Permission.Wait = {
    request: {
      ...original,
      id: Permission.ID.create(),
      source: call,
      metadata: { ...original.metadata, petition: { originalRequestID: original.id } },
    },
    rules: [],
    wait: Effect.never,
    interrupt: Effect.void,
    expire: () => Effect.succeed(false),
    withdraw: Effect.succeed(false),
    claimed: () => false,
    observe: () => undefined,
  }
  expect(state.bind(event)).toBe(result.entry)
  return { entry: result.entry, event }
}

function once(state: ReturnType<typeof AcfPermissionState.make>, original = request()) {
  const pending = petition(state, original)
  state.settle(pending.entry, pending.event, { type: "reply", reply: "once" })
  return pending
}

describe("ACF permission bounded state", () => {
  test("temporary petition approval never leaves a Once voucher after its grant is removed", () => {
    const state = AcfPermissionState.make()
    const original = request({ save: ["a"] })
    const pending = petition(state, original)
    state.settle(pending.entry, pending.event, { type: "reply", reply: "session" })
    expect(pending.entry.decision).toBe("session")
    expect(state.consume(original, [])).toBe(false)
    expect(AcfPermissionText.session).toContain("server restarts or this approval is removed.")
    expect(AcfPermissionText.session).not.toContain("reload")
    expect(AcfPermissionText.session).not.toContain("idle")
    const control = AcfPermissionState.make()
    once(control, original)
    expect(control.consume(original, [])).toBe(true)
    expect(control.consume(original, [])).toBe(false)
  })
  test("claims only same-session expired records and keeps rejection final", () => {
    const state = AcfPermissionState.make()
    const original = request()
    expect(state.claim(original.id, sessionID, call)).toEqual({ type: "missing" })
    const pending = petition(state, original)
    expect(state.claim(original.id, other, call)).toEqual({ type: "missing" })
    expect(state.claim(original.id, sessionID, call)).toEqual({ type: "pending" })
    state.settle(pending.entry, pending.event, { type: "reply", reply: "reject" })
    expect(state.claim(original.id, sessionID, call)).toEqual({ type: "rejected" })
  })

  test("metadata alone, a different call or a changed scope does not own a petition", () => {
    const state = AcfPermissionState.make()
    const original = request()
    const pending = petition(state, original)
    expect(state.bind({ ...pending.event })).toBeUndefined()
    expect(state.owned({ ...pending.event.request, source: undefined })).toBeUndefined()
    expect(state.owned({ ...pending.event.request, resources: ["b"] })).toBeUndefined()
    expect(
      state.owned({ ...pending.event.request, source: { ...call, id: Tool.CallID.make("call_other") } }),
    ).toBeUndefined()
    const unclaimed = AcfPermissionState.make()
    unclaimed.remember(original)
    expect(unclaimed.bind(pending.event)).toBeUndefined()
  })

  test("withdrawal and technical failure restore expiry without a grant", () => {
    for (const type of ["withdrawn", "failed", "closed"] as const) {
      const state = AcfPermissionState.make()
      const original = request()
      const pending = petition(state, original)
      state.settle(pending.entry, pending.event, { type })
      expect(state.consume(original, [])).toBe(false)
      expect(state.claim(original.id, sessionID, call).type).toBe("ready")
    }
  })

  test("Once is atomic, single-use, same action and exact string scope", () => {
    const state = AcfPermissionState.make()
    once(state, request({ resources: ["/root/*"] }))
    expect(state.consume(request({ action: "write", resources: ["/root/*"] }), [])).toBe(false)
    expect(state.consume(request({ sessionID: other, resources: ["/root/*"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["/root/a"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["/ROOT/*"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["/root/*"] }), [])).toBe(true)
    expect(state.consume(request({ resources: ["/root/*"] }), [])).toBe(false)
  })

  test("equal-looking pattern and literal scopes cannot alias a petition or Once grant", () => {
    const state = AcfPermissionState.make()
    const pattern = request({
      action: "external_directory",
      resources: ["/outside/a[12]/*"],
      metadata: { [Permission.PATTERNS]: ["/outside/a[12]/*"] },
    })
    const pending = petition(state, pattern)
    expect(
      state.owned({ ...pending.event.request, metadata: { petition: { originalRequestID: pattern.id } } }),
    ).toBeUndefined()
    state.settle(pending.entry, pending.event, { type: "reply", reply: "once" })
    expect(state.consume({ ...pattern, metadata: undefined }, [])).toBe(false)
    expect(state.consume(pattern, [])).toBe(true)
    expect(state.consume(pattern, [])).toBe(false)
    const literal = AcfPermissionState.make()
    once(literal, { ...pattern, metadata: undefined })
    expect(literal.consume(pattern, [])).toBe(false)
    expect(literal.consume({ ...pattern, metadata: undefined }, [])).toBe(true)
  })

  test("partial scope and combining grants are refused without spending them", () => {
    const state = AcfPermissionState.make()
    once(state, request({ resources: ["a"] }))
    once(state, request({ resources: ["b"] }))
    expect(state.consume(request({ resources: ["a", "b"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["a", "c"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["a"] }), [])).toBe(true)
    expect(state.consume(request({ resources: ["b"] }), [])).toBe(true)
  })

  test("a narrow saved question rule cannot hide a broader query behind an unrelated Once grant", () => {
    const state = AcfPermissionState.make()
    const data = request({ action: "external_directory", resources: ["C:/data/*"] })
    once(state, data)
    const mixed = request({
      action: "external_directory",
      resources: ["C:/data/*", "C:/out/log*"],
      metadata: { [Permission.PATTERNS]: ["C:/out/log*"] },
    })
    expect(state.consume(mixed, [{ action: "external_directory", resource: "C:/out/log?", effect: "allow" }])).toBe(
      false,
    )
    expect(state.consume(data, [])).toBe(true)
  })

  // ISC 5344: the ordinary folder request carries no hint; a narrow `?` rule must not drop it from the Ask remainder.
  test("a narrow question rule cannot hide an ordinary folder request behind an unrelated Once grant", () => {
    const state = AcfPermissionState.make()
    const log = request({
      action: "external_directory",
      resources: ["C:/out/log*"],
      metadata: { [Permission.PATTERNS]: ["C:/out/log*"] },
    })
    once(state, log)
    const mixed = request({
      action: "external_directory",
      resources: ["C:/data/*", "C:/out/log*"],
      metadata: { [Permission.PATTERNS]: ["C:/out/log*"] },
    })
    expect(state.consume(mixed, [{ action: "external_directory", resource: "C:/data/?", effect: "allow" }])).toBe(false)
    expect(state.consume(log, [])).toBe(true)
  })

  test("the same raw pattern with a different literal prefix cannot consume an earlier Once", () => {
    const state = AcfPermissionState.make()
    const resource = "C:/p[1]/a*"
    const original = request({
      action: "external_directory",
      resources: [resource],
      metadata: { [Permission.PATTERNS]: [resource], [Permission.PREFIXES]: { [resource]: 8 } },
    })
    once(state, original)
    expect(state.consume({ ...original, metadata: { [Permission.PATTERNS]: [resource] } }, [])).toBe(false)
    expect(state.consume(original, [])).toBe(true)
  })

  test("only the current native Ask remainder needs the one grant", () => {
    const state = AcfPermissionState.make()
    once(state, request({ resources: ["b"] }))
    expect(
      state.consume(request({ resources: ["a", "b"] }), [{ action: "read", resource: "a", effect: "allow" }]),
    ).toBe(true)
  })

  test("a public hook's forced Ask retains the full native-Allow scope", () => {
    const state = AcfPermissionState.make()
    once(state, request({ resources: ["a"] }))
    const rules: Permission.Ruleset = [{ action: "read", resource: "*", effect: "allow" }]
    expect(state.consume(request({ resources: ["a", "b"] }), rules)).toBe(false)
    expect(state.consume(request({ resources: ["a"] }), rules)).toBe(true)
  })

  test("petition admission does not spend an earlier one-shot grant", () => {
    const state = AcfPermissionState.make()
    once(state)
    const pending = petition(state)
    expect(state.consume(pending.event.request, [])).toBe(false)
    expect(state.consume(request(), [])).toBe(true)
  })

  test("Always without save is Once; an automatic native recheck is Already allowed", () => {
    const state = AcfPermissionState.make()
    const pending = petition(state)
    state.settle(pending.entry, pending.event, { type: "reply", reply: "always" })
    expect(pending.entry.decision).toBe("once")
    expect(state.consume(request(), [])).toBe(true)
    const saved = petition(state, request({ save: ["*"] }))
    state.settle(saved.entry, saved.event, { type: "reply", reply: "always" })
    expect(saved.entry.decision).toBe("always")
    expect(state.consume(request(), [])).toBe(false)
    const rechecked = petition(state)
    state.settle(rechecked.entry, rechecked.event, { type: "allowed" })
    expect(rechecked.entry.decision).toBe("allowed")
    expect(state.consume(request(), [])).toBe(false)
  })

  test("one grant cannot authorize two successive matching requests", () => {
    const state = AcfPermissionState.make()
    once(state)
    expect([state.consume(request(), []), state.consume(request(), [])]).toEqual([true, false])
  })

  test("keeps at most twenty grants per session, evicting the oldest", () => {
    const state = AcfPermissionState.make()
    for (let index = 0; index < 21; index++) once(state, request({ resources: [String(index)] }))
    expect(state.consume(request({ resources: ["0"] }), [])).toBe(false)
    expect(state.consume(request({ resources: ["1"] }), [])).toBe(true)
    expect(state.consume(request({ resources: ["20"] }), [])).toBe(true)
  })

  test("evicts oldest nonpending records but never a pending petition or its reused ID", () => {
    const state = AcfPermissionState.make()
    const held = petition(state)
    const oldest = request()
    state.remember(oldest)
    for (let index = 0; index < 200; index++) state.remember(request())
    expect(state.claim(oldest.id, sessionID, call)).toEqual({ type: "missing" })
    state.remember({ ...held.entry.request, sessionID: other })
    expect(state.claim(held.entry.request.id, sessionID, call)).toEqual({ type: "pending" })
    expect(state.claim(held.entry.request.id, other, call)).toEqual({ type: "missing" })
  })
})

describe("ACF permission model text", () => {
  test("the error's own message carries the full faithful text and deduplicated exact roots", () => {
    const original = request({ action: "external_directory", resources: ["/outside/*"] })
    const rules: Permission.Ruleset = [
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "/allowed/*", effect: "allow" },
      { action: "external_directory", resource: "/allowed/*", effect: "allow" },
      { action: "read", resource: "/not-a-folder-rule/*", effect: "allow" },
      { action: "external_directory", resource: "/denied/*", effect: "deny" },
    ]
    const message = AcfPermissionText.noReply(original, 10, rules)
    expect(new Permission.NoReplyError({ message }).message).toBe(
      `No reply: the user did not answer the permission request for external_directory (/outside/*) within 10 minutes, so it was declined.\n\nFolders this permission already allows: your project directory, /allowed/*. If the path was a mistake, correct it and retry.\n\nIf you need this exact access, call request_access with request_id "${original.id}" and your reason; the request then waits for the user's answer. Otherwise, continue with the rest of your work and report what you could not do.`,
    )
  })

  test("singular minutes, no empty-root comma, and no folder paragraph for other actions", () => {
    expect(AcfPermissionText.noReply(request({ action: "external_directory" }), 1, [])).toContain(
      "within 1 minute, so it was declined.\n\nFolders this permission already allows: your project directory.",
    )
    expect(AcfPermissionText.noReply(request(), 1, [])).not.toContain("Folders this permission")
    expect(AcfPermissionText.always).toBe("Allowed for this project until removed. Run the original operation again.")
    expect(new Permission.ResponseError().message).toBe(
      "The permission response could not be completed. Retry the original operation; permissions will be checked again.",
    )
  })
})
