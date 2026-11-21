// ACF: CP-ocp-114 (N-06 fixtures): two running homes under the real TLS clock, K doubles, and raw peer clients.
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import http2 from "node:http2"
import net from "node:net"
import tls from "node:tls"
import { Context, Effect, Exit, Scope } from "effect"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import { InterlinkNetworkProtocol } from "../../../../src/acf/interlink/network/protocol.js"
import type { InterlinkNetworkSettings } from "../../../../src/acf/interlink/network/settings.js"
import type { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkTransport } from "../../../../src/acf/interlink/network/transport.js"
import type {
  Attempt,
  AuthenticatedMember,
  Binding,
  ContextID,
  DeliverAnswer,
  Frame,
  FrozenItem,
  Item,
  LocalPeerEvent,
  QueryPeerObservation,
  QueryRequest,
  ReceiverObservation,
} from "../../../../src/acf/interlink/network/contract.js"
import { actualValidity, material } from "./identity.fixtures.js"
import type { Validity } from "./identity.fixtures.js"
import { address, holder, revoke, storeFixture } from "./store.fixtures.js"
import type { Material, StoreFixture } from "./store.fixtures.js"

type Hello = InterlinkNetworkProtocol.Hello
type Profile = InterlinkNetworkStore.LocalProfile
type Registry = InterlinkNetworkStore.Registry

export interface Behaviour {
  receive: InterlinkNetworkTransport.Handlers["receive"]
  query: InterlinkNetworkTransport.Handlers["query"]
}
export interface HomeOptions {
  readonly settings?: Partial<InterlinkNetworkSettings.Settings>
  readonly controls?: InterlinkNetworkTransport.Controls
  readonly services?: Context.Context<never>
}
export interface Home {
  readonly material: Material
  readonly provider: InterlinkNetworkStore.Provider
  readonly scope: Scope.Closeable
  readonly transport: InterlinkNetworkTransport.Transport
  readonly options: HomeOptions
  readonly behaviour: Behaviour
  readonly received: Array<{ member: AuthenticatedMember; attempt: Attempt; frozen: FrozenItem }>
  readonly queried: Array<{ member: AuthenticatedMember; context: ContextID; request: QueryRequest }>
  readonly events: LocalPeerEvent[]
}
export interface Homes {
  readonly f: StoreFixture
  readonly helper: InterlinkNetworkStore.HomeLease
  readonly validity: Validity
  a: Home
  b: Home
  close: () => Promise<void>
}

const LATER = "2031-01-01T00:00:00Z"
export const id = () => randomBytes(16).toString("base64url")
export const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

export const observation = (serviceID: string): ReceiverObservation => ({
  type: "deferred",
  observation: "fixture decision",
  decidedBy: { serviceID, component: "fixture" },
  retryAfter: LATER,
})
export const answer: QueryPeerObservation = {
  type: "answer",
  answer: { kind: "lookup", at: LATER, session: null },
}

/** A message from one home to the other, frozen exactly as K would freeze it. */
export function message(hostID: string, from: Material, to: Material): Item {
  return {
    format: 1,
    id: "msg_000000000000FixtureMsg0001",
    context: `host:${hostID}`,
    from: { hostID, serviceID: from.serviceID, sessionID: "ses_000000000000FixtureSess001" },
    to: { hostID, serviceID: to.serviceID, sessionID: "ses_000000000000FixtureSess002" },
    kind: "message",
    sentAt: "2030-01-01T00:00:00Z",
    expiresAt: "2030-01-01T01:00:00Z",
    resources: [],
    attestation: { sessionID: "ses_000000000000FixtureSess001", projectID: "p", scope: "authorship" },
    payload: { type: "plain", text: "hello", delivery: "queue" },
  }
}
export const frozenMessage = (h: Homes, from: Material, to: Material) =>
  InterlinkNetworkCodec.freezeItem(message(h.f.a.hostID, from, to))

