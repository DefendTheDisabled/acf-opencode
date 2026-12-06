// ACF: CP-ocp-114 (pure identity encodings, references and peer labels).
export * as InterlinkNetworkFormat from "./format.js"

import type {
  ContextID,
  HostID,
  LabelSnapshot,
  NetworkID,
  ServiceID,
  SessionAttestation,
  SessionID,
} from "./contract.js"
export type { LabelFact, LabelSnapshot } from "./contract.js"

const hash = /^[a-z2-7]{51}[aq]$/
const namedHash = (value: unknown, prefix: string): value is string =>
  typeof value === "string" && value.startsWith(prefix) && hash.test(value.slice(prefix.length))

export const isHash = (value: unknown): value is string => typeof value === "string" && hash.test(value)
export const isHostID = (value: unknown): value is HostID => namedHash(value, "host_")
export const isServiceID = (value: unknown): value is ServiceID => namedHash(value, "srv_")
export const isNetworkID = (value: unknown): value is NetworkID => namedHash(value, "net_")
export const isAdmissionID = (value: unknown): value is string => namedHash(value, "adm_")
export const isRecordID = (value: unknown): value is string => namedHash(value, "rec_")
export const isKeyID = (value: unknown): value is string => namedHash(value, "key_")
export const isSessionID = (value: unknown): value is SessionID =>
  typeof value === "string" && /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(value)
export const isItemID = (value: unknown): value is string =>
  typeof value === "string" && /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(value)
export const isContextID = (value: unknown): value is ContextID =>
  typeof value === "string" &&
  ((value.startsWith("host:") && isHostID(value.slice(5))) || (value.startsWith("net:") && isNetworkID(value.slice(4))))

export type Reference =
  | { kind: "session"; serviceID: ServiceID; sessionID: SessionID; contextID: ContextID }
  | { kind: "service"; serviceID: ServiceID; contextID: ContextID }
  | { kind: "host"; hostID: HostID; contextID: `net:${NetworkID}` }

/** Native IDs contain only unreserved ASCII, so their canonical percent encoding is the ID itself. */
export function parseReference(value: string): Reference {
  const match = /^interlink:\/\/([^/?#:@]+)(?:\/session\/([^/?#]+))?\?(local|network)=([^&#]+)$/.exec(value)
  if (!match) throw new Error("Invalid Interlink reference")
  const contextID: ContextID = match[3] === "local" ? `host:${match[4]}` : `net:${match[4]}`
  if (!isContextID(contextID)) throw new Error("Invalid reference context")
  if (isHostID(match[1]) && match[2] === undefined && match[3] === "network") {
    return { kind: "host", hostID: match[1], contextID: `net:${match[4]}` }
  }
  if (!isServiceID(match[1])) throw new Error("Invalid reference service")
  if (match[2] === undefined) return { kind: "service", serviceID: match[1], contextID }
  if (!isSessionID(match[2])) throw new Error("Invalid or noncanonical session ID")
  return { kind: "session", serviceID: match[1], sessionID: match[2], contextID }
}

export function formatReference(value: Reference): string {
  if (!isContextID(value.contextID)) throw new Error("Invalid reference context")
  const query = value.contextID.startsWith("host:")
    ? `local=${value.contextID.slice(5)}`
    : `network=${value.contextID.slice(4)}`
  if (value.kind === "host") {
    if (!isHostID(value.hostID) || !value.contextID.startsWith("net:")) throw new Error("Invalid host reference")
    return `interlink://${value.hostID}?${query}`
  }
  if (!isServiceID(value.serviceID)) throw new Error("Invalid reference service")
  if (value.kind === "service") return `interlink://${value.serviceID}?${query}`
  if (!isSessionID(value.sessionID)) throw new Error("Invalid session ID")
  return `interlink://${value.serviceID}/session/${value.sessionID}?${query}`
}

export function atom(value: string): string {
  if (!value.isWellFormed()) throw new Error("Malformed Unicode in peer label")
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/** ACF: CP-ocp-114. One reversible component grammar, one locale-independent label comparison rule. */
export function serviceLabelKey(value: string): string | null {
  const parts = value.split(":")
  if (parts.length !== 2) return null
  try {
    const components = parts.map((part) => decodeURIComponent(part))
    if (components.some((part) => !part.length)) return null
    return components.map((part) => atom(part.normalize("NFC").toUpperCase().normalize("NFC"))).join(":")
  } catch {
    return null
  }
}

/**
 * ACF: CP-ocp-114. A home label given without its device part (no colon), compared by the same rule as the second
 * component of `serviceLabelKey`; null for anything else. `Provider.resolve` matches it only among this computer's homes.
 */
export function homeLabelKey(value: string): string | null {
  if (value.includes(":")) return null
  const key = serviceLabelKey(`_:${value}`)
  return key === null ? null : key.slice(key.indexOf(":") + 1)
}

export interface PeerFormatInput {
  hostID: HostID
  serviceID: ServiceID
  sessionID: SessionID
  contextID: ContextID
  identity: SessionAttestation
  labelSnapshot: LabelSnapshot
}

export function fingerprint(value: HostID | ServiceID, others: readonly string[] = []): string {
  if (!isHostID(value) && !isServiceID(value)) throw new Error("Invalid fingerprint identity")
  const digest = value.slice(value.indexOf("_") + 1)
  const peers = others.filter((id) => id !== value && id.startsWith(value.slice(0, value.indexOf("_") + 1)))
  for (let length = 8; length <= digest.length; length++) {
    const prefix = digest.slice(0, length)
    if (peers.every((id) => !id.slice(id.indexOf("_") + 1).startsWith(prefix))) return prefix
  }
  return digest
}

export function formatPeer(value: PeerFormatInput) {
  if (!isHostID(value.hostID) || value.identity.sessionID !== value.sessionID)
    throw new Error("Inconsistent peer identity")
  if (value.contextID.startsWith("host:") && value.contextID.slice(5) !== value.hostID) {
    throw new Error("Local context does not match the verified host")
  }
  const model = value.identity.scope === "authorship" ? value.identity.servedModel : value.identity.selectedModel
  const modelText = model
    ? `:${atom(`${model.providerID}/${model.modelID}${model.variant === undefined ? "" : `:${model.variant}`}`)}`
    : ""
  const labels = value.labelSnapshot
  const display = `${atom(value.identity.agentID ?? "unknown agent")}${modelText}@${atom(value.identity.projectLabel ?? (value.identity.projectID || "unknown project"))}:${value.sessionID}:${atom(labels.device.value ?? "unknown device")}:${atom(labels.server.value ?? "unknown server")}`
  const fingerprints =
    !labels.ownContext || labels.collisions
      ? {
          host: fingerprint(value.hostID, labels.collisions?.hostIDs),
          service: fingerprint(value.serviceID, labels.collisions?.serviceIDs),
        }
      : null
  return {
    display,
    reference: formatReference({
      kind: "session",
      serviceID: value.serviceID,
      sessionID: value.sessionID,
      contextID: value.contextID,
    }),
    trust: {
      identity: "host-authenticated, home-delegated, session-attested" as const,
      context: `${atom(labels.contextAlias)} (${value.contextID.startsWith("host:") ? "this host" : "network"})`,
      fingerprints,
      labels: { device: labels.device, server: labels.server },
    },
  }
}
