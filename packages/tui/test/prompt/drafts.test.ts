import { describe, expect, test } from "bun:test"
import path from "node:path"
import { attachDraftDisk, restoreDraft, type DraftEntry } from "../../src/component/prompt/draft-stash"
import { createDraftFile, DRAFT_RETENTION_MS, parseDraftFile } from "../../src/prompt/drafts"
import { emptyPrompt } from "../../src/prompt/history"
import { tmpdir } from "../fixture/fixture"

// Each createDraftFile is one TUI window: its own window ID and its own view of its tabs' unsent text, sharing one
// file with the other windows, as separate processes do.

function entry(text: string, cursor = text.length): DraftEntry {
  return { prompt: { ...emptyPrompt(), text }, cursor }
}

async function windows() {
  const root = await tmpdir()
  const file = path.join(root.path, "local", "prompt-drafts.json")
  const clock = { now: 1_000 }
  const opened: ReturnType<typeof createDraftFile>[] = []
  return {
    file,
    clock,
    async slots() {
      return parseDraftFile(
        await Bun.file(file)
          .text()
          .catch(() => ""),
      )
    },
    open(name: string, drafts: Record<string, string>, cwd = "/work/project") {
      const view = { drafts }
      const draftFile = createDraftFile({
        file,
        locks: path.join(root.path, "local", "locks"),
        cwd,
        window: name,
        now: () => clock.now,
        drafts: () =>
          Object.entries(view.drafts).map(([sessionID, text]) => ({
            sessionID: sessionID === "home" ? undefined : sessionID,
            entry: entry(text),
          })),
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
  test("two windows holding the same session keep both drafts; a window started later restores both, oldest first", async () => {
    await using run = await windows()
    const one = run.open("one", { ses_shared: "typed in window one" })
    const two = run.open("two", { ses_shared: "typed in window two" })
    await one.file.flush()
    run.clock.now = 2_000
    await two.file.flush()
    // Neither window overwrote the other: each rewrites only its own slot.
    expect((await run.slots()).map((slot) => [slot.window, slot.prompt.text])).toEqual([
      ["one", "typed in window one"],
      ["two", "typed in window two"],
    ])

    // A restart kills both; the reopened window takes both drafts for the tab, once.
    const reopened = run.open("three", {})
    expect(reopened.file.restore("ses_shared").map((draft) => draft.prompt.text)).toEqual([
      "typed in window one",
      "typed in window two",
    ])
    expect(reopened.file.restore("ses_shared")).toEqual([])
    reopened.view.drafts = { ses_shared: "typed in window one\n\ntyped in window two" }
    await reopened.file.flush()
    // The taken slots leave the file in the same write that records the reopened window's own copy.
    expect((await run.slots()).map((slot) => [slot.window, slot.prompt.text])).toEqual([
      ["three", "typed in window one\n\ntyped in window two"],
    ])
    // A further window finds the reopened window's copy, never the two originals again.
    expect(
      run
        .open("four", {})
        .file.restore("ses_shared")
        .map((draft) => draft.prompt.text),
    ).toEqual(["typed in window one\n\ntyped in window two"])
  })

  test("a window leaves drafts written after it started, and keeps a slot its running owner has rewritten", async () => {
    await using run = await windows()
    const running = run.open("running", { ses_a: "first words" })
    await running.file.flush()

    const opened = run.open("opened", {})
    await run.open("late", { ses_b: "written after opened started" }).file.flush()
    expect(opened.file.restore("ses_b")).toEqual([])

    // The running window keeps typing; the newly opened window then copies the draft it read at its start.
    run.clock.now = 2_000
    running.view.drafts = { ses_a: "first words and more" }
    await running.file.flush()
    expect(opened.file.restore("ses_a").map((draft) => draft.prompt.text)).toEqual(["first words"])
    opened.view.drafts = { ses_a: "first words" }
    await opened.file.flush()
    expect((await run.slots()).map((slot) => [slot.window, slot.key, slot.prompt.text])).toEqual([
      ["late", "ses_b", "written after opened started"],
      ["running", "ses_a", "first words and more"],
      ["opened", "ses_a", "first words"],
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
    expect((await run.slots()).map((slot) => [slot.window, slot.key])).toEqual([["current", "ses_kept"]])
    expect(current.file.restore("ses_deleted")).toEqual([])
    // A deleted session stays forgotten even while this window still lists text for it.
    current.view.drafts = { ses_deleted: "mine, edited", ses_kept: "kept" }
    await current.file.flush()
    expect((await run.slots()).map((slot) => slot.key)).toEqual(["ses_kept"])
  })

  test("a window's new-session tab restores only the home draft left for the same folder", async () => {
    await using run = await windows()
    await run.open("a", { home: "for project A" }, "/work/a").file.flush()
    await run.open("b", { home: "for project B" }, "/work/b").file.flush()
    const reopened = run.open("c", {}, "/work/b")
    expect(reopened.file.restore(undefined).map((draft) => draft.prompt.text)).toEqual(["for project B"])
  })

  test("restoreDraft puts drafts from disk before this window's own stashed draft and drops exact copies", async () => {
    await using run = await windows()
    await run.open("dead", { ses_a: "from the killed window", ses_b: "same text" }).file.flush()
    const reopened = run.open("reopened", {})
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
    } finally {
      detach()
    }
  })
})