export const pair = (h: Homes): Binding => ({
  origin: InterlinkNetworkIdentity.admissionID(h.f.context, h.f.a.serviceID, h.f.a.data.grantID, null),
  destination: InterlinkNetworkIdentity.admissionID(h.f.context, h.f.b.serviceID, h.f.b.data.grantID, null),
})
export const reverse = (binding: Binding): Binding => ({ origin: binding.destination, destination: binding.origin })

// ---- PEM for the raw clients and stubs: the product adapts the same way, and these never leave this process ----
const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${(
    Buffer.from(der)
      .toString("base64")
      .match(/.{1,64}/g) ?? []
  ).join("\n")}\n-----END ${label}-----\n`
export interface Credentials {
  readonly key: string
  readonly cert: string
}
export const credentialsOf = (m: Material): Credentials => ({
  key: pem("PRIVATE KEY", m.home.nodePrivate.export({ format: "der", type: "pkcs8" })),
  cert: pem("CERTIFICATE", new Uint8Array(m.leaf.rawData)),
})
export const authority = (m: Material) => pem("CERTIFICATE", new Uint8Array(m.ca.rawData))
const strict = {
  minVersion: "TLSv1.3",
  maxVersion: "TLSv1.3",
  sigalgs: "ed25519",
  ALPNProtocols: ["h2"],
  checkServerIdentity: () => undefined,
} as const

// ---- the two running homes ----
export async function homes(
  root: string,
  options: { a?: HomeOptions; b?: HomeOptions; store?: InterlinkNetworkStore.BackendControls } = {},
): Promise<Homes> {
  const validity = actualValidity()
  const f = await storeFixture(root, options.store, { validity, clock: () => Date.now() })
  const spare = join(root, "helper-home")
  await mkdir(spare, { recursive: true })
  // The fixture leased both homes as stopped helpers to write keys and the registry; running homes hold service leases.
  f.leaseA.release()
  f.leaseB.release()
  const serviceA = f.vault.lease(f.pathsA.home, holder("service"))
  const serviceB = f.vault.lease(f.pathsB.home, holder("service"))
  const helper = f.vault.lease(spare, holder("helper"))
  if ("type" in serviceA || "type" in serviceB || "type" in helper) throw new Error("Fixture lease is busy")
  f.leaseA = serviceA
  f.leaseB = serviceB
  const attachedA = f.vault.attach(f.referenceA, f.pathsA, serviceA, f.clock)
  const attachedB = f.vault.attach(f.referenceB, f.pathsB, serviceB, f.clock)
  if ("type" in attachedA || "type" in attachedB) throw new Error("Fixture attach is busy")
  const all: Homes = {
    f,
    helper,
    validity,
    a: start(f.a, attachedA, options.a ?? {}),
    b: start(f.b, attachedB, options.b ?? {}),
    close: async () => {
      for (const home of [all.a, all.b]) await run(Scope.close(home.scope, Exit.void))
      f.vault.close()
    },
  }
  return all
}

function start(who: Material, provider: InterlinkNetworkStore.Provider, options: HomeOptions): Home {
  const received: Home["received"] = []
  const queried: Home["queried"] = []
  const events: LocalPeerEvent[] = []
  const behaviour: Behaviour = {
    receive: () => Effect.succeed(observation(who.serviceID)),
    query: () => Effect.succeed(answer),
  }
  return revive({ material: who, provider, options, behaviour, received, queried, events })
}

/** A fresh application scope and transport over the same provider, K double and recorders: a restart of the home's service. */
export function revive(home: Omit<Home, "scope" | "transport">): Home {
  const scope = Scope.makeUnsafe()
  const transport = InterlinkNetworkTransport.make({
    provider: home.provider,
    scope,
    services: home.options.services ?? Context.empty(),
    settings: home.options.settings,
    controls: home.options.controls,
  })
  transport.registerHandlers({
    receive: (member, attempt, frozen) =>
      Effect.suspend(() => {
        home.received.push({ member, attempt, frozen })
        return home.behaviour.receive(member, attempt, frozen)
      }),
    query: (member, context, request) =>
      Effect.suspend(() => {
        home.queried.push({ member, context, request })
        return home.behaviour.query(member, context, request)
      }),
  })
  transport.subscribe((event) => home.events.push(event))
  return { ...home, scope, transport }
}

export const open = (home: Home) => run(home.transport.openDispatch(() => Effect.void))
export const stop = (home: Home) => run(Scope.close(home.scope, Exit.void))

/** Bounded by real time, not attempt counts: returns as soon as the condition holds. */
export async function until(condition: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = performance.now() + ms
  while (performance.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition never became true")
}

// ---- registry views and the helper-only changes a test makes (the helper lease is a spare folder, never a running home) ----
export function snapshot(h: Homes): Registry {
  const taken = h.f.vault.read()
  if ("type" in taken) throw new Error("Fixture read is busy")
  try {
    return structuredClone(taken.registry)
  } finally {
    taken.release()
  }
}

function mutate(h: Homes, update: (registry: Registry) => Registry) {
  const current = snapshot(h)
  const next = { ...update(current), generation: (BigInt(current.generation) + 1n).toString() }
  const published = h.f.vault.publish(h.helper, current.generation, next)
  if (published.type !== "published") throw new Error(`Fixture publication did not advance: ${published.type}`)
}

const profileOf = (h: Homes, registry: Registry) => registry.profiles[h.f.a.hostID] as Profile
const withProfile = (h: Homes, registry: Registry, profile: Profile): Registry => ({
  ...registry,
  profiles: { ...registry.profiles, [h.f.a.hostID]: profile },
})

/** The signed end of one home's grant, as a stopped helper would persist it. */
export function end(h: Homes, who: Material) {
  const record = revoke(h.f, who)
  mutate(h, (registry) => {
    const profile = profileOf(h, registry)
    return withProfile(h, registry, {
      ...profile,
      records: { ...profile.records, [record.id]: record },
      endRecordIDs: [...profile.endRecordIDs, record.id],
      issuedHashes: [...profile.issuedHashes, record.id],
    })
  })
}

/** A fresh grant for the SAME home key (a new GrantID, so a new admission) selected for that service. */
export async function reselect(h: Homes, who: Material) {
  const next = await material({
    enroll: h.f.a.enroll,
    home: who.home,
    grantID: "grt_" + "z".repeat(21) + "A",
    bindingID: "bnd_" + "y".repeat(21) + "A",
    homeLabel: "Fixture replacement",
    nonce: "s".repeat(21) + "A",
    validity: h.validity,
  })
  mutate(h, (registry) => {
    const profile = profileOf(h, registry)
    return {
      ...withProfile(h, registry, {
        ...profile,
        homeGrants: [...profile.homeGrants, next.grant.id],
        selected: { ...profile.selected, [next.serviceID]: next.data.grantID },
        records: { ...profile.records, [next.grant.id]: next.grant },
        certificates: {
          ...profile.certificates,
          [next.data.grantID]: Buffer.from(next.leaf.rawData).toString("base64url"),
        },
        issuedHashes: [...profile.issuedHashes, next.grant.id],
      }),
      bindings: { ...registry.bindings, [next.data.bindingID]: h.f.vault.bind(h.f.pathsB) },
    }
  })
  return next
}

/** Points the registered address of `who` at another listener (a stub peer), under a version above any real publication; equal versions with different bodies would be a conflict, so repeat callers pass a new one. */
export function point(h: Homes, who: Material, port: number, version = "50", issued = true) {
  const record = address(h.f, who, version, port)
  mutate(h, (registry) => {
    const profile = profileOf(h, registry)
    return withProfile(h, registry, {
      ...profile,
      records: { ...profile.records, [record.id]: record },
      addresses: { ...profile.addresses, [who.serviceID]: record.id },
      issuedHashes: issued ? [...profile.issuedHashes, record.id] : profile.issuedHashes,
    })
  })
}

/** What `viewer` currently knows of `peer`'s registered contact, read the way N reads it and released at once. */
export async function contact(viewer: Home, peer: Material, context: ContextID) {
  const taken = await run(viewer.provider.validity(peer.serviceID, context))
  if ("type" in taken) throw new Error("Fixture validity is busy")
  try {
    return { ...structuredClone(taken.registeredContact), value: taken.value }
  } finally {
    taken.release()
  }
}
export const portOf = (endpoint: string) => Number(new URL(endpoint).port)

// ---- raw TCP and TLS ----
export const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect(port, "127.0.0.1")
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })

/** A TCP connection that never speaks: a handshake that stays pending. */
export const stall = (port: number) =>
  new Promise<net.Socket>((resolve) => {
    const socket = net.connect(port, "127.0.0.1")
    socket.on("error", () => {})
    socket.once("connect", () => resolve(socket))
  })

export const closed = (socket: net.Socket, ms = 5_000) =>
  new Promise<boolean>((resolve) => {
    if (socket.destroyed) return resolve(true)
    const timer = setTimeout(() => resolve(false), ms)
    socket.once("close", () => {
      clearTimeout(timer)
      resolve(true)
    })
  })

/** The HTTP status a hostile TLS client obtains, or undefined when the handshake or the channel is refused. */
export const probe = (port: number, trust: string, credentials?: Credentials, extra: tls.ConnectionOptions = {}) =>
  new Promise<number | undefined>((resolve) => {
    const socket = tls.connect({ host: "127.0.0.1", port, ca: trust, ...credentials, ...strict, ...extra })
    socket.on("error", () => resolve(undefined))
    socket.once("close", () => resolve(undefined))
    socket.once("secureConnect", () => {
      const session = http2.connect(`https://127.0.0.1:${port}`, { createConnection: () => socket })
      session.on("error", () => resolve(undefined))
      const stream = session.request({ ":method": "POST", ":path": "/peer/v1/hello" }, { endStream: true })
      stream.on("response", (headers) => {
        resolve(headers[":status"])
        socket.destroy()
      })
      stream.on("error", () => resolve(undefined))
      stream.resume()
    })
  })

