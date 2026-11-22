// ACF: session.children.sync reads a level of a family the way the Sessions window loads it: each session's child list,
// no session re-read. A family read of the same session shares the list read, whichever asks first and whether or not
// it has finished, so a list does not drop the context figure a child's own read brought. session.children.known says
// whether a child list is held.
import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent, type SessionInfo } from "../src/promise"

const info = (id: string, parentID?: string) =>
  ({
    id,
    parentID,
    title: id,
    projectID: "proj_test",
    location: { directory: "/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }) as unknown as SessionInfo

// hold gates a parent's list by its ID and a session read by get:<id>.
function fixture(sessions: SessionInfo[], hold?: (id: string) => Promise<void> | undefined) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const reads: string[] = []
  const failing = new Set<string>()
  const failingGet = new Set<string>()
  // Like the server, a session read carries a context figure and a list does not.
  const figures = new Map<string, SessionInfo["acfContextFigure"]>()
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const url = new URL(request.url)
      if (url.pathname === "/api/session") {
        const parentID = url.searchParams.get("parentID")!
        const limit = Number(url.searchParams.get("limit") ?? 50)
        reads.push(`list ${parentID} ${limit}`)
        await hold?.(parentID)
        if (failing.has(parentID)) return Response.json({ message: "unavailable" }, { status: 503 })
        return Response.json({
          data: sessions.filter((item) => item.parentID === parentID).slice(0, limit),
          cursor: {},
        })
      }
      const id = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
      reads.push(`get ${id}`)
      await hold?.(`get:${id}`)
      if (failingGet.has(id!)) return Response.json({ message: "unavailable" }, { status: 503 })
      const found = sessions.find((item) => item.id === id)
      return Response.json({
        data: found && figures.has(found.id) ? { ...found, acfContextFigure: figures.get(found.id) } : found,
      })
    },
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
    return {
      data,
      reads,
      failing,
      failingGet,
      figures,
      emit: (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event })),
      dispose,
    }
  })
}

const level = Array.from({ length: 20 }, (_, index) => `ses_parent${index}`)
const family = [
  info("ses_root"),
  ...level.map((id) => info(id, "ses_root")),
  ...level.flatMap((id) => [0, 1, 2].map((child) => info(`${id}_child${child}`, id))),
]

test("a level's child lists are read once, without session reads, and stored", async () => {
  const setup = fixture(family)
  try {
    expect(await setup.data.session.children.sync(["ses_root"])).toEqual([])
    expect(await setup.data.session.children.sync(level)).toEqual([])
    expect(family.every((item) => item.id === "ses_root" || setup.data.session.get(item.id))).toBe(true)
    expect(setup.data.session.family("ses_root")).toHaveLength(80)
    expect(setup.reads.filter((read) => read.startsWith("get "))).toEqual([])
    expect(setup.reads.filter((read) => read.startsWith("list "))).toHaveLength(21)
    // Read once: a second call for the same level reads nothing.
    expect(await setup.data.session.children.sync(level)).toEqual([])
    expect(setup.reads).toHaveLength(21)
  } finally {
    setup.dispose()
  }
})

test("controls: a family read covers its session, and a failed list is returned and its siblings still stored", async () => {
  const setup = fixture(family)
  try {
    await setup.data.session.sync("ses_parent0", { children: true })
    expect(setup.reads).toEqual(["get ses_parent0", "list ses_parent0 200"])
    setup.failing.add("ses_parent2")
    expect(await setup.data.session.children.sync(["ses_parent0", "ses_parent1", "ses_parent2"])).toEqual([
      "ses_parent2",
    ])
    expect(setup.reads.slice(2).toSorted()).toEqual(["list ses_parent1 200", "list ses_parent2 200"])
    expect(setup.data.session.get("ses_parent1_child0")).toBeDefined()
    expect(setup.data.session.get("ses_parent2_child0")).toBeUndefined()
    // The failed read is not marked loaded: asked again, it reads again.
    setup.failing.delete("ses_parent2")
    expect(await setup.data.session.children.sync(["ses_parent2"])).toEqual([])
    expect(setup.data.session.get("ses_parent2_child0")).toBeDefined()
  } finally {
    setup.dispose()
  }
})

