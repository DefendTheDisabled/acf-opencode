// ACF: CP-ocp-114 §2.10 (N-07). The single renderer of N's observations. Pure: it imports nothing at run time. The
// typed cause, never this prose, decides anything; K keeps its own top-level wording.
export * as InterlinkNetworkText from "./text.js"

import type { PeerSetupCause } from "./contract.js"

/** One template per setup cause; details beside it are observed facts only. */
export const off: Readonly<Record<PeerSetupCause, string>> = {
  reference:
    "Links to other homes are off: this home's enrollment reference could not be read. Use the commissioned helper's inspect action.",
  "home-mismatch":
    "Links to other homes are off: these folders do not match this enrollment. If this home was copied, moved or renamed, stop and enroll it under its commission.",
  vault:
    "Links to other homes are off: this home's key folder or identity could not be verified. Inspect the named component before repairing it.",
  identity:
    "Links to other homes are off: this home's key folder or identity could not be verified. Inspect the named component before repairing it.",
  "store-busy":
    "Links to other homes are off: the shared record of homes stayed busy for the two-second setup wait. Native OpenCode is running; restart this home when ready.",
  runtime:
    "Links to other homes are off: this runtime is not qualified for the peer store. Native OpenCode is running.",
  attach:
    "Links to other homes are off: startup's resolved folders do not match the attached provider. Native OpenCode is running.",
  listener:
    "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
  address:
    "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
  publication:
    "Links to other homes are off: the peer listener, its address or the post-open publication failed. Native OpenCode is running.",
  "not-active": "This home's peer connection is not active.",
  shutdown: "This home's peer connection is not active.",
}
export const restarting = "Peer dispatch has not opened yet; retrying within the item's period."
export const unknown = "No authenticated answer was obtained for this attempt; delivery may be unknown."
// Provisional wording; not in the §2.10 table.
export const transport = "The peer could not be reached or verified; no item bytes were sent for this attempt."
export const changed = "The admission pair changed before any item bytes were sent for this attempt."
export const leaseDeadline =
  "INTERLINK_ENROLLED_START_BUSY: another start or an Interlink enrollment helper was last observed holding this home's identity, and no usable registration appeared within 15 seconds. That holder must exit before retrying; an authorized owner may stop a process only after verifying it under the owner procedure."

/** The explanation's limit, in UTF-8 bytes. */
export const LIMIT = 4096
const utf8 = new TextEncoder()
const size = (value: string) => utf8.encode(value).length

/** Control and bidirectional formatting characters escaped, so a quoted path or error reads as it is. */
export function escape(value: string): string {
  return value.replace(
    /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}

/** An observed detail, escaped, and shortened to `room` UTF-8 bytes with a trailing "…" when it is longer. */
function fit(detail: string, room: number): string {
  const shown = escape(detail)
  if (size(shown) <= room) return shown
  let kept = ""
  let used = size("…")
  for (const char of shown) {
    const next = size(char)
    if (used + next > room) break
    kept += char
    used += next
  }
  return `${kept}…`
}

/** The fixed template around one escaped observed detail, which alone is shortened to keep the whole within LIMIT. */
function within(head: string, detail: string, tail = ""): string {
  return head + fit(detail, LIMIT - size(head) - size(tail)) + tail
}

/** A cause's template, with an observed detail when there is one. */
export function failure(cause: PeerSetupCause, detail?: string): string {
  return detail === undefined ? off[cause] : within(`${off[cause]} Observed: `, detail)
}

/** The disable-startup marker's diagnostic: its own recorded time and explicit target, never a boot clock. */
export function disabled(disabledAt: number, home: string): string {
  return within(
    `cross-home links disabled at startup by the enrolment helper at ${localTime(disabledAt)} (target `,
    home,
    "); run the helper's enable-startup to restore, or retire",
  )
}

/**
 * The lease deadline's message: the stable tag first, then the home and the holder its lease last recorded, never
 * authority or a live census. The home and the record each keep their own share of the limit, so a long path cannot
 * hide the holder.
 */
export function busy(home: string, holder: string): string {
  const head = `${leaseDeadline} Home `
  const middle = "; the lease's last record of its holder (may be stale; not a live check): "
  const tail = ". Registration controls cannot reach an unregistered holder."
  const room = LIMIT - size(head) - size(middle) - size(tail)
  const place = fit(JSON.stringify(home), Math.floor(room / 2))
  return head + place + middle + fit(holder, room - size(place)) + tail
}

// Provisional wordings, listed as such in the §2.10 table. Ordinary failures, not exit 75: no holder is asserted.
// Each wording names the way back as well as the check: the escape parks this home's enrollment reference, so OpenCode
// starts without its links meanwhile.
const unverifiedRemedy =
  "Inspect this home with the commissioned helper before retrying. To start OpenCode without its links meanwhile, run the helper's disable-startup once this home is stopped and no restart is in progress; after fixing the fault, its enable-startup restores the saved enrollment reference."
/** A definitive Busy was seen, then only faults. */
export const leaseUnverified = `The enrolled start found this home's identity held, then could not check its lease again before the 15-second window ended, so native OpenCode did not start. ${unverifiedRemedy}`
/** The binding was left unproved before the lease, which then only faulted: nothing was seen held, no cause is claimed. */
export const bindingUnverified = `The enrolled start could not prove this home's binding before taking its lease, then could not read its lease before the 15-second window ended, so native OpenCode did not start. ${unverifiedRemedy}`

/** The lease's last observations were faults: what was last observed, never a holder. */
export function unverified(home: string, observed: string, held: boolean): string {
  return within(
    `${held ? leaseUnverified : bindingUnverified} Home `,
    `${JSON.stringify(home)}; last observed: ${observed}`,
    ".",
  )
}

/** Local date and time with the numeric UTC offset, as `2026-01-02 03:04 -06:00`. */
export function localTime(at: number): string {
  const date = new Date(at)
  const two = (value: number) => String(value).padStart(2, "0")
  const offset = -date.getTimezoneOffset()
  const sign = offset < 0 ? "-" : "+"
  const minutes = Math.abs(offset)
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())} ` +
    `${sign}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`
  )
}