/** A client holding one session: every request on it is a request on a REUSED connection. */
export async function client(port: number, trust: string, credentials: Credentials) {
  const socket = tls.connect({ host: "127.0.0.1", port, ca: trust, ...credentials, ...strict })
  socket.on("error", () => {})
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve())
    socket.once("close", () => reject(new Error("The fixture client was refused")))
  })
  const session = http2.connect(`https://127.0.0.1:${port}`, { createConnection: () => socket })
  session.on("error", () => {})
  const begin = (method: string, path: string, headers: Record<string, string> = {}, endStream = false) =>
    session.request({ ":method": method, ":path": path, ...headers }, { endStream })
  return {
    begin,
    request: (method: string, path: string, body?: Uint8Array, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: Buffer; continued: boolean }>((resolve, reject) => {
        const stream = begin(method, path, headers, body === undefined)
        const chunks: Buffer[] = []
        let status = 0
        let continued = false
        stream.on("response", (response) => {
          status = response[":status"] ?? 0
        })
        stream.on("data", (chunk: Buffer) => chunks.push(chunk))
        stream.once("end", () => resolve({ status, body: Buffer.concat(chunks), continued }))
        stream.once("close", () => reject(new Error("Fixture response closed without an answer")))
        // A server that answers early may reset the unread rest of a large body; a late error must not go unhandled.
        stream.on("error", reject)
        stream.once("continue", () => {
          continued = true
          if (body !== undefined && headers.expect === "100-continue") stream.end(body)
        })
        if (body !== undefined && headers.expect !== "100-continue") stream.end(body)
      }),
    close: () => {
      session.destroy()
      socket.destroy()
    },
  }
}

