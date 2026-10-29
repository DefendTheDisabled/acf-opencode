import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { Identifier } from "@opencode/schema/identifier"
import { MessageOrder } from "../src/message-order"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent, type SessionInboxInfo, type SessionInfo } from "../src/promise"

const sessionID = "ses_revert"
const base = `/api/session/${sessionID}`

const info: SessionInfo = {
  id: sessionID,
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  outcome: "succeeded",
  time: { created: 0, updated: 0, idle: 2, viewed: 0 },
  location: { directory: "/project" },
}

// Current-form message IDs, one per millisecond offset, so ID order is creation order unless a test exchanges two.
const mint = (offset: number) => "msg_" + Identifier.create(false, 1_800_000_000_000 + offset)
const row = (id: string, created: number) => ({ id, type: "user" as const, text: id, time: { created } })
type Row = ReturnType<typeof row>

// A stored history whose IDs ascend with position.
const stored = (count: number) => Array.from({ length: count }, (_, index) => row(mint(index * 1000), index))
// The same history with the IDs of two adjacent rows exchanged: stored order and ID order disagree at that pair.
const inverted = (history: Row[], at: number) =>
  history.map((item, index) =>
    index === at ? { ...item, id: history[at + 1].id } : index === at + 1 ? { ...item, id: history[at].id } : item,
  )
const ids = (messages: { id: string }[]) => messages.map((message) => message.id)
const inboxItem = (id: string, text: string): SessionInboxInfo => ({
  id,
  sessionID,
  type: "user",
  delivery: "steer",
  time: { created: 1 },
  payload: { text },
})

let seq = 0
const durable = () => ({ aggregateID: sessionID, seq: ++seq, version: 1 as const })
const staged = (messageID: string): OpenCodeEvent => ({
  id: "evt_staged",
  created: 1,
  type: "session.revert.staged",
  durable: durable(),
  data: { sessionID, revert: { messageID } },
})
const cleared = (): OpenCodeEvent => ({
  id: "evt_cleared",
  created: 2,
  type: "session.revert.cleared",
  durable: durable(),
  data: { sessionID },
})
const committed = (to: string): OpenCodeEvent => ({
  id: "evt_committed",
  created: 2,
  type: "session.revert.committed",
  durable: durable(),
  data: { sessionID, to },
})
const enqueued = (id: string, text: string): OpenCodeEvent => ({
  id: "evt_enqueued",
  created: 3,
  type: "session.inbox.enqueued",
  durable: durable(),
  data: { sessionID, inboxID: id, item: { type: "user", delivery: "steer", payload: { text } } },
})

// Pages by position: the cursor is an index into the history as it is now.
function indexedPage(history: Row[], cursor: string | null, limit: number) {
  const end = cursor ? Number(cursor.slice("before:".length)) : history.length
  const start = Math.max(0, end - limit)
  return { data: history.slice(start, end).toReversed(), cursor: start > 0 ? { next: `before:${start}` } : {} }
}

// Pages as the server does (server/handlers/message.ts): a cursor names the oldest row of the page before it, `next`
// follows any non-empty page, and a cursor whose row has since been deleted anchors nothing.
function anchoredPage(history: Row[], cursor: string | null, limit: number) {
  const end = cursor ? history.findIndex((item) => item.id === cursor.slice("before:".length)) : history.length
  const data = end < 0 ? [] : history.slice(Math.max(0, end - limit), end).toReversed()
  const oldest = data.at(-1)
  return { data, cursor: oldest ? { next: `before:${oldest.id}` } : {} }
}

