import { describe, expect, test } from "bun:test"
import { homeDraftKey, saveDraft, takeDraft } from "../../src/component/prompt/draft-stash"
import { emptyPrompt } from "../../src/prompt/history"

// The Prompt component stashes an unsent draft in onCleanup and takes it back
// in onMount across route remounts, keyed by sessionID or, for home, the folder
// it shows (ACF).

function draft(text: string, cursor = text.length) {
  return { prompt: { ...emptyPrompt(), text }, cursor }
}

describe("prompt draft stash", () => {
  test("tab-keyed drafts stay on the tab they were written in", () => {
    const two = draft("notes for session two")
    saveDraft("ses_two", two)

    // Switching to another tab or home finds nothing.
    expect(takeDraft("ses_one")).toBeUndefined()
    expect(takeDraft("home")).toBeUndefined()

    // Returning to the original tab restores exactly its draft, once.
    expect(takeDraft("ses_two")).toBe(two)
    expect(takeDraft("ses_two")).toBeUndefined()
  })

  test("each tab keeps its own draft, including home", () => {
    const one = draft("DRAFT-ONE")
    const home = draft("draft on home")
    saveDraft("ses_one", one)
    saveDraft(homeDraftKey({ directory: "/work/a" }), home)

    expect(takeDraft(homeDraftKey({ directory: "/work/a" }))).toBe(home)
    expect(takeDraft("ses_one")).toBe(one)
  })

  // ACF: upstream kept one home draft, which came back on the next new-session tab in any folder.
  test("each folder's new-session tab keeps its own draft, by folder and workspace", () => {
    const a = draft("for folder A")
    saveDraft(homeDraftKey({ directory: "/work/a" }), a)

    expect(takeDraft(homeDraftKey({ directory: "/work/b" }))).toBeUndefined()
    expect(takeDraft(homeDraftKey({ directory: "/work/a", workspaceID: "wrk_1" }))).toBeUndefined()
    expect(takeDraft(homeDraftKey({ directory: "/work/a" }))).toBe(a)
  })

  test("a newer draft for the same slot replaces the older one", () => {
    saveDraft("ses_a", draft("first"))
    const second = draft("second")
    saveDraft("ses_a", second)
    expect(takeDraft("ses_a")).toBe(second)
  })
})
