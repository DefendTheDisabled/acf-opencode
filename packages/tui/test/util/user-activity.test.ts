// ACF CP-ocp-125 T8 and T9: the User Activity view's lines and the feed that holds its pages, apart from a renderer.
import { describe, expect, test } from "bun:test"
import type { AcfUserActivity } from "@opencode/schema/acf-user-activity"
import {
  activityHeader,
  activityLines,
  activityRoom,
  createActivityFeed,
  FEED_INITIAL,
  feedAccepts,
  USER_ACTIVITY_CHAIN,
  USER_ACTIVITY_REST,
  type ActivityPage,
} from "../../src/util/user-activity"
import { USER_ACTIVITY_TRIGGERS, viewGap } from "../../src/routes/session/session-window"

const spent = {
  candidates: 0,
  revisits: 0,
  bodies: 0,
  tasks: 0,
  sessions: 0,
  forks: 0,
  boundaries: 0,
  calls: 0,
  links: 0,
}
const session = { title: "Far work", projectID: "proj_far", agent: "build", archived: false }

type Message = Extract<AcfUserActivity.Entry, { kind: "message" }>

function message(n: number, extra: Record<string, unknown> = {}) {
  return {
    kind: "message",
    messageID: `msg_${n}`,
    sessionID: "ses_far",
    time: n,
    text: `Message ${n}`,
    files: [],
    skills: [],
    session,
    ...extra,
  } as unknown as Message
}

/** A page of the given messages, newest first; `cursor` marks more below it. */
function page(numbers: number[], cursor?: string): ActivityPage {
  return {
    status: "page",
    entries: numbers.map((n) => message(n)),
    ...(cursor === undefined ? {} : { cursor, through: numbers.at(-1) ?? 0 }),
    more: cursor !== undefined,
    spent,
  }
}

/** A clock whose deadlines run only when advanced. */
function clock() {
  const state = { now: 0, serial: 0 }
  const timers = new Map<number, { at: number; run: () => void }>()
  return {
    timer(run: () => void, ms: number) {
      const id = state.serial++
      timers.set(id, { at: state.now + ms, run })
      return () => void timers.delete(id)
    },
    async advance(ms: number) {
      const end = state.now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, item]) => item.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        state.now = due[1].at
        due[1].run()
        await flush()
      }
      state.now = end
    },
    pending: () => timers.size,
  }
}

const flush = async () => {
  for (let index = 0; index < 5; index++) await Promise.resolve()
}

/** A service whose reads answer only when the test says. */
function service() {
  const calls: {
    cursor?: string
    answer: (value: AcfUserActivity.Read) => Promise<void>
    fail: () => Promise<void>
  }[] = []
  return {
    calls,
    read(request: { readonly cursor?: string }) {
      return new Promise<AcfUserActivity.Read>((resolve, reject) => {
        calls.push({
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          answer: async (value) => {
            resolve(value)
            await flush()
          },
          fail: async () => {
            reject(new Error("unavailable"))
            await flush()
          },
        })
      })
    },
  }
}

/** One read per action: the schedules apart from chaining. */
const ONE = { entries: USER_ACTIVITY_CHAIN.entries, requests: 1 }

function setup(chain?: { entries: number; requests: number }) {
  const time = clock()
  const fake = service()
  const feed = createActivityFeed({
    read: (request) => fake.read(request),
    timer: time.timer,
    ...(chain === undefined ? {} : { chain }),
  })
  const shown = () => feed.state().pages.flatMap((item) => item.entries.map((entry) => entry.time))
  return { time, fake, feed, shown }
}

/** A page of `count` messages, newest first, from `top` down; `last` ends the log. */
function run(top: number, count: number, last = false): ActivityPage {
  const numbers = Array.from({ length: count }, (_, index) => top - index)
  return page(numbers, last ? undefined : `c${top - count}`)
}