// The server's side of one session: rows in stored order, paged newest first, with the revert and inbox it holds.
function server(input: { history: Row[]; revert?: string; inbox?: SessionInboxInfo[]; anchored?: boolean }) {
  const state = { history: input.history, revert: input.revert, inbox: input.inbox ?? [] }
  const pages: URL[] = []
  const log: string[] = []
  const release = Promise.withResolvers<void>()
  const holds: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }[] = []
  const pageHolds: typeof holds = []
  const fetch = async (request: RequestInfo | URL, init?: RequestInit) => {
    const asked = request instanceof Request ? request : new Request(request, init)
    const url = new URL(asked.url)
    log.push(`${asked.method} ${url.pathname.slice(base.length) || "/"}`)
    if (url.pathname === base) {
      // The snapshot is taken as the request arrives, so a held response goes out as the server then was.
      const snapshot = { ...info, revert: state.revert ? { messageID: state.revert } : undefined }
      const held = holds.shift()
      if (held) {
        held.arrived.resolve()
        await held.release.promise
      }
      return Response.json({ data: snapshot })
    }
    if (url.pathname === `${base}/inbox`) return Response.json({ data: state.inbox })
    if (url.pathname === `${base}/prompt`) {
      await release.promise
      return Response.json({ data: { id: "msg_admitted" } })
    }
    if (url.pathname !== `${base}/message`) throw new Error(`Unexpected request: ${asked.method} ${url.pathname}`)
    pages.push(url)
    const cursor = url.searchParams.get("cursor")
    const limit = Number(url.searchParams.get("limit"))
    // The page is read as the request arrives, so a held response goes out as the history then was.
    const page = input.anchored ? anchoredPage(state.history, cursor, limit) : indexedPage(state.history, cursor, limit)
    const held = pageHolds.shift()
    if (held) {
      held.arrived.resolve()
      await held.release.promise
    }
    return Response.json(page)
  }
  fetch.preconnect = () => {}
  return {
    state,
    pages,
    log,
    release: release.resolve,
    // Holds the next Session read: `arrived` settles once it reaches the server, `release` lets its response go.
    hold() {
      const held = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
      holds.push(held)
      return { arrived: held.arrived.promise, release: held.release.resolve }
    },
    // Holds the next message page the same way; releasing it leaves a marker in the log, so a test can order later
    // requests against it.
    holdPage() {
      const held = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
      pageHolds.push(held)
      return {
        arrived: held.arrived.promise,
        release() {
          log.push("-- released")
          held.release.resolve()
        },
      }
    },
    api: OpenCode.make({ baseUrl: "http://opencode.local", fetch }),
  }
}

function start(fake: ReturnType<typeof server>, options?: { limit?: number }) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const limit = options?.limit
  return createRoot((dispose) => {
    const data = createData({
      api: () => fake.api,
      directory: "/project",
      ...(limit === undefined ? {} : { initialMessageLimit: () => limit }),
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
      dispose,
      emit: (event: OpenCodeEvent) => listeners.forEach((listener) => listener({ name: event.type, details: event })),
    }
  })
}

async function wait(check: () => boolean) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > 2_000) throw new Error("Timed out waiting for condition")
    await Bun.sleep(10)
  }
}

test("a saved revert's message beyond the first page is read back to", async () => {
  const history = stored(12)
  const fake = server({ history, revert: history[2].id })
  const setup = start(fake, { limit: 4 })
  try {
    await setup.data.session.message.sync(sessionID)

    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(history))
    expect(setup.data.session.message.more(sessionID)).toBe(false)
    expect(fake.pages.map((page) => [page.searchParams.get("limit"), page.searchParams.get("cursor")])).toEqual([
      ["4", null],
      ["200", "before:8"],
    ])
  } finally {
    setup.dispose()
  }
})

test("reading back stops at the page holding the message and leaves the cursor where it stopped", async () => {
  const history = stored(450)
  const fake = server({ history, revert: history[300].id })
  const setup = start(fake, { limit: 5 })
  try {
    await setup.data.session.message.sync(sessionID)
    expect(setup.data.session.message.list(sessionID)).toHaveLength(205)
    expect(setup.data.session.message.list(sessionID)[0].id).toBe(history[245].id)
    expect(setup.data.session.message.more(sessionID)).toBe(true)

    await setup.data.session.message.loadMore(sessionID)
    expect(setup.data.session.message.list(sessionID)[0].id).toBe(history[225].id)
    expect(fake.pages.map((page) => [page.searchParams.get("limit"), page.searchParams.get("cursor")])).toEqual([
      ["5", null],
      ["200", "before:445"],
      ["20", "before:245"],
    ])
  } finally {
    setup.dispose()
  }
})

