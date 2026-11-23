export * as InterlinkOrigin from "./origin.js"

// CP-ocp-104 §2.1: the origin stamp on input that arrives over HTTP. A client names its route with a cooperative
// header; the server discards any origin a client wrote into `metadata` and, only where Interlink is on for the
// session the input reaches, records one of its own. The stamp names a route, not a person: OpenCode guarantees only
// that composer input is user-role, and any local program holding the connection credential can send the header.

import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Effect } from "effect"
import type { Interface, SessionID } from "./contract.js"

/**
 * The route a client names for itself: `tui` from the terminal's own client and Mini's for what is typed into them,
 * `command-line` from OpenCode's command line, `interlink-cli` from the script.
 */
export const CLIENT = AcfOrigin.headers.client
/** The script's percent-encoded UTF-8 sender claim, kept as `claimedSender` and never parsed. */
export const FROM = AcfOrigin.headers.from

export type Ingress = "prompt" | "command" | "synthetic"

type Metadata = Readonly<Record<string, unknown>>

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The metadata without a client-supplied `acf.origin`; every other key, nested `acf` keys included, is kept. Returns
 * the same object when there is nothing to remove, so input without one is passed on unchanged.
 */
export function strip<M extends Metadata | undefined>(metadata: M): M {
  const acf = metadata?.[AcfOrigin.NAMESPACE]
  if (metadata === undefined || !object(acf) || !(AcfOrigin.ORIGIN in acf)) return metadata
  const rest = Object.fromEntries(Object.entries(acf).filter((entry) => entry[0] !== AcfOrigin.ORIGIN))
  const others = Object.fromEntries(Object.entries(metadata).filter((entry) => entry[0] !== AcfOrigin.NAMESPACE))
  return (Object.keys(rest).length === 0 ? others : { ...others, [AcfOrigin.NAMESPACE]: rest }) as M
}

/** The metadata with the server's origin recorded at `acf.origin`, beside any other `acf` keys. */
export function stamp(metadata: Metadata | undefined, origin: AcfOrigin.Info): Record<string, unknown> {
  const acf = metadata?.[AcfOrigin.NAMESPACE]
  return { ...metadata, [AcfOrigin.NAMESPACE]: { ...(object(acf) ? acf : {}), [AcfOrigin.ORIGIN]: origin } }
}

/**
 * The script's claim: percent-decoded, cut to the first `CLAIM_LIMIT` UTF-16 units on a code point boundary. A
 * missing, empty or undecodable header leaves it absent.
 */
export function claim(header: string | undefined): string | undefined {
  if (!header) return undefined
  const decoded = (() => {
    try {
      return decodeURIComponent(header)
    } catch {
      return undefined
    }
  })()
  if (!decoded) return undefined
  const points = Array.from(decoded)
  const ends: number[] = []
  for (const point of points) ends.push((ends.at(-1) ?? 0) + point.length)
  return points.slice(0, ends.filter((end) => end <= AcfOrigin.CLAIM_LIMIT).length).join("")
}

/** §2.1's classification by ingress and the named route. */
export function classify(input: {
  readonly ingress: Ingress
  readonly client: string | undefined
  readonly from: string | undefined
  readonly at: number
  readonly via?: string
}): AcfOrigin.Info {
  const via = input.via === undefined ? {} : { via: input.via }
  if (input.client === AcfOrigin.channels.tui)
    return input.ingress === "synthetic"
      ? { kind: "system", channel: AcfOrigin.channels.tui, at: input.at }
      : { kind: "user", channel: AcfOrigin.channels.tui, at: input.at, ...via }
  if (input.client === AcfOrigin.channels.cli) {
    const claimed = claim(input.from)
    return {
      kind: "agent",
      channel: AcfOrigin.channels.cli,
      at: input.at,
      ...(claimed === undefined ? {} : { claimedSender: claimed }),
      ...via,
    }
  }
  // ACF: OpenCode's command line names its route but not a person: a script may run it as well as the user.
  if (input.client === AcfOrigin.channels.command)
    return { kind: "unknown", channel: AcfOrigin.channels.command, at: input.at, ...via }
  return { kind: "unknown", channel: AcfOrigin.channels.api, at: input.at, ...via }
}

/**
 * Whether input to this session is stamped: the managed service enabled Interlink and the switch is on in the
 * session's own Location. The request's Location is the client's choice (`server/src/location.ts`), so this reads the
 * session's, loading it if cold as its own wake would. Nothing is read when the service is disabled; a missing
 * session or an unreadable Location is not stamped, and the input proceeds as it would have.
 */
export const stamping = (interlink: Interface, sessionID: SessionID): Effect.Effect<boolean> =>
  !interlink.enabled
    ? Effect.succeed(false)
    : interlink
        .session(sessionID)
        .pipe(
          Effect.flatMap((session) =>
            session === undefined
              ? Effect.succeed(false)
              : interlink.on(session).pipe(Effect.catch(() => Effect.succeed(false))),
          ),
        )