describe("CP-ocp-125 T9: the feed's reads, one per action", () => {
  test("the first read installs the first page; a trigger during a read arms the deadline once it settles", async () => {
    const { time, fake, feed, shown } = setup(ONE)
    feed.start()
    expect(fake.calls).toHaveLength(1)
    feed.trigger()
    expect(time.pending()).toBe(0)
    await fake.calls[0]!.answer(page([2, 1]))
    expect(shown()).toEqual([2, 1])
    expect(feed.state().generation).toBe(1)
    expect(time.pending()).toBe(1)
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]!.cursor).toBeUndefined()
  })

  test("a burst makes one read; steady triggers closer than the deadline still refresh once per deadline", async () => {
    const { time, fake, feed } = setup(ONE)
    feed.start()
    await fake.calls[0]!.answer(page([1]))
    // A burst: three triggers within 200 ms, one read.
    feed.trigger()
    await time.advance(100)
    feed.trigger()
    await time.advance(100)
    feed.trigger()
    await time.advance(549)
    expect(fake.calls).toHaveLength(1)
    await time.advance(1)
    expect(fake.calls).toHaveLength(2)
    await fake.calls[1]!.answer(page([1]))
    // Steady: a trigger every 500 ms for 2.5 s. The first deadline isn't moved by later triggers.
    for (let index = 0; index < 5; index++) {
      feed.trigger()
      await time.advance(500)
      const last = fake.calls.at(-1)!
      if (fake.calls.length > 2 && last) await last.answer(page([1]))
    }
    expect(fake.calls.length).toBeGreaterThanOrEqual(4)
  })

  test("with an older page loaded, a trigger offers Show newest and reads nothing; Show newest resets to one page", async () => {
    const { time, fake, feed, shown } = setup(ONE)
    feed.start()
    await fake.calls[0]!.answer(page([4, 3], "c3"))
    feed.loadOlder()
    expect(fake.calls[1]!.cursor).toBe("c3")
    await fake.calls[1]!.answer(page([2, 1], "c1"))
    expect(shown()).toEqual([4, 3, 2, 1])
    feed.trigger()
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(feed.state().stale).toBe(true)
    feed.showNewest()
    expect(fake.calls).toHaveLength(3)
    expect(fake.calls[2]!.cursor).toBeUndefined()
    await fake.calls[2]!.answer(page([5, 4], "c4"))
    expect(shown()).toEqual([5, 4])
    expect(feed.state().stale).toBe(false)
    expect(feed.state().generation).toBe(2)
  })

  test("the serialized discriminator: a load queued behind a head refresh is dropped unsent; the next continues below the new page", async () => {
    const { time, fake, feed, shown } = setup(ONE)
    feed.start()
    await fake.calls[0]!.answer(page([100, 99], "c99"))
    feed.trigger()
    await time.advance(750)
    // The head refresh is in flight on [100, 99]; Load older is queued behind it.
    expect(fake.calls).toHaveLength(2)
    feed.loadOlder()
    expect(fake.calls).toHaveLength(2)
    await fake.calls[1]!.answer(page([101, 100], "c100"))
    expect(shown()).toEqual([101, 100])
    // The queued load, for the old page, went unsent.
    expect(fake.calls).toHaveLength(2)
    feed.loadOlder()
    expect(fake.calls[2]!.cursor).toBe("c100")
    await fake.calls[2]!.answer(page([99, 98], "c98"))
    expect(shown()).toEqual([101, 100, 99, 98])
  })

  test("the other order: the deadline fires while a load is in flight; it waits, then offers Show newest with no read", async () => {
    const { time, fake, feed, shown } = setup(ONE)
    feed.start()
    await fake.calls[0]!.answer(page([4, 3], "c3"))
    feed.trigger()
    feed.loadOlder()
    // The deadline fires while the load is in flight: what it does waits for the load's reads to end.
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    await fake.calls[1]!.answer(page([2, 1], "c1"))
    expect(shown()).toEqual([4, 3, 2, 1])
    expect(time.pending()).toBe(1)
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(feed.state().stale).toBe(true)
  })

  test("a deadline armed before browsing began and firing after it offers Show newest, with no request", async () => {
    const { time, fake, feed } = setup(ONE)
    feed.start()
    await fake.calls[0]!.answer(page([4, 3], "c3"))
    feed.trigger()
    feed.loadOlder()
    await fake.calls[1]!.answer(page([2, 1], "c1"))
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(feed.state().stale).toBe(true)
  })

  test("Show newest and reload drop queued loads", async () => {
    {
      const { time, fake, feed, shown } = setup(ONE)
      feed.start()
      await fake.calls[0]!.answer(page([4, 3], "c3"))
      feed.trigger()
      await time.advance(750)
      feed.loadOlder()
      feed.showNewest()
      await fake.calls[1]!.answer(page([5, 4], "c4"))
      // The fresh page is read next; the queued load never is.
      expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, undefined, undefined])
      await fake.calls[2]!.answer(page([6, 5], "c5"))
      expect(shown()).toEqual([6, 5])
    }
    {
      const { time, fake, feed, shown } = setup(ONE)
      feed.start()
      await fake.calls[0]!.answer(page([4, 3], "c3"))
      feed.trigger()
      await time.advance(750)
      feed.loadOlder()
      await fake.calls[1]!.answer({ status: "reload" })
      expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, undefined, undefined])
      await fake.calls[2]!.answer(page([5], undefined))
      expect(shown()).toEqual([5])
    }
  })

  test("reducer-only controls: a stale generation, an old tail cursor, or a head past browsing is not applied", () => {
    const two = { ...FEED_INITIAL, generation: 3, head: 1, pages: [page([4, 3], "c3"), page([2, 1], "c1")] }
    const one = { ...FEED_INITIAL, generation: 3, head: 1, pages: [page([4, 3], "c3")] }
    // Two pages the opening's reads installed are the head: a refresh applies to them.
    const head = { ...two, head: 2 }
    expect(feedAccepts(head, { kind: "head", generation: 3 })).toBe(true)
    expect(feedAccepts(head, { kind: "head", generation: 3, cursor: "c1" })).toBe(true)
    expect(feedAccepts(head, { kind: "head", generation: 2, cursor: "c1" })).toBe(false)
    expect(feedAccepts(two, { kind: "load", generation: 2, index: 1, cursor: "c1" })).toBe(false)
    expect(feedAccepts(two, { kind: "load", generation: 3, index: 0, cursor: "c3" })).toBe(false)
    expect(feedAccepts(two, { kind: "load", generation: 3, index: 1, cursor: "c0" })).toBe(false)
    expect(feedAccepts(two, { kind: "load", generation: 3, index: 1, cursor: "c1" })).toBe(true)
    expect(feedAccepts(two, { kind: "head", generation: 3 })).toBe(false)
    expect(feedAccepts(one, { kind: "head", generation: 3 })).toBe(true)
    expect(feedAccepts(one, { kind: "head", generation: 2 })).toBe(false)
    expect(feedAccepts(two, { kind: "fresh" })).toBe(true)
  })

  test("off, a failed read, and an empty page that adds nothing", async () => {
    {
      const { fake, feed } = setup(ONE)
      feed.start()
      await fake.calls[0]!.answer({ status: "disabled" })
      expect(feed.state().status).toBe("disabled")
    }
    {
      const { time, fake, feed, shown } = setup(ONE)
      feed.start()
      await fake.calls[0]!.answer(page([2, 1], "c1"))
      feed.trigger()
      await time.advance(750)
      await fake.calls[1]!.fail()
      expect(feed.state().failed).toBe(true)
      expect(shown()).toEqual([2, 1])
      feed.loadOlder()
      await fake.calls[2]!.answer(page([], "c0"))
      expect(feed.state().added).toBe(false)
      expect(feed.state().failed).toBe(false)
      expect(feed.state().pages).toHaveLength(2)
    }
  })

  test("the view hears 4.5d's triggers, and not enqueue or cancel; a deleted session is heard on its own", () => {
    expect([...USER_ACTIVITY_TRIGGERS].sort() as string[]).toEqual(
      [
        "session.inbox.delivered",
        "session.revert.staged",
        "session.revert.cleared",
        "session.revert.committed",
        "session.archived",
        "session.unarchived",
        "session.renamed",
        "session.moved",
        "session.agent.selected",
        "interlink.user_tasks.changed",
        "server.connected",
      ].sort(),
    )
  })

  test("a disposed feed reads nothing more", async () => {
    const { time, fake, feed } = setup(ONE)
    feed.start()
    feed.trigger()
    feed.dispose()
    await fake.calls[0]!.answer(page([1]))
    await time.advance(2000)
    expect(fake.calls).toHaveLength(1)
  })
})