// ---- frames a hostile or confused peer might send ----
export function helloFrame(h: Homes, from: Material, to: Material): Uint8Array {
  return InterlinkNetworkCodec.encode(InterlinkNetworkProtocol.Hello, {
    format: 1,
    requestID: id(),
    context: h.f.context,
    from: from.serviceID,
    to: to.serviceID,
    body: InterlinkNetworkProtocol.hello(id(), id()),
  })
}

/** A well-formed deliver frame whose sender, receiver and host are whatever the test names. */
export function deliverFrame(h: Homes, input: { from: Material; to: Material; hostID?: string }): Uint8Array {
  const hostID = input.hostID ?? h.f.a.hostID
  const context: ContextID = `host:${hostID}`
  const frozen = InterlinkNetworkCodec.freezeItem(message(hostID, input.from, input.to))
  const attempt: Attempt = {
    context,
    originServiceID: input.from.serviceID,
    destinationServiceID: input.to.serviceID,
    itemID: frozen.item.id,
    digest: frozen.digest,
    claim: "1",
    binding: pair(h),
  }
  return InterlinkNetworkCodec.encode(InterlinkNetworkCodec.DeliverBody, {
    format: 1,
    requestID: id(),
    context,
    from: input.from.serviceID,
    to: input.to.serviceID,
    body: { offers: [{ attempt, frozen }] },
  })
}