test("a session deleted while its parent's list is read is not stored", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (parentID) => (parentID === "ses_parent0" ? gate.promise : undefined))
  try {
    const reading = setup.data.session.children.sync(["ses_parent0", "ses_parent1"])
    setup.emit({
      id: "evt_deleted",
      type: "session.deleted",
      created: 1,
      durable: { aggregateID: "ses_parent0_child1", seq: 1, version: 1 },
      data: { sessionID: "ses_parent0_child1" },
    } as OpenCodeEvent)
    gate.resolve()
    expect(await reading).toEqual([])
    expect(setup.data.session.get("ses_parent0_child0")).toBeDefined()
    expect(setup.data.session.get("ses_parent0_child1")).toBeUndefined()
    expect(setup.data.session.get("ses_parent1_child1")).toBeDefined()
  } finally {
    gate.resolve()
    setup.dispose()
  }
})

test("children.known: a child list is known once a family or child-list read of it has finished", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (parentID) => (parentID === "ses_parent1" ? gate.promise : undefined))
  try {
    expect(setup.data.session.children.known("ses_parent0")).toBe(false)
    await setup.data.session.sync("ses_parent0", { children: true })
    expect(setup.data.session.children.known("ses_parent0")).toBe(true)
    const reading = setup.data.session.children.sync(["ses_parent1"])
    // Running is not known: the window still waits for it.
    expect(setup.data.session.children.known("ses_parent1")).toBe(false)
    gate.resolve()
    await reading
    expect(setup.data.session.children.known("ses_parent1")).toBe(true)
    // A session read alone is not its child list.
    await setup.data.session.sync("ses_parent2")
    expect(setup.data.session.children.known("ses_parent2")).toBe(false)
  } finally {
    gate.resolve()
    setup.dispose()
  }
})

test.each(["window first", "family read first"])(
  "a family read and the window's child-list read of one session share one list read: %s",
  async (order) => {
    const gate = Promise.withResolvers<void>()
    const setup = fixture(family, (parentID) => (parentID === "ses_parent0" ? gate.promise : undefined))
    try {
      const reads =
        order === "window first"
          ? [
              setup.data.session.children.sync(["ses_parent0"]),
              setup.data.session.sync("ses_parent0", { children: true }),
            ]
          : [
              setup.data.session.sync("ses_parent0", { children: true }),
              setup.data.session.children.sync(["ses_parent0"]),
            ]
      await Bun.sleep(10)
      gate.resolve()
      await Promise.all(reads)
      expect(setup.reads.filter((read) => read.startsWith("list ")).length).toBe(1)
      expect(setup.reads.filter((read) => read.startsWith("get "))).toEqual(["get ses_parent0"])
      expect(setup.data.session.family("ses_root")).toEqual(
        expect.arrayContaining(["ses_parent0_child0", "ses_parent0_child1", "ses_parent0_child2"]),
      )
    } finally {
      gate.resolve()
      setup.dispose()
    }
  },
)

test("a child list keeps the context figure a child's own read brought; a child read without one has none", async () => {
  const setup = fixture(family)
  try {
    const figure = { figure: 42, limit: 100, status: "active" } as SessionInfo["acfContextFigure"]
    setup.figures.set("ses_parent0_child0", figure)
    await setup.data.session.sync("ses_parent0_child0")
    await setup.data.session.sync("ses_parent0_child1")
    expect(setup.data.session.get("ses_parent0_child0")?.acfContextFigure).toEqual(figure)
    await setup.data.session.children.sync(["ses_parent0"])
    expect(setup.data.session.get("ses_parent0_child0")?.acfContextFigure).toEqual(figure)
    expect(setup.data.session.get("ses_parent0_child1")?.acfContextFigure).toBeUndefined()
  } finally {
    setup.dispose()
  }
})

// Review round 2: the window lists P and C; a visit to C reads its figure; the view's header then reads P's family.
test.each([
  { figure: { figure: 42, limit: 100, status: "active" } as SessionInfo["acfContextFigure"] },
  { figure: undefined },
])(
  "a family read after the window read the list reads no list again and keeps the figure C's read brought: %o",
  async (scenario) => {
    const chain = [info("ses_root"), info("ses_p", "ses_root"), info("ses_c", "ses_p"), info("ses_c_child", "ses_c")]
    const setup = fixture(chain)
    try {
      expect(await setup.data.session.children.sync(["ses_root"])).toEqual([])
      expect(await setup.data.session.children.sync(["ses_p"])).toEqual([])
      expect(await setup.data.session.children.sync(["ses_c"])).toEqual([])
      if (scenario.figure) setup.figures.set("ses_c", scenario.figure)
      await setup.data.session.sync("ses_c", { children: true })
      const before = setup.reads.length
      await setup.data.session.sync("ses_p", { children: true })
      await setup.data.session.sync("ses_c", { children: true })
      // P's family read reads P itself; its list, and C's, are the ones the window read.
      expect(setup.reads.slice(before)).toEqual(["get ses_p"])
      expect(setup.data.session.get("ses_c")?.acfContextFigure).toEqual(scenario.figure)
      expect(setup.data.session.family("ses_root")).toEqual(expect.arrayContaining(["ses_p", "ses_c", "ses_c_child"]))
    } finally {
      setup.dispose()
    }
  },
)

