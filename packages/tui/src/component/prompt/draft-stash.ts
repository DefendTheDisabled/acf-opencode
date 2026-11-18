import type { WidthMethod } from "@opentui/core"
import type { LocationRef } from "@opencode/client"
import { appendPrompt, type PromptInfo } from "../../prompt/history"
import type { PromptRef } from "./index"

// Holds one in-progress draft per tab across Prompt remounts. A draft is
// consumed on take: restoring it moves it out of the stash, so a stale copy
// never shadows newer input.
// ACF: a tab is its session ID or, for the new-session tab, the folder it shows ({@link homeDraftKey}). Upstream kept
// one new-session-tab draft, which came back on the next new-session tab in any folder.
export type DraftEntry = { prompt: PromptInfo; cursor: number }

const byTab = new Map<string, DraftEntry>()

/** The draft key of the new-session tab showing this folder (and workspace). */
export function homeDraftKey(location: LocationRef) {
  return `home:${location.directory}${location.workspaceID ? `#${location.workspaceID}` : ""}`
}

/**
 * ACF: the window's draft file (prompt/drafts.tsx) while one is attached. It hears every change to a tab's unsent
 * text, so the text outlives a restart that kills this process, and hands back drafts closed windows left on disk.
 */
export type DraftDisk = {
  changed(cleared: boolean): void
  request(tab: string, transfer: DraftTransfer): void
}

let disk: DraftDisk | undefined

export function attachDraftDisk(next: DraftDisk) {
  disk = next
  return () => {
    if (disk === next) disk = undefined
  }
}

export function takeDraft(tab: string) {
  const entry = byTab.get(tab)
  byTab.delete(tab)
  disk?.changed(false)
  return entry
}

export function saveDraft(tab: string, entry: DraftEntry) {
  byTab.set(tab, entry)
  disk?.changed(false)
}

// Edits per tab, so a queued request can tell that the composer was typed in or submitted since it asked.
const edits = new Map<string, number>()

/** Tells the attached draft file that a mounted composer's text changed; an emptied composer is written at once. */
export function draftChanged(tab: string, cleared: boolean) {
  edits.set(tab, (edits.get(tab) ?? 0) + 1)
  disk?.changed(cleared)
}

/** A request for the drafts ended windows left for a tab, answered under the draft file's lock. */
export type DraftTransfer = {
  /** Still wanted: the composer is there, empty and untouched since the request. Checked again just before show. */
  eligible(): boolean
  /** The drafts as one prompt: one after another, oldest first, exact copies once. */
  merge(entries: DraftEntry[]): PromptInfo
  /** Fills the composer; called only once the file holds the drafts reserved for this window, and if still eligible. */
  show(prompt: PromptInfo): void
}

/**
 * Asks the draft file for what ended windows left for this tab. They fill the composer a moment later only if it is
 * still there, on this tab, empty and untouched; otherwise they stay on disk where they were. `current` is undefined
 * once the composer is gone or shows another tab, such as a new-session tab moved to another folder.
 */
export function requestDraft(
  tab: string,
  widthMethod: WidthMethod,
  composer: { current(): PromptInfo | undefined; set(prompt: PromptInfo): void },
) {
  const edit = edits.get(tab) ?? 0
  disk?.request(tab, {
    eligible: () => (edits.get(tab) ?? 0) === edit && composer.current()?.text === "",
    merge: (entries) =>
      entries
        .map((entry) => entry.prompt)
        .filter(
          (prompt, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(prompt)) === index,
        )
        .reduce((merged, next) => appendPrompt(merged, next, widthMethod)),
    show: (prompt) => composer.set(prompt),
  })
}

/** This window's unsent drafts: the text in each mounted composer, then each stashed draft of an unmounted tab. */
export function windowDrafts() {
  const mounted = [...composers].map((item) => ({
    key: item[0],
    entry: { prompt: item[1].current, cursor: Infinity },
  }))
  const stashed = [...byTab].filter((item) => !composers.has(item[0])).map((item) => ({ key: item[0], entry: item[1] }))
  return [...mounted, ...stashed].filter((item) => item.entry.prompt.text)
}

const composers = new Map<string, PromptRef>()

/** Marks a tab's mounted composer as the one {@link appendToSessionPrompt} writes to; returns its unregister. */
export function registerComposer(tab: string, composer: PromptRef) {
  composers.set(tab, composer)
  return () => {
    if (composers.get(tab) === composer) composers.delete(tab)
  }
}

/**
 * Appends a prompt that comes back after an await (an undo or revert) to a session's composer if one is mounted, else
 * to its stashed draft, after anything already typed there. A session view remounts with its tab, so the composer it
 * started with may be gone by then. Returns the composer it wrote to. ACF: a new-session tab's too, by its
 * {@link homeDraftKey}, for a prompt whose new session could not be created.
 */
export function appendToSessionPrompt(sessionID: string, prompt: PromptInfo, widthMethod: WidthMethod) {
  const composer = composers.get(sessionID)
  if (!composer) {
    const draft = takeDraft(sessionID)?.prompt
    saveDraft(sessionID, { prompt: draft ? appendPrompt(draft, prompt, widthMethod) : prompt, cursor: Infinity })
    return
  }
  composer.setMode("normal")
  composer.set(appendPrompt(composer.current, prompt, widthMethod))
  return composer
}
