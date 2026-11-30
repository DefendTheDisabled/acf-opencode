// ACF CP-ocp-104 2.4 (B4 audit B4-03): the session's own question selector. With auto-approve on, an ordinary
// question is hidden (the auto-approver answers it) but the Interlink exchange-limit question is still selected, from
// a child session too, and answered for the session that asked. With auto-approve off the native selection stands.
import { expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import type { PermissionRequest } from "@opencode/client/promise"
import { INITIAL_AUTO_APPROVE_STATE, type AutoApproveState } from "@/session/requests/auto-approve-machine"

type State = {
  auto: boolean
  permissions: Record<string, PermissionRequest[]>
  replies: { sessionID: string; requestID: string; decision: string }[]
  automatic: Record<string, AutoApproveState>
}

const state: State = { auto: true, permissions: {}, replies: [], automatic: {} }

const sessions = [
  { id: "ses_root", projectID: "prj", location: { directory: "/project" } },
  { id: "ses_child", parentID: "ses_root", projectID: "prj", location: { directory: "/project" } },
]

mock.module("@solidjs/router", () => ({ useParams: () => ({ id: "ses_root" }) }))

mock.module("@/shell/notifications/toast", () => ({ showToast: () => undefined }))

mock.module("@/runtime/i18n/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))

mock.module("@/workspaces/location", () => ({ useWorkspaceLocation: () => () => ({ directory: "/project" }) }))

mock.module("@/settings/model", () => ({
  projectSettingsKey: (scope: string, projectID?: string) => `${scope}:${projectID ?? ""}`,
  useSettings: () => ({ permissions: { autoApproves: () => state.auto, autoApprovesOnServer: () => state.auto } }),
}))

mock.module("@/runtime/server/client", () => ({
  useServerSDK: () => ({
    scope: "local",
    connection: { status: () => "disconnected" },
    event: { listen: () => () => undefined, on: () => () => undefined },
    api: {
      permission: {
        reply: async (input: { sessionID: string; requestID: string; decision: string }) => {
          state.replies.push(input)
        },
      },
      session: { background: async () => undefined },
    },
  }),
}))

mock.module("@/runtime/server/current", () => ({
  useServer: () => ({ ctx: { autoApprove: { state: (id: string) => state.automatic[id] ?? INITIAL_AUTO_APPROVE_STATE } } }),
  useData: () => ({
    shell: { sync: async () => undefined, list: () => [] },
    session: {
      list: () => sessions,
      get: (id: string) => sessions.find((item) => item.id === id),
      status: () => "idle",
      message: { list: () => [] },
      permission: { sync: async () => undefined, list: (id: string) => state.permissions[id] },
      form: { sync: async () => undefined, list: () => undefined, reply: async () => undefined },
    },
  }),
}))

const { createSessionRequestModel } = await import("@/session/requests/model")

// SAFETY: a partial request; the selector under test reads only id, sessionID and action.
const request = (id: string, sessionID: string, action: string): PermissionRequest =>
  ({ id, sessionID, action, resources: ["*"] }) as PermissionRequest

function model(auto: boolean, permissions: Record<string, PermissionRequest[]>, automatic: State["automatic"] = {}) {
  state.auto = auto
  state.permissions = permissions
  state.replies = []
  state.automatic = automatic

  return createRoot((dispose) => ({ value: createSessionRequestModel(), dispose }))
}

// The root's ordinary question comes first in the tree; the child holds an ordinary question and then a limit question.
const tree = {
  ses_root: [request("per_read", "ses_root", "read")],
  ses_child: [request("per_child", "ses_child", "edit"), request("per_reset", "ses_child", "interlink_reset")],
}

test("auto-approve on: ordinary questions are hidden and the child's limit question is selected", async () => {
  const current = model(true, tree)
  expect(current.value.permissionRequest()?.id).toBe("per_reset")
  expect(current.value.blocked()).toBe(true)
  current.value.decide("once")
  await Bun.sleep(0)
  expect(state.replies).toEqual([{ sessionID: "ses_child", requestID: "per_reset", decision: "once" }])
  current.dispose()

  const rejecting = model(true, tree)
  rejecting.value.decide("reject")
  await Bun.sleep(0)
  expect(state.replies).toEqual([{ sessionID: "ses_child", requestID: "per_reset", decision: "reject" }])
  rejecting.dispose()
})

test("auto-approve on: with only ordinary questions nothing is prompted", () => {
  const current = model(true, { ses_root: tree.ses_root, ses_child: [tree.ses_child[0]] })
  expect(current.value.permissionRequest()).toBeUndefined()
  expect(current.value.blocked()).toBe(false)
  current.dispose()
})

test("auto-approve on: an exhausted ordinary approval stays actionable", () => {
  const current = model(true, tree, { per_read: { status: "gave-up", projectID: "prj" } })
  expect(current.value.permissionRequest()?.id).toBe("per_read")
  expect(current.value.blocked()).toBe(true)
  current.dispose()
})

test("auto-approve off: the native selection stands, the root's first question", async () => {
  const current = model(false, tree)
  expect(current.value.permissionRequest()?.id).toBe("per_read")
  current.value.decide("once")
  await Bun.sleep(0)
  expect(state.replies).toEqual([{ sessionID: "ses_root", requestID: "per_read", decision: "once" }])
  current.dispose()
})