describe("CP-ocp-125 T9: an action's chain of bounded reads (the T5 ruling)", () => {
  const times = (...pages: ActivityPage[]) => pages.flatMap((item) => item.entries.map((entry) => entry.time))

  test("opening the view chains reads until about 20 entries are found, and says it is reading meanwhile", async () => {
    const { fake, feed, shown } = setup()
    feed.start()
    expect(feed.state().reading).toBe(true)
    await fake.calls[0]!.answer(run(100, 8))
    // The first page shows at once; the next read continues below it.
    expect(shown()).toEqual(times(run(100, 8)))
    expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, "c92"])
    expect(feed.state().reading).toBe(true)
    await fake.calls[1]!.answer(run(92, 8))
    await fake.calls[2]!.answer(run(84, 8))
    expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, "c92", "c84"])
    expect(shown()).toEqual(times(run(100, 8), run(92, 8), run(84, 8)))
    expect(feed.state()).toMatchObject({ reading: false, head: 3, added: true, generation: 1 })
  })

  test("a chain stops at 10 reads when it finds fewer entries, and at the end of the log", async () => {
    {
      const { fake, feed, shown } = setup()
      feed.start()
      for (let index = 0; index < 10; index++) await fake.calls[index]!.answer(run(100 - index, 1))
      expect(fake.calls).toHaveLength(10)
      expect(shown()).toEqual([100, 99, 98, 97, 96, 95, 94, 93, 92, 91])
      expect(feed.state()).toMatchObject({ reading: false, head: 10, added: true })
      expect(feed.state().pages.at(-1)!.more).toBe(true)
      // Load older chains from the last page; its pages are not the head.
      feed.loadOlder()
      expect(feed.state().reading).toBe(true)
      expect(fake.calls[10]!.cursor).toBe("c90")
      await fake.calls[10]!.answer(run(90, 30))
      expect(fake.calls).toHaveLength(11)
      expect(feed.state()).toMatchObject({ reading: false, head: 10 })
      expect(feed.state().pages).toHaveLength(11)
    }
    {
      const { fake, feed } = setup()
      feed.start()
      await fake.calls[0]!.answer(run(100, 2))
      await fake.calls[1]!.answer(run(98, 0))
      await fake.calls[2]!.answer(run(98, 1, true))
      expect(fake.calls).toHaveLength(3)
      expect(feed.state()).toMatchObject({ reading: false, head: 3, added: true })
      expect(feed.state().pages.at(-1)!.more).toBe(false)
    }
  })

  test("a generation change stops a chain: after Show newest its next read is dropped unsent; left alone, it is sent", async () => {
    // The control: the same chain, left alone, reads on below its second page.
    {
      const { fake, feed } = setup()
      feed.start()
      await fake.calls[0]!.answer(run(100, 2))
      await fake.calls[1]!.answer(run(98, 2))
      expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, "c98", "c96"])
    }
    {
      const { fake, feed, shown } = setup()
      feed.start()
      await fake.calls[0]!.answer(run(100, 2))
      // The second read is in flight when Show newest is chosen.
      feed.showNewest()
      await fake.calls[1]!.answer(run(98, 2))
      // It answers into the old pages; the read it queues below them waits behind the fresh one, which is sent next.
      expect(fake.calls.map((call) => call.cursor)).toEqual([undefined, "c98", undefined])
      await fake.calls[2]!.answer(run(200, 30))
      // The fresh head installed a new generation: the old chain's read below c96 is never sent.
      expect(fake.calls).toHaveLength(3)
      expect(shown()).toEqual(times(run(200, 30)))
      expect(feed.state()).toMatchObject({ generation: 2, head: 1, reading: false })
    }
  })

  test("a refresh in flight when Show newest is chosen never installs the pages it held back", async () => {
    const { time, fake, feed, shown } = setup()
    feed.start()
    await fake.calls[0]!.answer(run(100, 30))
    feed.trigger()
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]!.cursor).toBeUndefined()
    feed.showNewest()
    await fake.calls[1]!.answer(run(101, 2))
    // The refresh's next read was queued behind the fresh one, and is dropped once that installs.
    await fake.calls[2]!.answer(run(102, 30))
    await flush()
    expect(fake.calls).toHaveLength(3)
    expect(shown()).toEqual(times(run(102, 30)))
    expect(feed.state().generation).toBe(2)
  })

  test("a refresh rereads the head under the same bounds, installs it in one step, and doesn't say it is reading", async () => {
    const { time, fake, feed, shown } = setup()
    feed.start()
    await fake.calls[0]!.answer(run(100, 8))
    await fake.calls[1]!.answer(run(92, 8))
    await fake.calls[2]!.answer(run(84, 8))
    const before = shown()
    feed.trigger()
    await time.advance(750)
    expect(fake.calls[3]!.cursor).toBeUndefined()
    expect(feed.state().reading).toBe(false)
    // A trigger heard while the refresh runs waits for it to end.
    feed.trigger()
    expect(time.pending()).toBe(0)
    await fake.calls[3]!.answer(run(101, 8))
    expect(shown()).toEqual(before)
    expect(fake.calls[4]!.cursor).toBe("c93")
    await fake.calls[4]!.answer(run(93, 8))
    expect(shown()).toEqual(before)
    expect(time.pending()).toBe(0)
    await fake.calls[5]!.answer(run(85, 8))
    expect(fake.calls).toHaveLength(6)
    expect(shown()).toEqual(times(run(101, 8), run(93, 8), run(85, 8)))
    expect(feed.state()).toMatchObject({ generation: 2, head: 3, stale: false, reading: false })
    expect(time.pending()).toBe(1)
  })

  test("pages from Load older are browsing: a refresh then offers Show newest, and reads nothing", async () => {
    const { time, fake, feed } = setup()
    feed.start()
    await fake.calls[0]!.answer(run(100, 30))
    feed.loadOlder()
    feed.loadOlder()
    await fake.calls[1]!.answer(run(70, 30))
    expect(fake.calls).toHaveLength(2)
    expect(feed.state()).toMatchObject({ head: 1, reading: false })
    expect(feed.state().pages).toHaveLength(2)
    feed.trigger()
    await time.advance(750)
    expect(fake.calls).toHaveLength(2)
    expect(feed.state().stale).toBe(true)
  })
})

