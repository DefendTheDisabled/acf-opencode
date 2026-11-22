// ACF: CP-ocp-114 §2.2 step 3, §2.10 (N-07). Boot's N handle for a start that loads no peer runtime: FFI-free, with
// only N's text renderer and the pure startup entry's types beside Effect. An ordinary absent home gets no handle, so
// K's never-joined lines stay as they are. Only a valid disable-startup marker gives `absent`, with N's diagnostic as
// its memory-only `off(not-active)`; unreadable metadata, or a runtime that could not load, is unavailable.
export * as InterlinkPeerHandle from "./interlink-peer-handle"

import type { InterlinkNetworkBootstrap as Bootstrap } from "@opencode/core/acf/interlink/network/bootstrap"
import { InterlinkNetworkText as text } from "@opencode/core/acf/interlink/network/text"
import { Effect } from "effect"
import type { InterlinkPeerStartup } from "./interlink-peer-startup"

const fixed = (value: Bootstrap.Fixed): Bootstrap.NetworkBootstrap => ({ bootstrap: () => Effect.succeed(value) })

export function fromObservation(observed: Exclude<InterlinkPeerStartup.Observation, { type: "reference" }>) {
  if (observed.type !== "disabled") return observed.type === "absent" ? undefined : unavailable("reference")
  const failure = {
    cause: "not-active",
    observation: text.disabled(observed.marker.disabledAt, observed.marker.homeRoot),
    since: observed.marker.disabledAt,
  } as Bootstrap.MarkerFailure
  return fixed({ fact: { type: "absent" }, dispatchState: () => ({ type: "off", failure: { ...failure } }) })
}

/** Links off with native on, before any proof. */
export function unavailable(cause: "reference" | "runtime") {
  return fixed({
    fact: { type: "unavailable", failure: { cause, observation: text.failure(cause), since: Date.now() } },
  })
}