test.each([
  { name: "the first page holds the message", revert: 10 },
  { name: "no revert is saved", revert: undefined },
])("reads no older page when $name", async (saved) => {
  const history = stored(12)
  const fake = server({ history, revert: saved.revert === undefined ? undefined : history[saved.revert].id })
  const setup = start(fake, { limit: 4 })
  try {
    await setup.data.session.message.sync(sessionID)

    expect(fake.pages).toHaveLength(1)
    expect(setup.data.session.message.list(sessionID)).toHaveLength(4)
    expect(setup.data.session.message.more(sessionID)).toBe(true)
  } finally {
    setup.dispose()
  }
})

test("a commit cuts at the boundary's stored place even where IDs disagree with it", async () => {
  // Rows 3 and 4 trade IDs: row 4 now sorts before row 3, as in an imported history created within a few milliseconds.
  const history = inverted(stored(8), 3)
  const fake = server({ history })
  const setup = start(fake)
  try {
    await setup.data.session.message.sync(sessionID)
    fake.state.history = history.slice(0, 4)
    setup.emit(committed(history[4].id))

    // An ID comparison would also cut row 3, which precedes the boundary and survives.
    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(history.slice(0, 4)))
    expect(setup.data.session.message.get(sessionID, history[3].id)).toBeDefined()
    expect(setup.data.session.message.get(sessionID, history[4].id)).toBeUndefined()

    // The rows after the cut still resolve by ID and later arrivals append in order.
    const next = mint(50_000)
    setup.emit(enqueued(next, "after the commit"))
    expect(ids(setup.data.session.message.list(sessionID))).toEqual([...ids(history.slice(0, 4)), next])
    expect(setup.data.session.message.get(sessionID, next)).toBeDefined()

    // This client never read the session's inbox, so a commit has none to correct and asks the server for none.
    setup.data.session.message.invalidate(sessionID)
    await setup.data.session.message.sync(sessionID)
    expect(fake.log).not.toContain("GET /inbox")
  } finally {
    setup.dispose()
  }
})

test("a commit keeps prompts the server has not echoed and takes the inbox from the server", async () => {
  const history = stored(5)
  // Enqueued positions disagree with the IDs: `kept` has a larger ID than the boundary yet survives the commit, and
  // `dropped` has a smaller one yet goes with it.
  const kept = inboxItem(mint(90_000), "kept")
  const dropped = inboxItem(mint(500), "dropped")
  const fake = server({ history, inbox: [kept, dropped] })
  const setup = start(fake)
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.pending.sync(sessionID)
    const sending = setup.data.session.prompt({ sessionID, text: "again" })
    const optimistic = setup.data.session.input.list(sessionID).find((id) => id !== kept.id && id !== dropped.id)
    if (!optimistic) throw new Error("The optimistic prompt was not admitted")

    fake.state.history = history.slice(0, 2)
    fake.state.inbox = [kept]
    setup.emit(committed(history[2].id))
    await wait(() => !setup.data.session.input.has(sessionID, dropped.id))

    expect(ids(setup.data.session.message.list(sessionID).slice(0, 2))).toEqual(ids(history.slice(0, 2)))
    expect(ids(setup.data.session.message.list(sessionID).slice(2)).toSorted()).toEqual(
      [kept.id, optimistic].toSorted(),
    )
    expect(setup.data.session.input.list(sessionID).toSorted()).toEqual([kept.id, optimistic].toSorted())

    // The prompt's own echo settles that row rather than adding a second one.
    fake.release()
    await sending
    setup.emit(enqueued(optimistic, "again"))
    expect(ids(setup.data.session.message.list(sessionID)).filter((id) => id === optimistic)).toHaveLength(1)
  } finally {
    fake.release()
    setup.dispose()
  }
})

