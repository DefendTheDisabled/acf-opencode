import { describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { attachDraftDisk, restoreDraft, type DraftEntry } from "../../src/component/prompt/draft-stash"
import { createDraftFile, DRAFT_RETENTION_MS, parseDraftFile } from "../../src/prompt/drafts"
import { emptyPrompt, type PromptInfo } from "../../src/prompt/history"
import { tmpdir } from "../fixture/fixture"

// Each createDraftFile is one TUI window: its own window ID and its own view of its tabs' unsent text, sharing one
// file with the other windows, as separate processes do. Writes happen only on an explicit flush here.

function entry(text: string, cursor = text.length): DraftEntry {
  return { prompt: { ...emptyPrompt(), text }, cursor }
}

async function windows() {
  const root = await tmpdir()
  const directory = path.join(root.path, "local")
  const file = path.join(directory, "prompt-drafts.json")
  const clock = { now: 1_000 }
  const opened: ReturnType<typeof createDraftFile>[] = []
  return {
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
      return (await this.slots()).map((slot) => [slot.window, slot.key, slot.prompt.text])
    },
    open(name: string, drafts: Record<string, string>, home = "home:/work/project") {
      const view = { drafts, prompts: {} as Record<string, PromptInfo>, onRead: () => {} }
      const draftFile = createDraftFile({
        file,
        locks: path.join(directory, "locks"),
        home: () => home,
        window: name,
        now: () => clock.now,
        delay: 60_000,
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
    async [Symbol.asyncDispose]() {
      await Promise.all(opened.map((item) => item.close()))
      await root[Symbol.asyncDispose]()
    },
  }
}

describe("prompt draft file", () => {
  test("two windows holding the same session keep both drafts; a window started later takes both, oldest first", async () => {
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

    // A restart kills both; the reopened window takes both drafts for the tab, once.
    run.clock.now = 3_000
    const reopened = run.open("three", {})
    expect(reopened.file.restore("ses_shared").map((draft) => draft.prompt.text)).toEqual([
      "typed in window one",
      "typed in window two",
    ])
    expect(reopened.file.restore("ses_shared")).toEqual([])
    reopened.view.drafts = { ses_shared: "typed in window two" }
    await reopened.file.flush()
    // The taken slots leave the file in the same write that records the reopened window's own copy.
    expect(await run.table()).toEqual([["three", "ses_shared", "typed in window two"]])
    // A further window finds the reopened window's copy, never the originals again.
    run.clock.now = 4_000
    expect(
      run
        .open("four", {})
        .file.restore("ses_shared")
        .map((draft) => draft.prompt.text),
    ).toEqual(["typed in window two"])
  })

  test("a window takes no draft an open window wrote or cleared after it started, and an open window writes back a taken draft", async () => {
    await using run = await windows()
    const open = run.open("open", { ses_a: "left untouched", ses_b: "cleared later" })
    await open.file.flush()

    run.clock.now = 2_000
    const later = run.open("later", {})
    // An untouched draft is copied, and the next write of the later window takes it out of the file.
    expect(later.file.restore("ses_a").map((draft) => draft.prompt.text)).toEqual(["left untouched"])
    later.view.drafts = { ses_a: "left untouched" }
    await later.file.flush()
    expect(await run.table()).toEqual([
      ["open", "ses_b", "cleared later"],
      ["later", "ses_a", "left untouched"],
    ])

    // The open window still holds that text: its next write, even with nothing changed, puts it back.
    run.clock.now = 3_000
    await open.file.flush()
    expect(await run.table()).toEqual([
      ["later", "ses_a", "left untouched"],
      ["open", "ses_a", "left untouched"],
      ["open", "ses_b", "cleared later"],
    ])

    // The open window sends ses_b and starts ses_c; the later window gets neither the sent text nor the new draft.
    open.view.drafts = { ses_a: "left untouched", ses_c: "started after" }
    await open.file.flush()
    expect(later.file.restore("ses_b")).toEqual([])
    expect(later.file.restore("ses_c")).toEqual([])
  })

  test("a slot its open owner rewrote after it was taken stays in the file", async () => {
    await using run = await windows()
    const open = run.open("open", { ses_a: "first words" })
    await open.file.flush()
    run.clock.now = 2_000
    const later = run.open("later", {})
    expect(later.file.restore("ses_a").map((draft) => draft.prompt.text)).toEqual(["first words"])
    // The owner keeps typing before the taker's write removes the slot it read.
    open.view.drafts = { ses_a: "first words and more" }
    await open.file.flush()
    later.view.drafts = { ses_a: "first words" }
    await later.file.flush()
    expect(await run.table()).toEqual([
      ["open", "ses_a", "first words and more"],
      ["later", "ses_a", "first words"],
    ])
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
    expect(current.file.restore("ses_deleted")).toEqual([])
    // A deleted session stays forgotten even while this window still lists text for it.
    current.view.drafts = { ses_deleted: "mine, edited", ses_kept: "kept" }
    await current.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["ses_kept"])
  })

  test("the new-session tab restores only the home draft left for its own folder", async () => {
    await using run = await windows()
    await run.open("a", { home: "for project A" }, "home:/work/a").file.flush()
    await run.open("b", { home: "for project B" }, "home:/work/b").file.flush()
    run.clock.now = 2_000
    const reopened = run.open("c", {}, "home:/work/b")
    expect(reopened.file.restore(undefined).map((draft) => draft.prompt.text)).toEqual(["for project B"])
  })

  test("writes the draft as it was when the write began, and corrects the file at the next write", async () => {
    await using run = await windows()
    const window = run.open("window", { ses_a: "alpha" })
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

  test("keeps a corrupt file beside the new one and leaves a file of another version unchanged", async () => {
    await using run = await windows()
    await Bun.write(run.file, "{ not json")
    const window = run.open("window", { ses_a: "after corruption" })
    await window.file.flush()
    expect(await run.table()).toEqual([["window", "ses_a", "after corruption"]])
    expect((await readdir(run.directory)).some((name) => name.startsWith("prompt-drafts.json.corrupt-"))).toBe(true)

    const future = JSON.stringify({ version: 2, drafts: [{ anything: true }] })
    await Bun.write(run.file, future)
    window.view.drafts = { ses_a: "after corruption, edited" }
    await window.file.flush()
    expect(await Bun.file(run.file).text()).toBe(future)
  })

  test("restoreDraft keeps this window's own draft and sends other distinct drafts to the stash", async () => {
    await using run = await windows()
    await run.open("dead", { ses_a: "from the killed window", ses_b: "same text", ses_c: "only on disk" }).file.flush()
    run.clock.now = 2_000
    const reopened = run.open("reopened", {})
    const detach = attachDraftDisk(reopened.file)
    try {
      const own = entry("typed here", 3)
      const restored = restoreDraft("ses_a", own)
      expect(restored.draft).toBe(own)
      expect(restored.stashed.map((item) => item.prompt.text)).toEqual(["from the killed window"])
      expect(restored.recovered).toBe(true)
      // Nothing is left on disk for the tab: this window's own draft comes back unchanged, cursor included.
      expect(restoreDraft("ses_a", own)).toEqual({ draft: own, stashed: [], recovered: false })
      // An identical copy on disk collapses into this window's draft, keeping its cursor.
      const same = entry("same text", 2)
      expect(restoreDraft("ses_b", same)).toEqual({ draft: same, stashed: [], recovered: true })
      expect(restoreDraft("ses_c", undefined).draft?.prompt.text).toBe("only on disk")
    } finally {
      detach()
    }
  })
})
