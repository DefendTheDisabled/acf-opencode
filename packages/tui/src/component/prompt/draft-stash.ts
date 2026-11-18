import type { WidthMethod } from "@opentui/core"
import { appendPrompt, type PromptInfo } from "../../prompt/history"
import type { PromptRef } from "./index"

// Holds one in-progress draft per tab across Prompt remounts. A draft is
// consumed on take: restoring it moves it out of the stash, so a stale copy
// never shadows newer input.
export type DraftEntry = { prompt: PromptInfo; cursor: number }

const byTab = new Map<string | undefined, DraftEntry>()

/**
 * ACF: the window's draft file (prompt/drafts.tsx) while one is attached. It hears every change to a tab's unsent
 * text, so the text outlives a restart that kills this process, and hands back drafts closed windows left on disk.
 */
export type DraftDisk = {
  changed(cleared: boolean): void
  request(sessionID: string | undefined, transfer: DraftTransfer): void
}

let disk: DraftDisk | undefined

export function attachDraftDisk(next: DraftDisk) {
  disk = next
  return () => {
    if (disk === next) disk = undefined
  }
}

export function takeDraft(sessionID: string | undefined) {
  const entry = byTab.get(sessionID)
  byTab.delete(sessionID)
  disk?.changed(false)
  return entry
}

export function saveDraft(sessionID: string | undefined, entry: DraftEntry) {
  byTab.set(sessionID, entry)
  disk?.changed(false)
}

// Edits per tab, so a queued request can tell that the composer was typed in or submitted since it asked.
const edits = new Map<string | undefined, number>()

/** Tells the attached draft file that a mounted composer's text changed; an emptied composer is written at once. */
export function draftChanged(sessionID: string | undefined, cleared: boolean) {
  edits.set(sessionID, (edits.get(sessionID) ?? 0) + 1)
  disk?.changed(cleared)
}

/** A request for the drafts ended windows left for a tab, answered under the draft file's lock. */
export type DraftTransfer = {
  /** Still wanted: the composer is empty and untouched since the request. */
  eligible(): boolean
  /** The drafts as one prompt: one after another, oldest first, exact copies once. */
  merge(entries: DraftEntry[]): PromptInfo
  /** Called once the file records the prompt as this window's. */
  show(prompt: PromptInfo): void
}

/**
 * Asks the draft file for what ended windows left for this tab. Only if the composer is still empty and untouched
 * when the file is locked are the drafts moved; once that write is done they fill the composer, follow anything typed
 * in the meantime, or wait in the stash if the composer has gone.
 */
export function requestDraft(
  sessionID: string | undefined,
  widthMethod: WidthMethod,
  composer: { current(): PromptInfo | undefined; set(prompt: PromptInfo): void },
) {
  const edit = edits.get(sessionID) ?? 0
  disk?.request(sessionID, {
    eligible: () => (edits.get(sessionID) ?? 0) === edit && composer.current()?.text === "",
    merge: (entries) =>
      entries
        .map((entry) => entry.prompt)
        .filter(
          (prompt, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(prompt)) === index,
        )
        .reduce((merged, next) => appendPrompt(merged, next, widthMethod)),
    show: (prompt) => {
      const current = composer.current()
      if (!current) return saveDraft(sessionID, { prompt, cursor: Infinity })
      composer.set(current.text ? appendPrompt(current, prompt, widthMethod) : prompt)
    },
  })
}

/** {@link requestDraft} for the tab's mounted composer, if it is empty. */
export function requestMounted(sessionID: string | undefined, widthMethod: WidthMethod) {
  const composer = composers.get(sessionID)
  if (!composer || composer.current.text) return
  requestDraft(sessionID, widthMethod, {
    current: () => (composers.get(sessionID) === composer ? composer.current : undefined),
    set: (prompt) => composer.set(prompt),
  })
}

/** This window's unsent drafts: the text in each mounted composer, then each stashed draft of an unmounted tab. */
export function windowDrafts() {
  const mounted = [...composers].map((item) => ({
    sessionID: item[0],
    entry: { prompt: item[1].current, cursor: Infinity },
  }))
  const stashed = [...byTab]
    .filter((item) => !composers.has(item[0]))
    .map((item) => ({ sessionID: item[0], entry: item[1] }))
  return [...mounted, ...stashed].filter((item) => item.entry.prompt.text)
}

const composers = new Map<string | undefined, PromptRef>()

/** Marks a tab's mounted composer as the one {@link appendToSessionPrompt} writes to; returns its unregister. */
export function registerComposer(sessionID: string | undefined, composer: PromptRef) {
  composers.set(sessionID, composer)
  return () => {
    if (composers.get(sessionID) === composer) composers.delete(sessionID)
  }
}

/**
 * Appends a prompt that comes back after an await (an undo or revert) to a session's composer if one is mounted, else
 * to its stashed draft, after anything already typed there. A session view remounts with its tab, so the composer it
 * started with may be gone by then. Returns the composer it wrote to.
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