test("a commit at a message the transcript never loaded reads the transcript again, after the inbox", async () => {
  const history = stored(30)
  const fake = server({ history })
  const setup = start(fake, { limit: 5 })
  try {
    await setup.data.session.message.sync(sessionID)
    await setup.data.session.pending.sync(sessionID)
    fake.state.history = history.slice(0, 10)
    fake.log.length = 0
    fake.pages.length = 0
    setup.emit(committed(history[10].id))
    await wait(() => setup.data.session.message.list(sessionID).at(-1)?.id === history[9].id)

    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(history.slice(5, 10)))
    expect(fake.log).toEqual(["GET /inbox", "GET /message"])
    expect(setup.data.session.message.more(sessionID)).toBe(true)
  } finally {
    setup.dispose()
  }
})

test("a commit at the oldest loaded row reads the history that remains, which then pages back as before", async () => {
  const base = await loaded()
  try {
    // The oldest loaded row, history[7], is staged and then committed, with history[0] to history[6] older than it.
    base.fake.state.revert = base.history[7].id
    base.setup.emit(staged(base.history[7].id))
    expect(base.fake.pages).toHaveLength(1)
    base.fake.state.history = base.history.slice(0, 7)
    base.fake.state.revert = undefined
    base.setup.emit(committed(base.history[7].id))
    // Every loaded row is gone, and the cursor names the first of them, which the server no longer has.
    await base.setup.data.session.message.sync(sessionID)

    expect(ids(base.setup.data.session.message.list(sessionID))).toEqual(ids(base.history.slice(4, 7)))
    await base.setup.data.session.message.loadMore(sessionID)
    expect(base.fake.pages.at(-1)?.searchParams.get("cursor")).toBe(`before:${base.history[4].id}`)
    expect(ids(base.setup.data.session.message.list(sessionID))).toEqual(ids(base.history.slice(0, 7)))
  } finally {
    base.setup.dispose()
  }
})

test("a commit at the oldest loaded row asks for no read once paging has reached the start of the history", async () => {
  const base = await loaded()
  try {
    await base.setup.data.session.message.loadMore(sessionID)
    // A second load-more finds nothing older, which ends paging.
    await base.setup.data.session.message.loadMore(sessionID)
    expect(base.setup.data.session.message.more(sessionID)).toBe(false)
    const reads = base.fake.pages.length

    base.fake.state.history = []
    base.setup.emit(committed(base.history[0].id))
    await base.setup.data.session.message.sync(sessionID)

    expect(base.setup.data.session.message.list(sessionID)).toEqual([])
    expect(base.fake.pages).toHaveLength(reads)
  } finally {
    base.setup.dispose()
  }
})

test("a commit inside the loaded rows asks for no read and leaves the cursor valid", async () => {
  const base = await loaded()
  try {
    base.fake.state.history = base.history.slice(0, 8)
    base.setup.emit(committed(base.history[8].id))
    await base.setup.data.session.message.sync(sessionID)

    expect(ids(base.setup.data.session.message.list(sessionID))).toEqual(ids(base.history.slice(7, 8)))
    expect(base.fake.pages).toHaveLength(1)
    // The cursor names history[7], which survives, so paging back continues from it.
    await base.setup.data.session.message.loadMore(sessionID)
    expect(base.fake.pages.at(-1)?.searchParams.get("cursor")).toBe(`before:${base.history[7].id}`)
    expect(ids(base.setup.data.session.message.list(sessionID))).toEqual(ids(base.history.slice(0, 8)))
  } finally {
    base.setup.dispose()
  }
})

test("a staged revert reads the transcript again only when a page boundary hides its message", async () => {
  const history = stored(30)
  const fake = server({ history })
  const setup = start(fake, { limit: 5 })
  try {
    await setup.data.session.message.sync(sessionID)
    fake.pages.length = 0

    // Row 27 is on the loaded page and row 3 is not. A re-read for the first would add pages of its own.
    setup.emit(staged(history[27].id))
    setup.emit(staged(history[3].id))
    await wait(() => setup.data.session.message.get(sessionID, history[3].id) !== undefined)

    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(history))
    expect(setup.data.session.message.more(sessionID)).toBe(false)
    expect(fake.pages.map((page) => [page.searchParams.get("limit"), page.searchParams.get("cursor")])).toEqual([
      ["5", null],
      ["200", "before:25"],
    ])
  } finally {
    setup.dispose()
  }
})

