// ACF CP-ocp-104 §2.4 (review B-05): the app's auto-approver answers every permission request on its three paths (the
// event, the connect sweep and the store sweep) except the native Interlink exchange-limit question, which stays
// pending for the user.
import { expect, mock, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { PermissionRequest } from "@opencode/client/promise"
import { INITIAL_AUTO_APPROVE_STATE, type AutoApproveState } from "@/session/requests/auto-approve-machine"

mock.module("@/settings/model", () => ({
  projectSettingsKey: (scope: string, projectID?: string) => `${scope}:${projectID ?? ""}`,
  useSettings: () => ({ permissions: { autoApprovesOnServer: () => true, autoApproves: () => true } }),
}))

const { createPermissionAutoApprover, permissionAutoAnswered } = await import("@/session/requests/auto-approve")

// SAFETY: a partial request; the approver and the attention state read only id, sessionID and action.
const request = (id: string, action: string, sessionID = "ses_a"): PermissionRequest =>
  ({ id, sessionID, action, resources: ["*"] }) as PermissionRequest

function fixture(input: { pending: PermissionRequest[]; stored: PermissionRequest[] }) {
  const replies: string[] = []
  const handlers = new Map<string, (event: { data: PermissionRequest }) => void>()
  const waiters = new Map<string, () => void>()
  const [status, setStatus] = createSignal("disconnected")
  const session = { id: "ses_a", projectID: "prj", location: { directory: "/project" } }

  const sdk = {
    scope: "local",
    connection: { status },
    event: {
      on: (name: string, handler: (event: { data: PermissionRequest }) => void) => {
        handlers.set(name, handler)

        return () => {
          handlers.delete(name)
        }
      },
    },
    api: {
      session: { active: async () => ({ ses_a: {} }), get: async () => session },
      permission: { request: { list: async () => ({ data: input.pending }) } },
    },
  }

  const data = {
    session: {
      list: () => [session],
      get: () => session,
      invalidate: () => undefined,
      sync: async () => undefined,
      permission: {
        list: () => input.stored,
        reply: async (value: { requestID: string }) => {
          replies.push(value.requestID)
          waiters.get(value.requestID)?.()
        },
      },
    },
  }

  const dispose = createRoot((dispose) => {
    // SAFETY: partial SDK and data fakes; a call to any member they lack throws and fails the test, so every member
    // these paths reach is implemented.
    createPermissionAutoApprover({ sdk, data } as never)

    return dispose
  })

  return {
    replies,
    connect: () => setStatus("connected"),
    emit: (value: PermissionRequest) => handlers.get("permission.asked")?.({ data: value }),
    replied: (id: string) => {
      if (replies.includes(id)) return Promise.resolve()

      const waiter = Promise.withResolvers<void>()
      waiters.set(id, waiter.resolve)

      return waiter.promise.finally(() => waiters.delete(id))
    },
    dispose,
  }
}

test("each path answers ordinary requests and leaves the exchange-limit question pending", async () => {
  const setup = fixture({
    stored: [request("per_store", "shell"), request("per_store_reset", "interlink_reset")],
    pending: [request("per_sweep", "edit"), request("per_sweep_reset", "interlink_reset")],
  })

  try {
    await setup.replied("per_store")
    // Store sweep (at creation).
    expect(setup.replies).toEqual(["per_store"])
    // Connect sweep.
    setup.connect()
    await setup.replied("per_sweep")
    expect(setup.replies).toContain("per_sweep")
    // Event.
    setup.emit(request("per_event", "interlink"))
    setup.emit(request("per_event_reset", "interlink_reset"))
    await setup.replied("per_event")
    expect(setup.replies).toContain("per_event")
    expect(setup.replies.filter((id) => id.endsWith("_reset"))).toEqual([])
  } finally {
    setup.dispose()
  }
})

test("only the exchange-limit question is withheld", () => {
  expect(permissionAutoAnswered("interlink_reset")).toBe(false)

  for (const action of ["interlink", "shell", "edit", "subagent", "external_directory", "mcp_query"])
    expect(permissionAutoAnswered(action)).toBe(true)
})

// The project avatar and the titlebar inbox share this attention state (shell/titlebar/inbox-model.ts uses it too).
test("auto-approve hides the requests it answers from the attention state, not the Interlink limit question", async () => {
  const { sessionRequests } = await import("@/shell/layout/project-avatar-state")
  const session = { id: "ses_a", projectID: "prj", location: { directory: "/project" } }

  // SAFETY: the request selection only reads the session catalogue, its forms/permissions, and auto-approval state.
  const ctx = (pending: PermissionRequest, state: AutoApproveState = INITIAL_AUTO_APPROVE_STATE) =>
    ({
      data: {
        session: {
          get: () => session,
          family: () => [],
          list: () => [session],
          permission: { list: () => [pending] },
          form: { list: () => [] },
        },
      },
      autoApprove: { state: () => state },
    }) as never

  const shell = request("per_1", "shell")
  const limit = request("per_2", "interlink_reset")
  expect(sessionRequests(ctx(shell), "ses_a", true, false).permission).toBe(shell)
  expect(sessionRequests(ctx(shell), "ses_a", true, true).permission).toBeUndefined()
  expect(sessionRequests(ctx(shell, { status: "gave-up", projectID: "prj" }), "ses_a", true, true).permission).toBe(shell)
  expect(sessionRequests(ctx(limit), "ses_a", true, true).permission).toBe(limit)
  expect(sessionRequests(ctx(limit), "ses_a", false, true).permission).toBe(limit)
})
