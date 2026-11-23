export * as InterlinkMarker from "./marker.js"

import { AcfOrigin } from "@opencode/schema/acf-origin"

// CP-ocp-104 2.2: the user marker. Where Interlink and `interlink.marker` (which follows `enabled` unless set; CP-ocp-117) are on, input that reached a
// session over HTTP gets one stored admission notice before it (CP-ocp-060), written by the harness at admission from
// the origin the server stamped (2.1): the model reads who sent it, and the input itself is unchanged. Only the
// terminal's own client is labelled with the user's name; OpenCode guarantees only that composer input is user-role.

/** The producer of the marker's stored notices. */
export const PRODUCER = "acf.interlink"

/** The marker notice's key for one prompt: one per admitted input, so a retried prompt adds none. */
export const key = (messageID: string) => `marker:${messageID}`

const words = (value: string) => value.replace(/\s+/g, " ").trim()

/** The configured `username` as the label shows it; "user" when it is unset or blank. */
export function userName(configured: string | undefined): string {
  const shown = configured === undefined ? "" : words(configured)
  return shown === "" ? "user" : shown
}

const clock = (at: number) => {
  const time = new Date(at)
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
}

/**
 * The label for an input's origin (2.1's table), or none. The terminal's input names the user, plus the command that
 * admitted it; OpenCode's command line is named as the route, with no sender, plus the command; a script's names the
 * sender it claims, quoted, since nothing verifies it; any other program's is unidentified. Interlink's own inputs
 * carry their own first line, and system input carries none.
 */
export function label(origin: AcfOrigin.Info, name: string): string | undefined {
  const time = clock(origin.at)
  if (origin.kind === "user" && origin.channel === AcfOrigin.channels.tui) {
    const via = origin.via === undefined ? "" : words(origin.via)
    return `[From ${name} · terminal · ${time}${via === "" ? "" : ` · /${via}`}]`
  }
  if (origin.kind === "agent" && origin.channel === AcfOrigin.channels.cli) {
    const claimed = origin.claimedSender === undefined ? "" : words(origin.claimedSender)
    return claimed === ""
      ? `[Interlink message via script, sender not given · ${time}]`
      : `[Interlink message via script, claimed sender ${JSON.stringify(claimed)} · ${time}]`
  }
  // ACF: a person or a script may run OpenCode's command line, so the route is named and the sender is not.
  if (origin.kind === "unknown" && origin.channel === AcfOrigin.channels.command) {
    const via = origin.via === undefined ? "" : words(origin.via)
    return `[From OpenCode's command line, sender not identified · ${time}${via === "" ? "" : ` · /${via}`}]`
  }
  if (origin.kind === "unknown" && origin.channel === AcfOrigin.channels.api)
    return `[From an unidentified local program · ${time}]`
  return undefined
}