// A client whose Session is cached and whose plain Session read is invalidated, as after a reconnect.
async function known(setup: ReturnType<typeof start>) {
  await setup.data.session.message.sync(sessionID)
  setup.data.session.invalidate(sessionID)
}

// Reads the transcript with its Session read held. `during` runs once that read has reached the server, so the
// response it returns predates whatever `during` does, as a response overtaken by events does.
async function heldRead(fake: ReturnType<typeof server>, setup: ReturnType<typeof start>, during: () => void) {
  const read = fake.hold()
  setup.data.session.message.invalidate(sessionID)
  const reading = setup.data.session.message.sync(sessionID)
  await read.arrived
  during()
  read.release()
  await reading
  // A re-read the events asked for joins here.
  await setup.data.session.message.sync(sessionID)
}

const sessions = [
  { name: "cached", cached: true },
  { name: "absent", cached: false },
]

test.each(sessions)(
  "a staged revert that arrives during a Session read outlives the older snapshot ($name)",
  async (row) => {
    const history = stored(30)
    const fake = server({ history })
    const setup = start(fake, { limit: 5 })
    try {
      if (row.cached) await known(setup)
      await heldRead(fake, setup, () => {
        fake.state.revert = history[3].id
        setup.emit(staged(history[3].id))
      })

      const revert = setup.data.session.get(sessionID)?.revert
      expect(revert?.messageID).toBe(history[3].id)
      expect(ids(MessageOrder.before(setup.data.session.message.list(sessionID), revert?.messageID))).toEqual(
        ids(history.slice(0, 3)),
      )
      // The event is kept; the Session is not read again to recover it.
      expect(fake.log.filter((entry) => entry === "GET /")).toHaveLength(row.cached ? 2 : 1)
    } finally {
      setup.dispose()
    }
  },
)

test.each(sessions)("a cleared revert is not brought back by an older snapshot ($name)", async (row) => {
  const history = stored(30)
  const fake = server({ history })
  const setup = start(fake, { limit: 5 })
  try {
    if (row.cached) await known(setup)
    fake.state.revert = history[3].id
    await heldRead(fake, setup, () => {
      fake.state.revert = undefined
      setup.emit(cleared())
    })

    expect(setup.data.session.get(sessionID)?.revert).toBeUndefined()
    // Nothing is read back toward a revert that is gone.
    expect(setup.data.session.message.list(sessionID)).toHaveLength(5)
  } finally {
    setup.dispose()
  }
})

test.each(sessions)("a committed revert is not brought back by an older snapshot ($name)", async (row) => {
  const history = stored(30)
  const fake = server({ history })
  const setup = start(fake, { limit: 5 })
  try {
    if (row.cached) await known(setup)
    fake.state.revert = history[3].id
    await heldRead(fake, setup, () => {
      fake.state.history = history.slice(0, 3)
      fake.state.revert = undefined
      setup.emit(committed(history[3].id))
    })

    // A marker for deleted history would blank the transcript and send every read looking for that message.
    expect(setup.data.session.get(sessionID)?.revert).toBeUndefined()
    expect(fake.pages.some((page) => page.searchParams.get("limit") === "200")).toBe(false)
  } finally {
    setup.dispose()
  }
})

test("a revert event with no Session read outstanding does not mask the next snapshot", async () => {
  const history = stored(12)
  const fake = server({ history })
  const setup = start(fake, { limit: 4 })
  try {
    await setup.data.session.message.sync(sessionID)
    setup.emit(staged(history[9].id))
    // The server moved the revert on; this client has not seen that event.
    fake.state.revert = history[10].id
    setup.data.session.invalidate(sessionID)
    setup.data.session.message.invalidate(sessionID)
    await setup.data.session.message.sync(sessionID)

    expect(setup.data.session.get(sessionID)?.revert?.messageID).toBe(history[10].id)
  } finally {
    setup.dispose()
  }
})

