import type { KeyEvent } from "@opentui/core"

// Keep upstream's accidental-Esc guard; modified keys, leader chords and explicit command dispatches are deliberate.
export function needsInterruptConfirmation(event?: KeyEvent) {
  return (
    event?.name === "escape" &&
    !event.ctrl &&
    !event.meta &&
    !event.shift &&
    !event.super &&
    !event.hyper &&
    !event.option
  )
}