// ---- a peer that holds the real home's credentials and answers wrongly ----
export interface Tamper {
  readonly hello?: (frame: Frame<Hello>) => Frame<Hello>
  readonly deliver?: (frame: Frame<DeliverAnswer>) => Frame<DeliverAnswer>
}

/** Listens with `who`'s own credentials. Hello is answered correctly unless `tamper` changes it; `delivered` counts item requests that reached the body. */
export async function stub(who: Material, trustedBy: Material, tamper: Tamper = {}) {
  let delivered = 0
  const serve = (request: http2.Http2ServerRequest, response: http2.Http2ServerResponse) => {
    const chunks: Buffer[] = []
    request.on("error", () => {})
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.once("end", () => {
      const bytes = Buffer.concat(chunks)
      // A gated caller may close without sending DATA. Do not count or decode an empty exchange.
      if (bytes.byteLength === 0) return
      const respond = (body: Uint8Array) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(Buffer.from(body))
      }
      if (request.url === "/peer/v1/hello") {
        const asked = InterlinkNetworkCodec.decode(InterlinkNetworkProtocol.Hello, bytes)
        const frame: Frame<Hello> = {
          format: 1,
          requestID: asked.requestID,
          context: asked.context,
          from: asked.to,
          to: asked.from,
          body: InterlinkNetworkProtocol.hello(id(), asked.body.nonce),
        }
        return respond(InterlinkNetworkCodec.encode(InterlinkNetworkProtocol.Hello, tamper.hello?.(frame) ?? frame))
      }
      delivered++
      const asked = InterlinkNetworkCodec.decodeLocalRequest("deliver", bytes)
      const frame: Frame<DeliverAnswer> = {
        format: 1,
        requestID: asked.requestID,
        context: asked.context,
        from: asked.to,
        to: asked.from,
        body: {
          type: "replies",
          replies: [{ attempt: asked.body.offers[0].attempt, observation: observation(who.serviceID) }],
        },
      }
      respond(InterlinkNetworkCodec.encode(InterlinkNetworkCodec.DeliverAnswer, tamper.deliver?.(frame) ?? frame))
    })
  }
  const server = http2.createSecureServer({
    ...credentialsOf(who),
    ca: authority(trustedBy),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    sigalgs: "ed25519",
    ALPNProtocols: ["h2"],
  })
  server.on("request", serve)
  server.on("checkContinue", (request, response) => {
    response.writeContinue()
    serve(request, response)
  })
  server.on("sessionError", () => {})
  server.on("session", (session) => session.on("error", () => {}))
  const sockets = new Set<net.Socket>()
  server.on("connection", (socket: net.Socket) => {
    socket.on("error", () => {})
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const info = server.address()
  if (typeof info !== "object" || info === null) throw new Error("The fixture stub has no address")
  return {
    port: info.port,
    delivered: () => delivered,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const socket of sockets) socket.destroy()
      }),
  }
}