test("a revert event applied during one Session read does not outlive it", async () => {
  const history = stored(30)
  const fake = server({ history })
  const setup = start(fake, { limit: 5 })
  try {
    await known(setup)
    await heldRead(fake, setup, () => {
      fake.state.revert = history[3].id
      setup.emit(staged(history[3].id))
    })
    // The revert is cleared without this client seeing the event, so the next snapshot has to say so.
    fake.state.revert = undefined
    setup.data.session.invalidate(sessionID)
    setup.data.session.message.invalidate(sessionID)
    await setup.data.session.message.sync(sessionID)

    expect(setup.data.session.get(sessionID)?.revert).toBeUndefined()
  } finally {
    setup.dispose()
  }
})

// The projector deletes rows from the boundary on. A transcript read that began before the commit returns them.
const cut = (history: Row[]) => history.slice(0, 4)

test.each([
  { name: "first", cached: false },
  { name: "repeat", cached: true },
])("a commit that overtakes the $name transcript read leaves none of the deleted rows published", async (row) => {
  const history = stored(10)
  const fake = server({ history })
  const setup = start(fake)
  try {
    if (row.cached) await setup.data.session.message.sync(sessionID)
    const page = fake.holdPage()
    setup.data.session.message.invalidate(sessionID)
    const reading = setup.data.session.message.sync(sessionID)
    await page.arrived
    fake.state.history = cut(history)
    setup.emit(committed(history[4].id))
    // The boundary row is cut at once when it is loaded.
    if (row.cached) expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(cut(history)))
    page.release()
    await reading
    // The re-read the commit asked for joins here.
    await setup.data.session.message.sync(sessionID)

    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(cut(history)))
    // One re-read, and it went out after the old response was released rather than beside it.
    expect(fake.log.slice(fake.log.indexOf("-- released") + 1)).toEqual(["GET /message"])
    expect(fake.pages).toHaveLength(row.cached ? 3 : 2)
  } finally {
    setup.dispose()
  }
})

test("a commit with no transcript read outstanding asks for none", async () => {
  const history = stored(10)
  const fake = server({ history })
  const setup = start(fake)
  try {
    await setup.data.session.message.sync(sessionID)
    fake.state.history = cut(history)
    setup.emit(committed(history[4].id))
    // The one read below is the only one: a read the commit itself started would make two.
    setup.data.session.message.invalidate(sessionID)
    await setup.data.session.message.sync(sessionID)

    expect(fake.pages).toHaveLength(2)
    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(cut(history)))
  } finally {
    setup.dispose()
  }
})

test("a commit while the next transcript read is still queued joins it", async () => {
  const history = stored(10)
  const fake = server({ history })
  const setup = start(fake)
  try {
    await setup.data.session.message.sync(sessionID)
    const page = fake.holdPage()
    setup.data.session.message.invalidate(sessionID)
    const first = setup.data.session.message.sync(sessionID)
    await page.arrived
    // This read waits behind the first and has asked for nothing yet.
    setup.data.session.message.invalidate(sessionID)
    const queued = setup.data.session.message.sync(sessionID)
    fake.state.history = cut(history)
    setup.emit(committed(history[4].id))
    page.release()
    await first
    await queued

    expect(ids(setup.data.session.message.list(sessionID))).toEqual(ids(cut(history)))
    // The initial read, the held one and the queued one: the commit added none.
    expect(fake.pages).toHaveLength(3)
  } finally {
    setup.dispose()
  }
})

// Ten rows are stored and the newest three, history[7] to history[9], are loaded.
async function loaded() {
  const history = stored(10)
  const fake = server({ history, anchored: true })
  const setup = start(fake, { limit: 3 })
  await setup.data.session.message.sync(sessionID)
  return { history, fake, setup }
}

// The same, with a load-more for the rest out. Its page, history[0] to history[6], is read from the history as it is
// now, and `publications` records the rows loaded each time it publishes.
async function loadingMore() {
  const base = await loaded()
  const page = base.fake.holdPage()
  const publications: string[][] = []
  const more = base.setup.data.session.message.loadMore(sessionID, {
    beforePublish: () => publications.push(ids(base.setup.data.session.message.list(sessionID))),
  })
  await page.arrived
  return { ...base, page, more, publications }
}

