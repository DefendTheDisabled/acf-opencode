import { describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { attachDraftDisk, restoreDraft, type DraftEntry } from "../../src/component/prompt/draft-stash"
import { createDraftFile, DRAFT_RETENTION_MS, parseDraftFile } from "../../src/prompt/drafts"
import { emptyPrompt, type PromptInfo } from "../../src/prompt/history"
import { tmpdir } from "../fixture/fixture"

// Each createDraftFile is one TUI window: its own window ID, presence pipe and view of its tabs' unsent text, sharing
// one file with the other windows, as separate processes do. close() is a window ending: its last write, then its
// presence goes. Writes happen only on an explicit flush here.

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
      return { file: draftFile, view }
    },
    async start(name: string, drafts: Record<string, string>, home?: string) {
      const window = run.open(name, drafts, home)
      await window.file.ready()
      return window
    },
    async [Symbol.asyncDispose]() {
      await Promise.all(opened.map((item) => item.close().catch(() => undefined)))
      await root[Symbol.asyncDispose]()
    },
  }
  return run
}

function texts(drafts: DraftEntry[]) {
  return drafts.map((draft) => draft.prompt.text)
}

describe("prompt draft file", () => {
  test("two windows holding the same session keep both drafts; a window started after both ended takes both once", async () => {
    await using run = await windows()
    const one = await run.start("one", { ses_shared: "typed in window one" })
    const two = await run.start("two", { ses_shared: "typed in window two" })
    await one.file.flush()
    run.clock.now = 2_000
    await two.file.flush()
    // Neither window overwrote the other: each rewrites only its own slot.
    expect(await run.table()).toEqual([
      ["one", "ses_shared", "typed in window one"],
      ["two", "ses_shared", "typed in window two"],
    ])

    // A restart ends both; the reopened window takes both drafts for the tab, oldest first, once.
    await one.file.close()
    await two.file.close()
    const reopened = await run.start("three", {})
    expect(texts(reopened.file.restore("ses_shared"))).toEqual(["typed in window one", "typed in window two"])
    expect(reopened.view.restored).toEqual([2])
    expect(reopened.file.restore("ses_shared")).toEqual([])
    reopened.view.drafts = { ses_shared: "typed in window one\n\ntyped in window two" }
    await reopened.file.flush()
    // The taken slots leave the file in the same write that records the reopened window's own copy.
    expect(await run.table()).toEqual([["three", "ses_shared", "typed in window one\n\ntyped in window two"]])
    // A window started after that one ended finds its copy, never the originals again.
    await reopened.file.close()
    const later = await run.start("four", {})
    expect(texts(later.file.restore("ses_shared"))).toEqual(["typed in window one\n\ntyped in window two"])
  })

  test("a window still open keeps its drafts; they go to a window started after it ends", async () => {
    await using run = await windows()
    const open = await run.start("open", { ses_a: "still being written" })
    await open.file.flush()
    const other = await run.start("other", {})
    expect(other.file.restore("ses_a")).toEqual([])
    other.view.drafts = { ses_b: "the other window's own" }
    await other.file.flush()
    expect(await run.table()).toEqual([
      ["open", "ses_a", "still being written"],
      ["other", "ses_b", "the other window's own"],
    ])

    // Clearing it in its own window is final: no other window brings it back.
    open.view.drafts = {}
    await open.file.flush()
    await open.file.close()
    expect(await run.table()).toEqual([["other", "ses_b", "the other window's own"]])
    expect(texts((await run.start("third", {})).file.restore("ses_a"))).toEqual([])
  })

  test("a draft left by a window that ends after this one started waits for a later window", async () => {
    await using run = await windows()
    const ending = await run.start("ending", { ses_a: "left on close" })
    await ending.file.flush()
    const running = await run.start("running", {})
    await ending.file.close()
    expect(running.file.restore("ses_a")).toEqual([])
    expect(texts((await run.start("next", {})).file.restore("ses_a"))).toEqual(["left on close"])
  })

  test("a tab that shows before the ended windows are known gets nothing then, and its draft after", async () => {
    await using run = await windows()
    const ended = await run.start("ended", { ses_a: "recover me" })
    await ended.file.flush()
    await ended.file.close()
    const starting = run.open("starting", {})
    expect(starting.file.restore("ses_a")).toEqual([])
    await starting.file.ready()
    expect(texts(starting.file.restore("ses_a"))).toEqual(["recover me"])
  })

  test("a submitted or cleared draft leaves the file, and a window with no drafts never writes", async () => {
    await using run = await windows()
    await (await run.start("idle", {})).file.flush()
    expect(await Bun.file(run.file).exists()).toBe(false)

    const busy = await run.start("busy", { ses_a: "about to send", home: "home note" })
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
    await (await run.start("old", { ses_old: "stale" })).file.flush()
    run.clock.now = 1_000 + DRAFT_RETENTION_MS - 1
    await (await run.start("other", { ses_deleted: "other window's draft" })).file.flush()

    const current = await run.start("current", { ses_deleted: "mine", ses_kept: "kept" })
    run.clock.now = 1_000 + DRAFT_RETENTION_MS + 1
    current.file.forget("ses_deleted")
    await current.file.flush()
    expect(await run.table()).toEqual([["current", "ses_kept", "kept"]])
    expect(current.file.restore("ses_deleted")).toEqual([])
    // A deleted session stays forgotten even while this window still lists text for it.
    current.view.drafts = { ses_deleted: "mine, edited", ses_kept: "kept" }
    await current.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["ses_kept"])
  })

  test("the new-session tab restores only the home draft left for its own folder", async () => {
    await using run = await windows()
    const a = await run.start("a", { home: "for project A" }, "home:/work/a")
    const b = await run.start("b", { home: "for project B" }, "home:/work/b")
    await a.file.flush()
    await b.file.flush()
    await a.file.close()
    await b.file.close()
    const reopened = await run.start("c", {}, "home:/work/b")
    expect(texts(reopened.file.restore(undefined))).toEqual(["for project B"])
  })

  test("writes the draft as it was when the write began, and corrects the file at the next write", async () => {
    await using run = await windows()
    const window = await run.start("window", { ses_a: "alpha" })
    const prompt = { ...emptyPrompt(), text: "alpha" }
    window.view.prompts = { ses_a: prompt }
    const views = { calls: 0 }
    // The composer changes while the write reads the file, then changes back.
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
    const window = await run.start("window", { ses_a: "after corruption" })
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

  test("restoreDraft puts drafts from ended windows before this window's own draft and drops exact copies", async () => {
    await using run = await windows()
    const dead = await run.start("dead", { ses_a: "from the killed window", ses_b: "same text" })
    await dead.file.flush()
    await dead.file.close()
    const reopened = await run.start("reopened", {})
    const detach = attachDraftDisk(reopened.file)
    try {
      const merged = restoreDraft("ses_a", entry("typed here", 3), "unicode")
      expect(merged?.prompt.text).toBe("from the killed window\n\ntyped here")
      expect(merged?.cursor).toBe(Infinity)
      // Nothing is left on disk for the tab: this window's own draft comes back unchanged, cursor included.
      const own = entry("typed here", 3)
      expect(restoreDraft("ses_a", own, "unicode")).toBe(own)
      // An identical copy on disk collapses into this window's draft, keeping its cursor.
      const same = entry("same text", 2)
      expect(restoreDraft("ses_b", same, "unicode")).toBe(same)
      expect(reopened.view.restored).toEqual([1, 1])
    } finally {
      detach()
    }
  })
})