test("a held child list counts as read though a family read's session read fails", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (id) => (id === "get:ses_parent0" ? gate.promise : undefined))
  try {
    expect(await setup.data.session.children.sync(["ses_parent0"])).toEqual([])
    setup.failingGet.add("ses_parent0")
    const view = setup.data.session.sync("ses_parent0", { children: true })
    expect(setup.data.session.children.known("ses_parent0")).toBe(true)
    const window = setup.data.session.children.sync(["ses_parent0"])
    gate.resolve()
    expect(await window).toEqual([])
    expect(
      await view.then(
        () => "read",
        () => "failed",
      ),
    ).toBe("failed")
    expect(setup.data.session.get("ses_parent0_child0")).toBeDefined()
  } finally {
    gate.resolve()
    setup.dispose()
  }
})

test("a child list is stored when it arrives, while a slower sibling's is still being read", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (id) => (id === "ses_parent1" ? gate.promise : undefined))
  try {
    const reading = setup.data.session.children.sync(["ses_parent0", "ses_parent1"])
    await Bun.sleep(20)
    expect(setup.data.session.get("ses_parent0_child0")).toBeDefined()
    expect(setup.data.session.get("ses_parent1_child0")).toBeUndefined()
    gate.resolve()
    expect(await reading).toEqual([])
    expect(setup.data.session.get("ses_parent1_child0")).toBeDefined()
  } finally {
    gate.resolve()
    setup.dispose()
  }
})

test("the child list of a session deleted while it is read is not stored", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (id) => (id === "ses_parent0" ? gate.promise : undefined))
  try {
    const reading = setup.data.session.children.sync(["ses_parent0", "ses_parent1"])
    setup.emit({
      id: "evt_parent_deleted",
      type: "session.deleted",
      created: 1,
      durable: { aggregateID: "ses_parent0", seq: 1, version: 1 },
      data: { sessionID: "ses_parent0" },
    } as OpenCodeEvent)
    gate.resolve()
    await reading
    expect(setup.data.session.get("ses_parent0_child0")).toBeUndefined()
    expect(setup.data.session.get("ses_parent1_child0")).toBeDefined()
  } finally {
    gate.resolve()
    setup.dispose()
  }
})

test("a family read whose session read fails stores nothing, as before, and lists again when it is read again", async () => {
  const setup = fixture(family)
  try {
    setup.failingGet.add("ses_parent0")
    expect(
      await setup.data.session.sync("ses_parent0", { children: true }).then(
        () => "read",
        () => "failed",
      ),
    ).toBe("failed")
    expect(setup.data.session.get("ses_parent0_child0")).toBeUndefined()
    expect(setup.data.session.children.known("ses_parent0")).toBe(false)
    setup.failingGet.delete("ses_parent0")
    await setup.data.session.sync("ses_parent0", { children: true })
    expect(setup.reads.filter((read) => read === "list ses_parent0 200")).toHaveLength(2)
    // The session is stored with its children, first, in one update.
    expect(setup.data.session.family("ses_parent0")[0]).toBe("ses_parent0")
    expect(setup.data.session.get("ses_parent0_child0")).toBeDefined()
  } finally {
    setup.dispose()
  }
})

test("a session deleted after its child list arrived but before the list is stored has none stored", async () => {
  const gate = Promise.withResolvers<void>()
  const setup = fixture(family, (id) => (id === "ses_parent0" ? gate.promise : undefined))
  try {
    const reading = setup.data.session.children.sync(["ses_parent0"])
    await Bun.sleep(10)
    gate.resolve()
    // Let the reply be decoded, without letting a timer run: the list now waits for its store update.
    for (let index = 0; index < 200; index++) await null
    expect(setup.data.session.get("ses_parent0_child0")).toBeUndefined()
    setup.emit({
      id: "evt_parent_deleted_late",
      type: "session.deleted",
      created: 1,
      durable: { aggregateID: "ses_parent0", seq: 1, version: 2 },
      data: { sessionID: "ses_parent0" },
    } as OpenCodeEvent)
    await reading
    expect(setup.data.session.get("ses_parent0_child0")).toBeUndefined()
  } finally {
    gate.resolve()
    setup.dispose()
  }
})
