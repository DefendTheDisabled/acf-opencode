import { describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { Flock } from "@opencode/util/flock"
import { attachDraftDisk, requestDraft, type DraftEntry } from "../../src/component/prompt/draft-stash"
import { createDraftFile, DRAFT_RETENTION_MS, parseDraftFile } from "../../src/prompt/drafts"
import { emptyPrompt, type PromptInfo } from "../../src/prompt/history"
import { tmpdir } from "../fixture/fixture"

// Each createDraftFile is one TUI window: its own window ID, presence endpoint and view of its tabs' unsent text,
// sharing one file with the other windows, as separate processes do. close() is a window ending: its last write, then
// its presence goes. Writes happen only on an explicit flush here.

function entry(text: string, cursor = text.length): DraftEntry {
  return { prompt: { ...emptyPrompt(), text }, cursor }
}

async function windows() {
  const root = await tmpdir()
  const directory = path.join(root.path, "local")
  const file = path.join(directory, "prompt-drafts.json")
  const clock = { now: 1_000 }
  const opened: ReturnType<typeof createDraftFile>[] = []
  const run = {
    file,
    directory,
    clock,
    async slots() {
      return parseDraftFile(
        await Bun.file(file)
          .text()
          .catch(() => undefined),
      )
    },
    async table() {
      return (await run.slots()).map((slot) => [slot.window, slot.key, slot.prompt.text])
    },
    open(name: string, drafts: Record<string, string>, home = "home:/work/project") {
      const view = {
        drafts,
        prompts: {} as Record<string, PromptInfo>,
        onRead: () => {},
        restored: [] as number[],
      }
      const draftFile = createDraftFile({
        file,
        locks: path.join(directory, "locks"),
        presence: path.join(directory, "presence"),
        home: () => home,
        window: name,
        now: () => clock.now,
        delay: 60_000,
        restored: (count) => view.restored.push(count),
        drafts: () => {
          view.onRead()
          return Object.entries(view.drafts).map((item) => ({
            sessionID: item[0] === "home" ? undefined : item[0],
            entry: { prompt: view.prompts[item[0]] ?? entry(item[1]).prompt, cursor: item[1].length },
          }))
        },
      })
      opened.push(draftFile)
      // Asks for a tab's drafts as a mounting composer does; an accepting composer shows them, so this window's view
      // holds them for the same write.
      const take = async (tab: string, accept = true) => {
        const got: string[] = []
        draftFile.request(tab === "home" ? undefined : tab, (entries) => {
          if (!accept) return false
          got.push(...entries.map((item) => item.prompt.text))
          view.drafts = { ...view.drafts, [tab]: got.join("\n\n") }
          return true
        })
        await draftFile.flush()
        return got
      }
      return { file: draftFile, view, take }
    },
    async [Symbol.asyncDispose]() {
      await Promise.all(opened.map((item) => item.close().catch(() => undefined)))
      await root[Symbol.asyncDispose]()
    },
  }
  return run
}

describe("prompt draft file", () => {
  test("two windows holding the same session keep both drafts; a window opened after both ended takes both once", async () => {
    await using run = await windows()
    const one = run.open("one", { ses_shared: "typed in window one" })
    const two = run.open("two", { ses_shared: "typed in window two" })
    await one.file.flush()
    run.clock.now = 2_000
    await two.file.flush()
    // Neither window overwrote the other: each rewrites only its own slot.
    expect(await run.table()).toEqual([
      ["one", "ses_shared", "typed in window one"],
      ["two", "ses_shared", "typed in window two"],
    ])

    // A restart ends both; the reopened window takes both drafts for the tab, oldest first.
    await one.file.close()
    await two.file.close()
    const reopened = run.open("three", {})
    expect(await reopened.take("ses_shared")).toEqual(["typed in window one", "typed in window two"])
    expect(reopened.view.restored).toEqual([2])
    // The same write recorded the reopened window's copy and removed the originals.
    expect(await run.table()).toEqual([["three", "ses_shared", "typed in window one\n\ntyped in window two"]])
    expect(await reopened.take("ses_shared")).toEqual([])
    // A window opened after that one ended takes its copy, never the originals again.
    await reopened.file.close()
    expect(await run.open("four", {}).take("ses_shared")).toEqual(["typed in window one\n\ntyped in window two"])
  })

  test("an open window keeps its drafts; once it ends, the next request takes them", async () => {
    await using run = await windows()
    const open = run.open("open", { ses_a: "still being written" })
    await open.file.flush()
    const other = run.open("other", { ses_b: "the other window's own" })
    expect(await other.take("ses_a")).toEqual([])
    expect(await run.table()).toEqual([
      ["open", "ses_a", "still being written"],
      ["other", "ses_b", "the other window's own"],
    ])
    await open.file.close()
    expect(await other.take("ses_a")).toEqual(["still being written"])
    expect(await run.table()).toEqual([
      ["other", "ses_b", "the other window's own"],
      ["other", "ses_a", "still being written"],
    ])
  })

  test("a draft cleared in its own window before it ends never comes back", async () => {
    await using run = await windows()
    const open = run.open("open", { ses_a: "sent soon" })
    await open.file.flush()
    open.view.drafts = {}
    await open.file.flush()
    await open.file.close()
    expect(await run.open("next", {}).take("ses_a")).toEqual([])
  })

  test("two windows asking for the same tab together: exactly one takes it", async () => {
    await using run = await windows()
    const ended = run.open("ended", { ses_a: "only once" })
    await ended.file.flush()
    await ended.file.close()
    const a = run.open("a", {})
    const b = run.open("b", {})
    const taken: string[] = []
    const accept = (window: typeof a, tab: string) => (entries: DraftEntry[]) => {
      taken.push(...entries.map((item) => item.prompt.text))
      window.view.drafts = { [tab]: entries.map((item) => item.prompt.text).join("\n\n") }
      return true
    }
    a.file.request("ses_a", accept(a, "ses_a"))
    b.file.request("ses_a", accept(b, "ses_a"))
    await Promise.all([a.file.flush(), b.file.flush()])
    // A write that lost a lock race keeps its request for the retry.
    await a.file.flush()
    await b.file.flush()
    expect(taken).toEqual(["only once"])
    expect((await run.slots()).map((slot) => slot.prompt.text)).toEqual(["only once"])
  })

  test("a composer that is no longer empty leaves the drafts in the file", async () => {
    await using run = await windows()
    const ended = run.open("ended", { ses_a: "for later" })
    await ended.file.flush()
    await ended.file.close()
    const busy = run.open("busy", { ses_a: "already typing" })
    expect(await busy.take("ses_a", false)).toEqual([])
    expect(await run.table()).toEqual([
      ["ended", "ses_a", "for later"],
      ["busy", "ses_a", "already typing"],
    ])
  })

  test("an answer that waited too long for the lock fills nothing: the composer may be in use by then", async () => {
    await using run = await windows()
    const ended = run.open("ended", { ses_a: "for a fresh tab" })
    await ended.file.flush()
    await ended.file.close()
    const slow = createDraftFile({
      file: run.file,
      locks: path.join(run.directory, "locks"),
      presence: path.join(run.directory, "presence"),
      home: () => "home:/work/project",
      drafts: () => [],
      answerWithin: 50,
      delay: 60_000,
    })
    try {
      // Another window holds the file lock past the answer window.
      const lease = await Flock.acquire(run.file, { dir: path.join(run.directory, "locks") })
      const applied: string[] = []
      slow.request("ses_a", (entries) => {
        applied.push(...entries.map((item) => item.prompt.text))
        return true
      })
      const writing = slow.flush()
      await Bun.sleep(150)
      await lease.release()
      await writing
      expect(applied).toEqual([])
      expect(await run.table()).toEqual([["ended", "ses_a", "for a fresh tab"]])
    } finally {
      await slow.close()
    }
  })

  test("a submitted or cleared draft leaves the file, and a window with no drafts never writes", async () => {
    await using run = await windows()
    await run.open("idle", {}).file.flush()
    expect(await Bun.file(run.file).exists()).toBe(false)

    const busy = run.open("busy", { ses_a: "about to send", home: "home note" })
    await busy.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["ses_a", "home:/work/project"])
    busy.view.drafts = { home: "home note" }
    await busy.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["home:/work/project"])
    busy.view.drafts = {}
    await busy.file.flush()
    expect(await Bun.file(run.file).exists()).toBe(false)
  })

  test("prunes slots older than the retention period and every window's draft for a deleted session", async () => {
    await using run = await windows()
    await run.open("old", { ses_old: "stale" }).file.flush()
    run.clock.now = 1_000 + DRAFT_RETENTION_MS - 1
    await run.open("other", { ses_deleted: "other window's draft" }).file.flush()

    const current = run.open("current", { ses_deleted: "mine", ses_kept: "kept" })
    run.clock.now = 1_000 + DRAFT_RETENTION_MS + 1
    current.file.forget("ses_deleted")
    await current.file.flush()
    expect(await run.table()).toEqual([["current", "ses_kept", "kept"]])
    // A deleted session stays forgotten even while this window still lists text for it.
    current.view.drafts = { ses_deleted: "mine, edited", ses_kept: "kept" }
    await current.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["ses_kept"])
  })

  test("the new-session tab takes only the home draft left for its own folder", async () => {
    await using run = await windows()
    const a = run.open("a", { home: "for project A" }, "home:/work/a")
    const b = run.open("b", { home: "for project B" }, "home:/work/b")
    await a.file.flush()
    await b.file.flush()
    await a.file.close()
    await b.file.close()
    expect(await run.open("c", {}, "home:/work/b").take("home")).toEqual(["for project B"])
  })

  test("writes the draft as it was when the write began, and corrects the file at the next write", async () => {
    await using run = await windows()
    const window = run.open("window", { ses_a: "alpha" })
    const prompt = { ...emptyPrompt(), text: "alpha" }
    window.view.prompts = { ses_a: prompt }
    const views = { calls: 0 }
    // The composer changes while the write is in progress, then changes back.
    window.view.onRead = () => {
      views.calls++
      if (views.calls === 1) queueMicrotask(() => (prompt.text = "alpha plus transient"))
    }
    await window.file.flush()
    expect(await run.table()).toEqual([["window", "ses_a", "alpha"]])
    prompt.text = "alpha"
    await window.file.flush()
    expect(await run.table()).toEqual([["window", "ses_a", "alpha"]])
  })

  test("keeps bytes it cannot read: a corrupt file or invalid slots beside the file, another version unchanged", async () => {
    await using run = await windows()
    await Bun.write(run.file, "{ not json")
    const window = run.open("window", { ses_a: "after corruption" })
    await window.file.flush()
    expect(await run.table()).toEqual([["window", "ses_a", "after corruption"]])

    const valid = { window: "gone", key: "ses_b", time: 1_000, rev: "r1", prompt: entry("kept").prompt }
    await Bun.write(run.file, JSON.stringify({ version: 1, drafts: [valid, { window: "gone", key: 7 }] }))
    window.view.drafts = { ses_a: "after invalid slot" }
    await window.file.flush()
    expect(await run.table()).toEqual([
      ["gone", "ses_b", "kept"],
      ["window", "ses_a", "after invalid slot"],
    ])
    const names = await readdir(run.directory)
    expect(names.some((name) => name.startsWith("prompt-drafts.json.corrupt-"))).toBe(true)
    expect(names.some((name) => name.startsWith("prompt-drafts.json.invalid-"))).toBe(true)

    const future = JSON.stringify({ version: 2, drafts: [{ anything: true }] })
    await Bun.write(run.file, future)
    window.view.drafts = { ses_a: "after a newer version" }
    await window.file.flush()
    expect(await Bun.file(run.file).text()).toBe(future)
  })

  test("requestDraft hands the composer every ended window's draft for the tab, one after another, exact copies once", async () => {
    await using run = await windows()
    const one = run.open("one", { ses_a: "from window one", ses_b: "same text" })
    await one.file.flush()
    run.clock.now = 2_000
    const two = run.open("two", { ses_a: "from window two", ses_b: "same text" })
    await two.file.flush()
    await one.file.close()
    await two.file.close()
    const reopened = run.open("reopened", {})
    const detach = attachDraftDisk(reopened.file)
    try {
      const shown: string[] = []
      const show = (tab: string) => (prompt: PromptInfo) => {
        shown.push(prompt.text)
        reopened.view.drafts = { ...reopened.view.drafts, [tab]: prompt.text }
        return true
      }
      requestDraft("ses_a", "unicode", show("ses_a"))
      requestDraft("ses_b", "unicode", show("ses_b"))
      await reopened.file.flush()
      expect(shown).toEqual(["from window one\n\nfrom window two", "same text"])
      expect(reopened.view.restored).toEqual([2, 2])
    } finally {
      detach()
    }
  })
})