test("a load-more read before a commit cannot publish after the commit's re-read", async () => {
  const held = await loadingMore()
  const list = () => ids(held.setup.data.session.message.list(sessionID))
  try {
    // The commit cuts at history[5], older than every loaded row: they go, and so do history[5] and history[6] of the
    // page that is out.
    held.fake.state.history = held.history.slice(0, 5)
    held.setup.emit(committed(held.history[5].id))
    // The re-read the commit asked for publishes first.
    await held.setup.data.session.message.sync(sessionID)
    expect(list()).toEqual(ids(held.history.slice(2, 5)))
    held.page.release()
    await held.more

    expect(list()).toEqual(ids(held.history.slice(2, 5)))
    expect(held.publications).toEqual([])
    // The cursor is the re-read's: the next load-more continues from the rows that are loaded now.
    await held.setup.data.session.message.loadMore(sessionID)
    expect(list()).toEqual(ids(held.history.slice(0, 5)))
  } finally {
    held.setup.dispose()
  }
})

test("a load-more that lands before the commit's re-read is replaced by it", async () => {
  const held = await loadingMore()
  const list = () => ids(held.setup.data.session.message.list(sessionID))
  try {
    const fresh = held.fake.holdPage()
    held.fake.state.history = held.history.slice(0, 5)
    held.setup.emit(committed(held.history[5].id))
    await fresh.arrived
    held.page.release()
    await held.more
    // It lands first, carrying rows the commit deleted, while the re-read is still out.
    expect(held.publications).toHaveLength(1)
    fresh.release()
    await held.setup.data.session.message.sync(sessionID)

    // No load-more follows to read the cursor: the server build of Solid these tests run on reconciles a list that
    // shrinks by deleting its tail, not cutting it, and a load-more spreads the list.
    expect(list()).toEqual(ids(held.history.slice(2, 5)))
  } finally {
    held.setup.dispose()
  }
})

test("a load-more with nothing in between publishes once and moves the cursor", async () => {
  const held = await loadingMore()
  try {
    held.page.release()
    await held.more

    expect(ids(held.setup.data.session.message.list(sessionID))).toEqual(ids(held.history))
    // beforePublish ran once, inside the publication, before the rows were in.
    expect(held.publications).toEqual([ids(held.history.slice(7))])
    // The cursor follows the rows read: another load-more asks for what is older than all of them and finds nothing.
    await held.setup.data.session.message.loadMore(sessionID)
    expect(held.fake.pages.at(-1)?.searchParams.get("cursor")).toBe(`before:${held.history[0].id}`)
    expect(held.setup.data.session.message.more(sessionID)).toBe(false)
  } finally {
    held.setup.dispose()
  }
})

test("a transcript re-read of an unchanged history leaves the load-more it overlapped to publish", async () => {
  const held = await loadingMore()
  try {
    held.setup.data.session.message.invalidate(sessionID)
    await held.setup.data.session.message.sync(sessionID)
    held.page.release()
    await held.more

    expect(ids(held.setup.data.session.message.list(sessionID))).toEqual(ids(held.history))
    expect(held.publications).toHaveLength(1)
  } finally {
    held.setup.dispose()
  }
})

test("a load-more that starts after a commit cannot end paging with the empty page a deleted cursor reads", async () => {
  const base = await loaded()
  try {
    const reread = base.fake.holdPage()
    base.fake.state.history = base.history.slice(0, 5)
    base.setup.emit(committed(base.history[5].id))
    await reread.arrived
    // The re-read is still out, so this load-more starts from the cursor of rows the commit deleted. The server has
    // no row to count back from there and returns an empty page with no next cursor.
    const page = base.fake.holdPage()
    const more = base.setup.data.session.message.loadMore(sessionID)
    await page.arrived
    reread.release()
    await base.setup.data.session.message.sync(sessionID)
    page.release()
    await more

    expect(base.setup.data.session.message.more(sessionID)).toBe(true)
    await base.setup.data.session.message.loadMore(sessionID)
    expect(ids(base.setup.data.session.message.list(sessionID))).toEqual(ids(base.history.slice(0, 5)))
  } finally {
    base.setup.dispose()
  }
})
