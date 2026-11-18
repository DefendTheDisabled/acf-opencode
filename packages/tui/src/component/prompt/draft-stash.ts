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
  request(sessionID: string | undefined, apply: (entries: DraftEntry[]) => boolean): void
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

/** Tells the attached draft file that a mounted composer's text changed; an emptied composer is written at once. */
export function draftChanged(cleared: boolean) {
  disk?.changed(cleared)
}

/**
 * Asks the draft file for what ended windows left for this tab. `apply` gets them a moment later, one after another
 * (oldest first, exact copies once), and must return false unless the composer is still empty and takes them.
 */
export function requestDraft(
  sessionID: string | undefined,
  widthMethod: WidthMethod,
  apply: (prompt: PromptInfo) => boolean,
) {
  disk?.request(sessionID, (entries) =>
    apply(
      entries
        .map((entry) => entry.prompt)
        .filter(
          (prompt, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(prompt)) === index,
        )
        .reduce((merged, next) => appendPrompt(merged, next, widthMethod)),
    ),
  )
}

/** {@link requestDraft} for the tab's mounted composer, if it is empty. */
export function requestMounted(sessionID: string | undefined, widthMethod: WidthMethod) {
  const composer = composers.get(sessionID)
  if (!composer || composer.current.text) return
  requestDraft(sessionID, widthMethod, (prompt) => {
    if (composers.get(sessionID) !== composer || composer.current.text) return false
    composer.set(prompt)
    return true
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
