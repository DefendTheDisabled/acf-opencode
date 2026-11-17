import { expect, test } from "bun:test"
import { batch, createComputed, createRoot } from "solid-js"
import { createData, type CreateDataInput } from "@opencode/client/solid"
import { OpenCode, type OpenCodeEvent } from "@opencode/client"
import { pendingAttention } from "../../src/routes/session/dialog-session-tree"

// The real native client still fetches every reply and applies its event/race rules. Only membership propagation is held.
function fixture() {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const reads: string[] = []
  const replies = new Map<string, unknown[]>()
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init)
        const path = new URL(request.url).pathname
        reads.push(path)
        if (path === "/api/session/active") return Response.json({ data: {} })
        if (path === "/api/location") return Response.json({ directory: "/project" })
        if (path === "/api/project") return Response.json([])
        return Response.json({ location: { directory: "/project" }, data: replies.get(path) ?? [] })
      },
      { preconnect: () => {} },
    ),
  })
  return createRoot((dispose) => {
    const data = createData({
      api: () => api,
      directory: "/project",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
    })
    const pending = pendingAttention(data.session)
    const seen: string[][] = []
    createComputed(() => seen.push([...pending()].toSorted()))
    return {
      dispose,
      data,
      pending,
      seen,
      reads,
      replies,
      emit: (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event })),
    }
  })
}

const permission = (id: string, sessionID: string) => ({
  id,
  sessionID,
  action: "shell",
  resources: ["*"],
})
const form = (id: string, sessionID: string) => ({
  id,
  sessionID,
  title: "Question",
  fields: [{ key: "answer", type: "string", title: "Answer", custom: true }],
})

test("empty permission/form replies keep one membership value while every native read still happens", async () => {
  const setup = fixture()
  try {
    const first = setup.pending()
    const ids = Array.from({ length: 40 }, (_, index) => `ses_attention_${index}`)
    for (const id of ids) {
      await setup.data.session.permission.sync(id)
      await setup.data.session.form.sync(id)
    }
    expect(setup.reads.filter((path) => /\/permission$/.test(path))).toHaveLength(40)
    expect(setup.reads.filter((path) => /\/form$/.test(path))).toHaveLength(40)
    expect(setup.pending()).toBe(first)
    expect(setup.seen).toEqual([[]])
    for (const id of ids) {
      setup.data.session.permission.invalidate(id)
      setup.data.session.form.invalidate(id)
      await setup.data.session.permission.sync(id)
      await setup.data.session.form.sync(id)
    }
    expect(setup.reads.filter((path) => /\/permission$/.test(path))).toHaveLength(80)
    expect(setup.reads.filter((path) => /\/form$/.test(path))).toHaveLength(80)
    expect(setup.pending()).toBe(first)
    expect(setup.seen).toEqual([[]])
  } finally {
    setup.dispose()
  }
})

test("real attention changes membership, not request identity or order; removing the last request removes the ID", async () => {
  const setup = fixture()
  const a = "ses_attention_a"
  const b = "ses_attention_b"
  try {
    setup.replies.set(`/api/session/${a}/permission`, [permission("per_a", a)])
    await setup.data.session.permission.sync(a)
    expect(setup.seen).toEqual([[], [a]])
    const one = setup.pending()
    setup.replies.set(`/api/session/${a}/form`, [form("frm_a", a)])
    await setup.data.session.form.sync(a)
    expect(setup.pending()).toBe(one)
    setup.replies.set(`/api/session/${a}/permission`, [permission("per_replaced", a)])
    setup.data.session.permission.invalidate(a)
    await setup.data.session.permission.sync(a)
    expect(setup.pending()).toBe(one)
    setup.replies.set(`/api/session/${b}/form`, [form("frm_b", b)])
    await setup.data.session.form.sync(b)
    expect(setup.seen).toEqual([[], [a], [a, b]])
    setup.replies.set(`/api/session/${a}/permission`, [])
    setup.data.session.permission.invalidate(a)
    await setup.data.session.permission.sync(a)
    expect(setup.seen).toEqual([[], [a], [a, b]])
    setup.replies.set(`/api/session/${a}/form`, [])
    setup.data.session.form.invalidate(a)
    await setup.data.session.form.sync(a)
    expect(setup.seen).toEqual([[], [a], [a, b], [b]])
    setup.replies.set(`/api/session/${b}/form`, [])
    setup.data.session.form.invalidate(b)
    await setup.data.session.form.sync(b)
    expect(setup.seen.at(-1)).toEqual([])
  } finally {
    setup.dispose()
  }
})

test("native events update the set; an equal-size change is not equality and global questions are excluded", () => {
  const setup = fixture()
  const a = "ses_attention_a"
  const b = "ses_attention_b"
  const asked = (id: string, sessionID: string) =>
    setup.emit({ id: `evt_${id}`, type: "permission.asked", data: permission(id, sessionID) } as OpenCodeEvent)
  const replied = (id: string, sessionID: string) =>
    setup.emit({
      id: `evt_reply_${id}`,
      type: "permission.replied",
      data: { sessionID, requestID: id, reply: "once" },
    } as OpenCodeEvent)
  try {
    asked("per_a", a)
    expect(setup.seen).toEqual([[], [a]])
    const first = setup.pending()
    batch(() => {
      replied("per_a", a)
      asked("per_b", b)
    })
    expect(setup.pending()).not.toBe(first)
    expect([...setup.pending()]).toEqual([b])
    expect(setup.seen).toEqual([[], [a], [b]])
    const emit = (type: "form.created" | "form.cancelled", id: string, sessionID: string) =>
      setup.emit({
        id: `evt_${type}_${id}`,
        type,
        location: { directory: "/project" },
        data: type === "form.created" ? { form: form(id, sessionID) } : { id, sessionID },
      } as OpenCodeEvent)
    emit("form.created", "frm_global", "global")
    expect(setup.seen).toEqual([[], [a], [b]])
    emit("form.created", "frm_a", a)
    expect([...setup.pending()].toSorted()).toEqual([a, b])
    emit("form.cancelled", "frm_a", a)
    expect([...setup.pending()]).toEqual([b])
    setup.emit({ id: "evt_deleted_b", type: "session.deleted", data: { sessionID: b } } as OpenCodeEvent)
    expect(setup.seen.at(-1)).toEqual([])
  } finally {
    setup.dispose()
  }
})