describe("CP-ocp-125 T8: an entry's lines", () => {
  const text = Array.from({ length: 6 }, (_, i) => `Line ${i + 1}`).join("\n")

  test("collapsed: two lines and a count, the User Task mark, files and skills", () => {
    const entry = message(1, {
      text,
      files: ["notes.txt", "attachment"],
      skills: ["review"],
      answers: { task: "msg_t", subject: "Pick a date" },
    })
    expect(activityLines(entry, { expanded: false, width: 40, room: 20 })).toEqual({
      lines: [
        '◇ Answer to User Task "Pick a date"',
        "Line 1",
        "Line 2",
        "+4 more lines",
        "files: notes.txt, attachment · skills: review",
      ],
      clipped: false,
    })
    expect(activityLines(message(2), { expanded: false, width: 40, room: 20 }).lines).toEqual(["Message 2"])
  })

  test("expanded: the whole text when it fits; else what fits, then the line pointing to the session", () => {
    const entry = message(1, { text, files: ["notes.txt"] })
    expect(activityLines(entry, { expanded: true, width: 40, room: 8 })).toEqual({
      lines: ["Line 1", "Line 2", "Line 3", "Line 4", "Line 5", "Line 6", "files: notes.txt"],
      clipped: false,
    })
    // Room for 5 rows: the header, 2 text rows, the attachments line and the pointer.
    expect(activityLines(entry, { expanded: true, width: 40, room: 5 })).toEqual({
      lines: ["Line 1", "Line 2", "files: notes.txt", USER_ACTIVITY_REST],
      clipped: true,
    })
    // A message over 4,000 characters is cut, so it always ends with the pointer.
    expect(activityLines(message(2, { text: "short", cut: true }), { expanded: true, width: 40, room: 8 })).toEqual({
      lines: ["short", USER_ACTIVITY_REST],
      clipped: true,
    })
    // Too little room for the mark, the attachments and the pointer: they go from the end, and it's clipped.
    const tagged = message(4, { text, files: ["notes.txt"], answers: { task: "msg_t", subject: "Pick" } })
    expect(activityLines(tagged, { expanded: true, width: 40, room: 3 })).toEqual({
      lines: ['◇ Answer to User Task "Pick"', "files: notes.txt"],
      clipped: true,
    })
    expect(activityLines(tagged, { expanded: true, width: 40, room: 2 })).toEqual({
      lines: ['◇ Answer to User Task "Pick"'],
      clipped: true,
    })
    expect(activityLines(tagged, { expanded: true, width: 40, room: 1 })).toEqual({ lines: [], clipped: true })
    // Long lines wrap to the width.
    expect(activityLines(message(3, { text: "aaaa bbbb cccc" }), { expanded: true, width: 9, room: 8 }).lines).toEqual([
      "aaaa bbbb",
      "cccc",
    ])
  })

  test("a form answer reads as one", () => {
    const entry = {
      kind: "form",
      taskID: "msg_t",
      sessionID: "ses_far",
      messageID: "msg_call",
      callID: "call_1",
      time: 1,
      subject: "Pick  a date",
      session,
    } as AcfUserActivity.Entry
    expect(activityLines(entry, { expanded: true, width: 40, room: 8 })).toEqual({
      lines: ['◇ Answered on the form: "Pick a date"'],
      clipped: false,
    })
  })

  test("the room an expanded entry gets: from the centre down, or from higher near the top", () => {
    // 60×20: the list shows 4 rows (3 under new designs, which keep one for "…").
    expect(activityRoom(20, false, 0)).toBe(4)
    expect(activityRoom(20, false, 1)).toBe(3)
    expect(activityRoom(20, false, 9)).toBe(2)
    expect(activityRoom(20, true, 9)).toBe(2)
    expect(activityRoom(20, true, 0)).toBe(3)
    expect(activityRoom(44, false, 100)).toBe(8)
  })

  test("the header: time, the current title, project and agent, then what applies", () => {
    const now = new Date(2026, 10, 27, 20, 0).getTime()
    const time = new Date(2026, 10, 27, 9, 5).getTime()
    const header = activityHeader(
      message(1, {
        time,
        via: "review",
        session: { title: "Far\nwork", projectID: "p", agent: "plan", parentID: "ses_root", archived: true },
      }),
      "far-project",
      now,
    )
    expect(header).toEndWith(' · "Far work" · far-project · plan · archived · subagent session · via /review')
    expect(header).not.toContain(new Date(time).toLocaleDateString())
    const older = activityHeader(message(2, { time: new Date(2026, 10, 25, 9, 5).getTime() }), undefined, now)
    expect(older).toContain(new Date(2026, 10, 25).toLocaleDateString())
    expect(older).toEndWith('· "Far work" · build')
  })

  test("the window's view names keep three cells between them where they fit, else fewer", () => {
    const labels = ["Sessions", "User Activity", "Shell 2", "Terminals 1"]
    expect(viewGap(labels, undefined)).toBe(3)
    expect(viewGap(labels, 48)).toBe(3)
    expect(viewGap(labels, 47)).toBe(2)
    expect(viewGap(labels, 42)).toBe(1)
    expect(viewGap(labels, 30)).toBe(1)
  })
})
