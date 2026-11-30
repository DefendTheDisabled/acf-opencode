// CP-ocp-115 §30 for K-FI-S74: K's live prompted/exists inputs derived again from stopped evidence. Pure: the driver
// supplies the restarted boot's hook events, the child's control beacons taken just after each held/linked probe, the
// IDs A held at its first stop, A's stopped stored times, the controller's stamps and the clocks.
import type { ClockStamp } from "../../../../../cli/script/interlink-homes-controls"
import type { FirstTaskPromptEvent } from "../../../../../cli/script/interlink-homes-first-prompt"
import {
  type Clocks, derivedFact, judgeAnchor, judgeOrder, judgePresent, monoFence, type StoredIDs, type StoredTimes, type TimedFact,
} from "./stopped-times"

type Start = { readonly item: string; readonly recipient: string }

export type S74TimingInput = {
  readonly events: readonly FirstTaskPromptEvent[]
  readonly local: Start
  readonly peer: Start
  readonly before: StoredIDs
  readonly stored: StoredTimes
  /** The restarted child's own control beacons, each taken just after its probe returned. */
  readonly fences: { readonly localHeld: ClockStamp; readonly localLinked: ClockStamp }
  readonly stamps: { readonly release: number; readonly peerHeld: number; readonly peerLinked: number; readonly localAfter: number; readonly peerAfter: number }
  readonly live: Readonly<Record<string, unknown>>
  readonly clocks: Clocks
}

/**
 * Absence of the native start's prompt at held and linked: its first admission is on the restarted boot (neither start
 * had an inbox or history row when A first stopped, and the peer start had no session), native's prompt hook runs inside
 * preparation before admission (session/session.ts prompt -> SessionPrompt.prepare -> admission.admit; only a
 * reconciled earlier admission skips it), and the hook ended after each probe on the child's own monotonic clock. So
 * admission, and with it the inbox row, came after the probe. Presence at `after`: a delivered history row stored before
 * the probe. Each history row must also follow its own hook's end, or the wall clock went back.
 */
export function s74Timing(input: S74TimingInput) {
  const { events, local, peer, before, stored, fences, stamps, clocks } = input
  if (before.inputs.has(local.item) || before.inputs.has(peer.item) || before.sessions.has(peer.recipient))
    throw new Error("FINDING: an S74 start was already admitted, or its session made, before A's restarted boot")
  const one = (item: string, phase: "entered" | "elapsed", label: string) => {
    const found = events.filter((event) => event.phase === phase && event.item === item)
    if (found.length !== 1) throw new Error(`S74's ${label} hook must have one ${phase} event on the restarted boot`)
    return found[0]!
  }
  one(local.item, "entered", "native start's")
  one(peer.item, "entered", "peer start's")
  const localEnd = one(local.item, "elapsed", "native start's")
  const peerEnd = one(peer.item, "elapsed", "peer start's")
  const peerFirst = stored.firstUser.get(peer.recipient)
  const localFirst = stored.firstUser.get(local.recipient)
  if (peerFirst?.id !== peer.item || localFirst?.id !== local.item ||
    stored.inputs.get(peer.item)?.length !== 1 || stored.inputs.get(local.item)?.length !== 1)
    throw new Error("S74's first stored prompts must be the reserved start items, each held once")
  const peerSession = stored.sessions.get(peer.recipient)
  const peerRow = stored.kernel.get(peer.item)
  const order = {
    hookAfterHeld: monoFence("native start's hook ended after the local.held probe", localEnd, fences.localHeld, "child beacon after local.held"),
    hookAfterLinked: monoFence("native start's hook ended after the local.linked probe", localEnd, fences.localLinked, "child beacon after local.linked"),
    localAfterHook: judgeAnchor("native first prompt delivered after its own hook ended", localFirst.time, localEnd.at, "native hook elapsed"),
    peerAfterHook: judgeAnchor("peer first prompt delivered after its own hook ended", peerFirst.time, peerEnd.at, "peer hook elapsed"),
    peerAfterRelease: judgeOrder("peer session created after the release", peerSession, stamps.release, "release", clocks),
    peerAfterHeld: judgeOrder("peer session created after peer.held", peerSession, stamps.peerHeld, "peer.held.at", clocks),
    peerRowAfterRelease: judgeOrder("peer start's K row created after the release", peerRow?.created_at ?? undefined, stamps.release, "release", clocks),
    // K's `884ff9bb98` witnesses S74's claim by the held probes (peer.linked, then local.linked), not by the native row's
    // `time_admitted`, which the presence settler stamps when it runs (`il/rows.ts:97-101`); that comparison is dropped.
    // `peerLinked` is the stamp as that read was issued: a session made during the read settles nothing (a correct miss
    // is never called a contradiction), and one made before it shows the read could find it.
    peerLinkedMade: judgePresent("peer session created before peer.linked was issued", stamps.peerLinked, peerSession, "peer session created", clocks),
    localDelivered: judgePresent("native first prompt delivered before local.after", stamps.localAfter, localFirst.time, "native first prompt's history time", clocks),
    peerMade: judgePresent("peer session created before peer.after", stamps.peerAfter, peerSession, "peer session created", clocks),
    peerDelivered: judgePresent("peer first prompt delivered before peer.after", stamps.peerAfter, peerFirst.time, "peer first prompt's history time", clocks),
  } satisfies Record<string, TimedFact>
  // Every derivation also rests on its items' anchors: a history row before its own hook's end voids the clock.
  const localAnchored = [order.localAfterHook]
  const peerAnchored = [order.peerAfterHook]
  const derived = [
    derivedFact("local.held.prompted", input.live["local.held.prompted"], false, [order.hookAfterHeld]),
    derivedFact("local.linked.prompted", input.live["local.linked.prompted"], false, [order.hookAfterLinked]),
    derivedFact("peer.held.exists", input.live["peer.held.exists"], false, [order.peerAfterHeld, ...peerAnchored]),
    derivedFact("peer.linked.exists", input.live["peer.linked.exists"], true, [order.peerLinkedMade, ...peerAnchored]),
    derivedFact("local.after.prompted", input.live["local.after.prompted"], true, [order.localDelivered, ...localAnchored]),
    derivedFact("peer.after.exists", input.live["peer.after.exists"], true, [order.peerMade, ...peerAnchored]),
    derivedFact("peer.after.prompted", input.live["peer.after.prompted"], true, [order.peerDelivered, ...peerAnchored]),
  ]
  return { facts: Object.values(order), derived }
}
