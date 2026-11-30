// ACF: CP-ocp-114 (N-06: the in-process same-host peer transport). No K decision or receipt logic.
export * as InterlinkNetworkTransport from "./transport.js"

import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node"
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Option, Scope, Stream } from "effect"
import type { Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { randomBytes, X509Certificate } from "node:crypto"
import http2 from "node:http2"
import type { ClientHttp2Session, Http2SecureServer, ServerHttp2Session } from "node:http2"
import type { Socket } from "node:net"
import tls from "node:tls"
import type { TLSSocket } from "node:tls"
import { InterlinkNetworkCodec } from "./codec.js"
import { InterlinkNetworkIdentity } from "./identity.js"
import { InterlinkNetworkProtocol } from "./protocol.js"
import { InterlinkNetworkSettings } from "./settings.js"
import { InterlinkNetworkStore } from "./store.js"
import { InterlinkNetworkText } from "./text.js"
import type {
  Attempt,
  AuthenticatedMember,
  Binding,
  ContextID,
  DispatchOpenResult,
  DispatchState,
  Frame,
  FrozenItem,
  ItemReply,
  LocalPeerEvent,
  NonEmpty,
  NotSent,
  Offer,
  PeerSetupCause,
  PeerSetupFailure,
  PositiveDecimal,
  QueryObservation,
  QueryPeerObservation,
  QueryRequest,
  ReceiverObservation,
  RegisteredContact,
  Revision,
  ServiceID,
  TransportObservation,
  Unknown,
  Validity,
} from "./contract.js"

/** K's two local entry points. N calls them only after framing and authentication, and never decides content, receipts or reservations. */
export interface Handlers {
  readonly receive: (
    member: AuthenticatedMember,
    attempt: Attempt,
    frozen: FrozenItem,
  ) => Effect.Effect<ReceiverObservation>
  readonly query: (
    member: AuthenticatedMember,
    context: ContextID,
    request: QueryRequest,
  ) => Effect.Effect<QueryPeerObservation>
}

/** N-T-SEAMS: explicit constructor cuts, default inert; never reachable from configuration, environment, HTTP or tools. */
export interface Controls {
  /** Before the listener is created; a failure is a listener setup failure. */
  readonly beforeBind?: () => Effect.Effect<void, Error>
  /** Before the signed address is published; a failure is an address setup failure. */
  readonly beforePublish?: () => Effect.Effect<void, Error>
  /** Synchronously after the open state is written; a test may close the actual owned listener here or later. */
  readonly afterOpen?: (server: Http2SecureServer) => void
  /** After the guard-free K publish, before N completes open. */
  readonly beforeOpen?: () => Effect.Effect<void, Error>
  /** On the dialer, after hello and before the fresh post-hello registry read. */
  readonly afterHello?: () => Effect.Effect<void>
}

export interface Config {
  readonly provider: InterlinkNetworkStore.Provider
  /** The application scope: the listener's child scope and every K fiber are owned by it, never by a request or the listener. */
  readonly scope: Scope.Scope
  /** Application services (the Clock included), captured by the caller. K fibers run on exactly these, never on a request's context. */
  readonly services: Context.Context<never>
  readonly settings?: Partial<InterlinkNetworkSettings.Settings>
  readonly controls?: Controls
}

type Route = "hello" | "deliver" | "query"
type Ready = Extract<ReturnType<InterlinkNetworkStore.Provider["credentials"]>, { type: "ready" }>
type Keys = ReturnType<typeof tlsMaterial>
type Launch = <A>(work: Effect.Effect<A>) => Fiber.Fiber<A> | undefined
type Sample =
  | { readonly type: "busy" }
  | {
      readonly type: "sample"
      readonly value: Validity
      readonly viewRevision: Revision
      readonly contact: RegisteredContact
    }
type Secure = Pick<
  TLSSocket,
  | "authorized"
  | "alpnProtocol"
  | "remoteAddress"
  | "localAddress"
  | "getProtocol"
  | "getPeerCertificate"
  | "isSessionReused"
>
interface Trust {
  readonly enroll: Uint8Array
  readonly anchor: InterlinkNetworkIdentity.PublicKey
}
interface Owned {
  readonly destroy: () => void
}
interface Received {
  readonly status: number
  readonly body: Uint8Array
}
interface Listener {
  readonly scope: Scope.Closeable
  readonly connections: Set<Socket>
  readonly pending: Map<Socket, ReturnType<typeof setTimeout>>
  armed: boolean
  closing: boolean
}

const LOOPBACK = InterlinkNetworkCodec.LOCAL_BIND_HOST
const PROFILE = InterlinkNetworkCodec.LOCAL_PROFILE
const MAX_FRAME = InterlinkNetworkCodec.MAX_FRAME_BYTES
const noop = () => {}
const routes = new Map<string, Route>([
  ["/peer/v1/hello", "hello"],
  ["/peer/v1/deliver", "deliver"],
  ["/peer/v1/query", "query"],
])
// Connection-local and strict on BOTH contexts: explicit pinned CA, TLS 1.3 only, ALPN h2, Ed25519 signatures, no CA exception.
const strict = {
  minVersion: "TLSv1.3",
  maxVersion: "TLSv1.3",
  sigalgs: "ed25519",
  ALPNProtocols: ["h2"],
  rejectUnauthorized: true,
} as const
// CP-ocp-114 §2.10 templates, from N's single renderer. The typed cause, never this prose, decides anything.
const text = {
  off: InterlinkNetworkText.off.listener,
  busy: InterlinkNetworkText.off["store-busy"],
  identity: InterlinkNetworkText.off.identity,
  mismatch: InterlinkNetworkText.off["home-mismatch"],
  attach: InterlinkNetworkText.off.attach,
  inactive: InterlinkNetworkText.off["not-active"],
  unknown: InterlinkNetworkText.unknown,
  transport: InterlinkNetworkText.transport,
  changed: InterlinkNetworkText.changed,
}
const quiet = { "cache-control": "no-store" }
const later = { ...quiet, "retry-after": "1" }
const lost: Unknown = { type: "unknown", observation: text.unknown }

/** Admission and idempotent release for one direction; accepted work may outlive its exchange. */
function permits(limit: number) {
  let occupied = 0
  return () => {
    if (occupied >= limit) return undefined
    occupied++
    let released = false
    return () => {
      if (released) return
      released = true
      occupied--
    }
  }
}

const id = () => randomBytes(16).toString("base64url")
const flip = (frame: Frame<unknown>) => ({
  requestID: frame.requestID,
  context: frame.context,
  from: frame.to,
  to: frame.from,
})

function parse<A>(read: () => A): A | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** The TLS API takes PEM text, not a crypto.KeyObject: the key and chain are adapted in memory only. The PEM string and the native context copy are not clearable from JS; no zeroization is claimed. */
const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${(
    Buffer.from(der)
      .toString("base64")
      .match(/.{1,64}/g) ?? []
  ).join("\n")}\n-----END ${label}-----\n`

function tlsMaterial(ready: Ready) {
  const der = ready.key.export({ format: "der", type: "pkcs8" })
  try {
    return {
      key: pem("PRIVATE KEY", der),
      cert: pem("CERTIFICATE", ready.chain[0]),
      ca: pem("CERTIFICATE", ready.chain[1]),
    }
  } finally {
    der.fill(0)
  }
}

const reply = (status: number, body?: Uint8Array, headers: Record<string, string> = quiet) =>
  body === undefined
    ? HttpServerResponse.empty({ status, headers })
    : HttpServerResponse.uint8Array(body, { status, headers, contentType: "application/json" })

/**
 * A reconcile answer is paged to this reply's frame: whole results in order while they fit, the rest left in
 * `remaining`, the contract's continuation, so several returns that each fit never overflow one frame together.
 * Any other answer passes unchanged. Undefined when the answer does not correlate with its request.
 */
function framed(request: Frame<QueryRequest>, observation: QueryPeerObservation): QueryPeerObservation | undefined {
  if (request.body.kind !== "reconcile" || observation.type !== "answer" || observation.answer.kind !== "reconcile")
    return observation
  const { tasks, at } = observation.answer
  const reconcile = request.body
  return parse(() => ({
    type: "answer" as const,
    answer: InterlinkNetworkCodec.reconcilePage({
      request: reconcile,
      results: tasks,
      at,
      frame: { format: 1, ...flip(request) },
    }),
  }))
}

function replyFrame<S extends Schema.Codec<unknown>>(schema: S, request: Frame<unknown>, body: S["Type"]) {
  const bytes = parse(() => InterlinkNetworkCodec.encode(schema, { format: 1, ...flip(request), body }))
  return bytes === undefined ? reply(500) : reply(200, bytes)
}

/** Bounds the stream BEFORE buffering: a declared oversize length is refused unread, and the running total stops the read. */
const readFrame = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend((): Effect.Effect<Uint8Array | "large" | undefined> => {
    if (Number(request.headers["content-length"]) > MAX_FRAME) return Effect.succeed("large" as const)
    const chunks: Uint8Array[] = []
    let total = 0
    return request.stream.pipe(
      Stream.runForEachArray((batch) => {
        const size = batch.reduce((sum, chunk) => sum + chunk.byteLength, 0)
        if (total + size > MAX_FRAME) return Effect.fail("large" as const)
        total += size
        for (const chunk of batch) chunks.push(chunk)
        return Effect.void
      }),
      Effect.map((): Uint8Array | "large" => Buffer.concat(chunks)),
      Effect.catch((error) => Effect.succeed(error === "large" ? ("large" as const) : undefined)),
    )
  })

const within = <A>(effect: Effect.Effect<A>, ms: number): Effect.Effect<A | undefined> =>
  effect.pipe(Effect.timeoutOption(Duration.millis(Math.max(0, ms))), Effect.map(Option.getOrUndefined))

/** One fresh TLS connection per attempt (no pool). Registered in `owned` synchronously so every exit closes it. */
const link = (port: number, keys: Keys, owned: Owned[]) =>
  Effect.callback<TLSSocket | undefined>((resume) => {
    // No servername: the peer is identified by its pinned key and ServiceID, never by name, address or SNI.
    const socket = tls.connect({ host: LOOPBACK, port, ...keys, ...strict, checkServerIdentity: () => undefined })
    owned.push(socket)
    socket.on("error", noop)
    let settled = false
    const settle = (value: TLSSocket | undefined) => {
      if (settled) return
      settled = true
      resume(Effect.succeed(value))
    }
    socket.once("secureConnect", () => settle(socket))
    socket.once("close", () => settle(undefined))
    return Effect.sync(() => socket.destroy())
  })

/**
 * One HTTP/2 POST. A gated request carries Expect: 100-continue and writes its body only when the receiver
 * has authenticated the request and asked for it (or never). `progress.sent` records whether any body byte
 * could have left, which separates notSent from unknown.
 */
const post = (
  session: ClientHttp2Session,
  path: string,
  body: Uint8Array,
  gated: boolean,
  progress: { sent: boolean },
  maySend: () => boolean,
) =>
  Effect.callback<Received | undefined>((resume) => {
    const chunks: Uint8Array[] = []
    let total = 0
    let status = 0
    let settled = false
    const stream = session.request(
      {
        ":method": "POST",
        ":path": path,
        "content-type": "application/json",
        ...(gated ? { expect: "100-continue" } : {}),
      },
      { endStream: false },
    )
    const settle = (value: Received | undefined) => {
      if (settled) return
      settled = true
      resume(Effect.succeed(value))
    }
    const send = () => {
      if (settled || !maySend()) {
        stream.close()
        settle(undefined)
        return
      }
      try {
        progress.sent = true
        stream.end(body)
      } catch {
        settle(undefined)
      }
    }
    if (gated) stream.once("continue", send)
    else send()
    stream.on("response", (headers) => {
      status = headers[":status"] ?? 0
    })
    stream.on("data", (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_FRAME) {
        stream.close()
        settle(undefined)
        return
      }
      chunks.push(chunk)
    })
    stream.once("end", () => settle({ status, body: Buffer.concat(chunks) }))
    stream.once("error", () => settle(undefined))
    stream.once("close", () => settle(undefined))
    return Effect.sync(() => stream.close())
  })

export function make(config: Config) {
  const settings = InterlinkNetworkSettings.make(config.settings)
  const provider = config.provider
  const controls = config.controls ?? {}
  const own = provider.fact.own
  const clock = Context.get(config.services, Clock.Clock)
  const bootID = id()
  const sinks = new Set<(event: LocalPeerEvent) => void>()
  let state: DispatchState = { type: "closed" }
  let handlers: Handlers | undefined
  let opening: Deferred.Deferred<void> | undefined
  let opened = false
  let listener: Listener | undefined
  let connecting = 0
  const holdInbound = permits(settings.inboundRequests)
  const holdOutbound = permits(settings.outboundRequests)
  // Hints only, never read for authorization; the existing K worker rereads after a missed hint.
  const hints = new Map<ServiceID, { revision: bigint; validity: string; contact: string }>()
  const heard = new Map<ServiceID, string>()

  const wall = () => clock.currentTimeMillisUnsafe()
  const since = (started: bigint) => Number((clock.monotonicTimeNanosUnsafe() - started) / 1_000_000n)
  const failure = (cause: PeerSetupCause, observation: string): PeerSetupFailure => ({
    cause,
    observation,
    since: wall(),
  })
  const live = () => state.type === "opening"
  const applicationClosed = () => config.scope.state._tag === "Closed"
  const current = (): DispatchOpenResult =>
    state.type === "open"
      ? { type: "open" }
      : { type: "off", failure: state.type === "off" ? { ...state.failure } : failure("not-active", text.inactive) }
  const frameTo = <A>(to: ServiceID, body: A): Frame<A> => ({
    format: 1,
    requestID: id(),
    context: own.context,
    from: own.serviceID,
    to,
    body,
  })
  const notSent = (cause: NotSent["cause"]): NotSent => ({
    type: "notSent",
    cause,
    observation: cause === "transport" ? text.transport : text.changed,
  })

  /** Setup faults keep their typed cause; a fault is never retried, and the visible generation of an unconfirmed publication is reported, not assumed. */
  const fault = (error: unknown): PeerSetupFailure => {
    if (error instanceof InterlinkNetworkStore.PublicationUnconfirmed)
      return failure("publication", `${text.off} Visible registry generation: ${error.visibleGeneration ?? "unknown"}.`)
    if (error instanceof InterlinkNetworkStore.StoreError)
      return failure(
        error.cause,
        error.cause === "home-mismatch" ? text.mismatch : error.cause === "attach" ? text.attach : text.identity,
      )
    return failure("address", text.off)
  }

  const emit = (event: LocalPeerEvent) => {
    for (const sink of [...sinks]) {
      try {
        sink(event)
      } catch {
        // A sink fault never escapes the fatal path.
      }
    }
  }

  /** Application-owned cleanup of the listener's child scope: a fatal path must not depend on a request, the listener or K. */
  const retire = (resources: Listener) => {
    const fiber = Effect.runForkWith(config.services)(Scope.close(resources.scope, Exit.void))
    Fiber.runIn(fiber, config.scope)
  }

  /** The permanent fatal listener path, including the open-result/linked handoff. */
  const fatal = (resources: Listener, value: PeerSetupFailure) => {
    if (resources.closing || state.type === "off") return
    state = { type: "off", failure: value }
    if (opened) emit({ type: "dispatch-off", failure: { ...value } })
    retire(resources)
  }

  /** The listener scope's own finalizer: intentional shutdown is cleanup, not a fatal loss, so no event follows. */
  const closeListener = (resources: Listener) => {
    resources.closing = true
    for (const timer of resources.pending.values()) clearTimeout(timer)
    resources.pending.clear()
    for (const socket of resources.connections) socket.destroy()
    resources.connections.clear()
    if (state.type !== "off") state = { type: "off", failure: failure("shutdown", text.inactive) }
    if (listener === resources) listener = undefined
  }

  const abandon = (value: PeerSetupFailure): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (state.type === "opening") state = { type: "off", failure: value }
      const resources = listener
      if (resources === undefined) return Effect.void
      // An interrupted bind may not have installed the socket finalizer yet.
      closeListener(resources)
      return Scope.close(resources.scope, Exit.void)
    })

  /** Bun supplies the same accepted socket at connection and the TLS terminal events. No header or TLS-version guess counts as readiness. */
  const observe = (server: Http2SecureServer, resources: Listener) => {
    const settle = (socket: Socket) => {
      const timer = resources.pending.get(socket)
      if (timer === undefined) return
      clearTimeout(timer)
      resources.pending.delete(socket)
    }
    server.on("connection", (socket: Socket) => {
      socket.on("error", noop)
      if (resources.closing || resources.pending.size >= settings.inboundHandshakes) {
        socket.destroy()
        return
      }
      resources.connections.add(socket)
      socket.once("close", () => {
        resources.connections.delete(socket)
        settle(socket)
      })
      // Real timer, independent of Effect waits: the native handshakeTimeout is the first line, this the counted backstop.
      const timer = setTimeout(() => socket.destroy(), settings.handshakeMs)
      timer.unref()
      resources.pending.set(socket, timer)
    })
    server.on("secureConnection", (socket: TLSSocket) => {
      socket.on("error", noop)
      settle(socket)
    })
    server.on("tlsClientError", (_error: Error, socket?: TLSSocket) => {
      if (socket) settle(socket)
    })
    server.on("unknownProtocol", (socket: Socket) => socket.destroy())
    server.on("stream", (stream) => stream.on("error", noop))
    server.on("sessionError", noop)
    server.on("session", (session: ServerHttp2Session) => {
      session.on("error", noop)
    })
    server.on("error", () => {
      // An accept error while the listener is still up is not proof that dispatch was lost.
      if (resources.armed && !server.listening) fatal(resources, failure("listener", text.off))
    })
    server.on("close", () => {
      if (resources.armed) fatal(resources, failure("listener", text.off))
    })
  }

  /**
   * The peer's identity from the ACTUAL socket and certificate, every time: same-host loopback, TLS 1.3, h2, pinned
   * local enroll anchor, this HostID, the application clock's now. A request's socket may be a proxy that answers
   * only property reads, so this reads properties and never uses `in` or instanceof.
   */
  const identify = (socket: Socket, trust: Trust, expected?: ServiceID): ServiceID | undefined => {
    const view: Partial<Secure> = socket
    if (
      view.authorized !== true ||
      view.getProtocol?.() !== "TLSv1.3" ||
      view.isSessionReused?.() !== false ||
      view.alpnProtocol !== "h2" ||
      view.remoteAddress !== LOOPBACK ||
      view.localAddress !== LOOPBACK
    )
      return undefined
    const raw = view.getPeerCertificate?.(true)?.raw
    if (raw === undefined || raw.byteLength === 0) return undefined
    const proven = parse(() =>
      InterlinkNetworkIdentity.verifyLocalCertificate({
        profile: PROFILE,
        chain: [raw, trust.enroll],
        pinnedAnchor: trust.anchor,
        expectedServiceID: expected,
        now: wall(),
      }),
    )
    return proven !== undefined && proven.hostID === own.hostID ? proven.serviceID : undefined
  }

  /** One fresh current registry read of the peer. The guard is released inside the same synchronous step; nothing waits or calls K holding it. */
  const sample = (service: ServiceID): Effect.Effect<Sample> =>
    Effect.acquireUseRelease(
      provider.validity(service, own.context),
      (taken): Effect.Effect<Sample> =>
        Effect.sync(
          (): Sample =>
            "type" in taken
              ? { type: "busy" }
              : {
                  type: "sample",
                  value: taken.value,
                  viewRevision: taken.viewRevision,
                  contact: structuredClone(taken.registeredContact),
                },
        ),
      (taken) =>
        Effect.sync(() => {
          if (!("type" in taken)) taken.release()
        }),
    ).pipe(
      Effect.tap((sample) =>
        Effect.sync(() => {
          if (sample.type === "busy" || service === own.serviceID || sinks.size === 0) return
          const revision = BigInt(sample.viewRevision)
          const previous = hints.get(service)
          if (previous !== undefined && previous.revision > revision) return
          const value = sample.value
          const validity =
            value.type === "valid"
              ? JSON.stringify([value.type, value.admission, value.ownAdmission])
              : JSON.stringify(
                  value.type === "held"
                    ? [value.type, value.evidence.reason, value.evidence.affectedAdmissionIDs, value.evidence.recordIDs]
                    : [value.type, value.evidence.affectedAdmissionIDs, value.evidence.endRecordIDs],
                )
          const contact = JSON.stringify(sample.contact)
          hints.set(service, { revision, validity, contact })
          if (previous?.validity !== validity && (previous !== undefined || value.type !== "valid"))
            emit({
              type: "membership-changed",
              serviceID: service,
              context: own.context,
              value: structuredClone(value),
            })
          if (previous !== undefined && previous.contact !== contact)
            emit({ type: "address-changed", serviceID: service, context: own.context })
        }),
      ),
    )

  /** The seven-field value copy, frozen before any K wait. Only this same-host loopback path can write the local profile. */
  const memberOf = (
    peer: ServiceID,
    value: Extract<Validity, { type: "valid" }>,
    viewRevision: Revision,
  ): AuthenticatedMember => {
    const member: AuthenticatedMember = {
      hostID: own.hostID,
      serviceID: peer,
      profile: "local-1a-v1",
      contextID: own.context,
      admission: value.admission,
      ownAdmission: value.ownAdmission,
      viewRevision,
    }
    return Object.freeze(member)
  }

  /** The receiver. Authentication, the current registry read and the size bound all happen before K can be called; K then runs on an application-owned fiber. */
  const answer = (
    route: Route,
    request: HttpServerRequest.HttpServerRequest,
    registered: Handlers,
    trust: Trust,
    launch: Launch,
  ) =>
    Effect.gen(function* () {
      const message = NodeHttpServerRequest.toIncomingMessage(request)
      if (message.httpVersionMajor !== 2) return reply(403)
      const peer = identify(message.socket, trust)
      if (peer === undefined) return reply(403)
      const sampled = yield* sample(peer)
      if (sampled.type === "busy") return reply(503, undefined, later)
      if (sampled.value.type !== "valid") return reply(403)
      const member = memberOf(peer, sampled.value, sampled.viewRevision)
      const bytes = yield* readFrame(request)
      if (bytes === "large") return reply(413)
      if (bytes === undefined) return reply(400)
      if (route === "hello") {
        const frame = parse(() => InterlinkNetworkCodec.decode(InterlinkNetworkProtocol.Hello, bytes))
        if (frame === undefined) return reply(400)
        if (frame.from !== peer || frame.to !== own.serviceID || frame.context !== own.context) return reply(403)
        // The receiver has no expected nonce: the dialer's own is echoed below and the dialer checks it.
        if (parse(() => InterlinkNetworkProtocol.acceptHello(frame.body, undefined)) === undefined) return reply(400)
        return replyFrame(
          InterlinkNetworkProtocol.Hello,
          frame,
          InterlinkNetworkProtocol.hello(bootID, frame.body.nonce),
        )
      }
      if (route === "deliver") {
        const frame = parse(() => InterlinkNetworkCodec.decodeLocalRequest("deliver", bytes))
        if (frame === undefined) return reply(400)
        if (frame.from !== peer || frame.to !== own.serviceID || frame.context !== own.context) return reply(403)
        const [first, ...rest] = frame.body.offers
        const receive = (offer: Offer) =>
          registered
            .receive(member, offer.attempt, offer.frozen)
            .pipe(Effect.map((observation): ItemReply => ({ attempt: offer.attempt, observation })))
        const fiber = launch(
          Effect.gen(function* () {
            const head = yield* receive(first)
            const tail = yield* Effect.forEach(rest, receive)
            const replies: NonEmpty<ItemReply> = [head, ...tail]
            return replies
          }),
        )
        if (fiber === undefined) return reply(503, undefined, later)
        // Waiting is interruptible, and interrupting the wait never interrupts K.
        const finished = yield* Fiber.await(fiber)
        if (Exit.isFailure(finished)) return reply(500)
        return replyFrame(InterlinkNetworkCodec.DeliverAnswer, frame, { type: "replies", replies: finished.value })
      }
      const frame = parse(() => InterlinkNetworkCodec.decodeLocalRequest("query", bytes))
      if (frame === undefined) return reply(400)
      if (frame.from !== peer || frame.to !== own.serviceID || frame.context !== own.context) return reply(403)
      const fiber = launch(Effect.suspend(() => registered.query(member, frame.context, frame.body)))
      if (fiber === undefined) return reply(503, undefined, later)
      const finished = yield* Fiber.await(fiber)
      if (Exit.isFailure(finished)) return reply(500)
      const observation = framed(frame, finished.value)
      if (observation === undefined) return reply(500)
      return replyFrame(InterlinkNetworkCodec.QueryPeerObservation, frame, observation)
    })

  /**
   * Request entry. Unknown paths and methods are not routed anywhere. The permit is held until K's fiber
   * ACTUALLY exits, even if the HTTP exchange is already gone: the adapter interrupts a request when its
   * response closes, which must never cancel committed native work.
   */
  const handle = (
    request: HttpServerRequest.HttpServerRequest,
    trust: Trust,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const source = NodeHttpServerRequest.toIncomingMessage(request)
        const route = source.method === "POST" ? routes.get(source.url ?? "") : undefined
        if (route === undefined) return Effect.succeed(reply(404))
        const registered = handlers
        const release = holdInbound()
        if (state.type !== "open" || registered === undefined || release === undefined) {
          release?.()
          return Effect.succeed(reply(503, undefined, later))
        }
        let kept = false
        const launch: Launch = (work) => {
          if (state.type !== "open" || handlers !== registered || applicationClosed()) return undefined
          // A fresh root fiber on the application's services, attached to the application scope. An observer, not
          // only an ensuring, so the permit is released on any exit, including one before the fiber's first tick.
          const fiber = Effect.runForkWith(config.services)(work)
          Fiber.runIn(fiber, config.scope)
          fiber.addObserver(release)
          kept = true
          return fiber
        }
        return restore(
          answer(route, request, registered, trust, launch).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(settings.attemptMs),
              orElse: () => Effect.succeed(reply(504)),
            }),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(reply(500)),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!kept) release()
            }),
          ),
        )
      }),
    )

  /** The listener, the signed address and K's single guard-free publication; any failure leaves native work on and links off. */
  const setup = (publish: () => Effect.Effect<void>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const faulted = (control: (() => Effect.Effect<void, Error>) | undefined) =>
        control === undefined
          ? Effect.succeed(false)
          : Effect.suspend(control).pipe(
              Effect.as(false),
              Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(true))),
            )
      if (handlers === undefined) return yield* abandon(failure("listener", text.off))
      if (applicationClosed()) return yield* abandon(failure("shutdown", text.inactive))
      const ready = provider.credentials()
      // N's renderer: the typed cause's template, with the store's own observation as its escaped detail.
      if (ready.type !== "ready")
        return yield* abandon({
          ...ready.failure,
          observation: InterlinkNetworkText.failure(ready.failure.cause, ready.failure.observation),
        })
      const trust = parse(
        (): Trust => ({
          enroll: ready.chain[1],
          anchor: InterlinkNetworkIdentity.key(new X509Certificate(ready.chain[1]).publicKey),
        }),
      )
      const keys = parse(() => tlsMaterial(ready))
      if (trust === undefined || keys === undefined) return yield* abandon(failure("identity", text.identity))
      if (yield* faulted(controls.beforeBind)) return yield* abandon(failure("listener", text.off))
      if (applicationClosed()) return yield* abandon(failure("shutdown", text.inactive))
      const resources: Listener = {
        scope: Scope.forkUnsafe(config.scope),
        connections: new Set(),
        pending: new Map(),
        armed: false,
        closing: false,
      }
      listener = resources
      const server = parse(() =>
        http2.createSecureServer({
          ...keys,
          ...strict,
          requestCert: true,
          allowHTTP1: false,
          handshakeTimeout: settings.handshakeMs,
        }),
      )
      if (server === undefined) return yield* abandon(failure("identity", text.identity))
      observe(server, resources)
      // Literal loopback and an OS-assigned port: neither is a setting.
      const bound = yield* NodeHttpServer.make(() => server, {
        host: LOOPBACK,
        port: 0,
        disablePreemptiveShutdown: true,
      }).pipe(Effect.provideService(Scope.Scope, resources.scope), Effect.exit)
      if (Exit.isFailure(bound)) {
        if (Exit.hasInterrupts(bound)) return yield* Effect.interrupt
        return yield* abandon(failure("listener", text.off))
      }
      yield* Scope.addFinalizer(
        resources.scope,
        Effect.sync(() => closeListener(resources)),
      )
      resources.armed = true
      const info = server.address()
      const port = typeof info === "object" && info !== null && info.address === LOOPBACK ? info.port : 0
      const endpoint = `https://${LOOPBACK}:${port}/peer/v1`
      if (parse(() => InterlinkNetworkCodec.localEndpoint(endpoint)) === undefined)
        return yield* abandon(failure("listener", text.off))
      yield* bound.value
        .serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest
            return yield* handle(request, trust)
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, resources.scope), Effect.provideContext(config.services))
      if (yield* faulted(controls.beforePublish)) return yield* abandon(failure("address", text.off))
      if (!live() || resources.closing || applicationClosed()) return
      const publication = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const cancel = new AbortController()
          const revoke = Effect.sync(() => cancel.abort())
          // Dispatch-off closes the listener, not the application. The caller can see off while a
          // native call is still blocked; only application shutdown must wait out its custody.
          yield* Scope.addFinalizer(resources.scope, revoke)
          yield* Scope.addFinalizer(config.scope, revoke.pipe(Effect.andThen(Effect.promise(provider.addressSettled))))
          if (cancel.signal.aborted) return { type: "fault" as const, failure: failure("shutdown", text.inactive) }
          const logContext = yield* Effect.context()
          const pending = provider
            .publishAddress(endpoint, bootID, {
              signal: cancel.signal,
              guardWaitMs: settings.registrySetupWaitMs,
              onSlow: (phase, durationMs) =>
                Effect.runSyncWith(logContext)(
                  Effect.logWarning("slow Interlink address publication", { phase, durationMs }),
                ),
            })
            .catch((error: unknown) => ({ type: "fault" as const, failure: fault(error) }))
          return yield* restore(Effect.promise(() => pending)).pipe(Effect.onInterrupt(() => revoke))
        }),
      )
      if (publication.type === "busy") return yield* abandon(failure("store-busy", text.busy))
      if (publication.type === "fault") return yield* abandon(publication.failure)
      if (!live()) return
      // Publishing only: no fresh work or signal is released here, and no guard is held.
      yield* Effect.suspend(publish).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : abandon(failure("publication", text.off)),
        ),
      )
      if (!live()) return
      if (yield* faulted(controls.beforeOpen)) return yield* abandon(failure("publication", text.off))
      if (!live()) return
      state = { type: "open" }
      opened = true
      controls.afterOpen?.(server)
    })

  const openDispatch = (publish: () => Effect.Effect<void>): Effect.Effect<DispatchOpenResult> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const flight = opening
        // A second caller joins the first. Every caller is answered from the CURRENT state, so a cached open never outlives an off.
        if (flight !== undefined) return restore(Deferred.await(flight)).pipe(Effect.map(current))
        const done = Deferred.makeUnsafe<void>()
        opening = done
        state = { type: "opening" }
        return restore(setup(publish)).pipe(
          // A defect in setup is a catchable setup failure (links off, native work on), never a defect into K; interruption propagates.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : abandon(failure("listener", text.off)),
          ),
          Effect.onExit(() =>
            (live() ? abandon(failure("shutdown", text.inactive)) : Effect.void).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  Deferred.doneUnsafe(done, Effect.void)
                }),
              ),
            ),
          ),
          Effect.map(current),
        )
      }),
    )

  const dispatchState = (): DispatchState =>
    state.type === "off" ? { type: "off", failure: { ...state.failure } } : { type: state.type }

  const registerHandlers = (value: Handlers): (() => void) => {
    if (handlers !== undefined) throw new Error("Peer handlers are already registered")
    handlers = value
    return () => {
      if (handlers === value) handlers = undefined
    }
  }

  /** Subscriptions belong to the application, not the listener: they survive off and dispatch-off. */
  const subscribe = (handler: (event: LocalPeerEvent) => void): (() => void) => {
    sinks.add(handler)
    return () => {
      sinks.delete(handler)
    }
  }

  /**
   * The dialer's shared path: credentials, the registered endpoint, a strictly validated TLS identity BEFORE the
   * socket reaches HTTP/2, a hello bound to this exchange, then a FRESH registry read. All of it inside one
   * attempt deadline (attemptMs, of which at most handshakeMs connects), not 5s plus 10s.
   */
  const dialog = <T>(
    context: ContextID,
    target: ServiceID,
    use: (dialogue: {
      readonly session: ClientHttp2Session
      readonly pair: { readonly admission: string; readonly ownAdmission: string }
      readonly capabilities: readonly string[]
      readonly progress: { sent: boolean }
      readonly maySend: () => boolean
    }) => Effect.Effect<T>,
    refuse: (cause: NotSent["cause"]) => T,
    unknown: T,
  ): Effect.Effect<T> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const started = clock.monotonicTimeNanosUnsafe()
        const left = () => settings.attemptMs - since(started)
        const maySend = () => state.type === "open" && !applicationClosed() && left() > 0
        if (context !== own.context || target === own.serviceID || !maySend())
          return Effect.succeed(refuse("transport"))
        const release = holdOutbound()
        if (release === undefined) return Effect.succeed(refuse("transport"))
        const progress = { sent: false }
        const incomplete = () => (progress.sent ? unknown : refuse("transport"))
        const owned: Owned[] = []
        const attempt = Effect.gen(function* () {
          const ready = provider.credentials()
          if (ready.type !== "ready") return refuse("transport")
          const pre = yield* sample(target)
          if (pre.type === "busy") return refuse("transport")
          if (pre.value.type !== "valid") return refuse(pre.value.type === "ended" ? "admission-changed" : "transport")
          const raw = pre.contact.endpoints.at(0)
          const endpoint = raw === undefined ? undefined : parse(() => InterlinkNetworkCodec.localEndpoint(raw))
          const trust = parse(
            (): Trust => ({
              enroll: ready.chain[1],
              anchor: InterlinkNetworkIdentity.key(new X509Certificate(ready.chain[1]).publicKey),
            }),
          )
          const keys = parse(() => tlsMaterial(ready))
          if (!maySend() || endpoint === undefined || trust === undefined || keys === undefined)
            return refuse("transport")
          const socket = yield* Effect.uninterruptibleMask((restoreConnect) =>
            Effect.suspend(() => {
              if (connecting >= settings.outboundHandshakes || !maySend()) return Effect.succeed(undefined)
              connecting++
              return restoreConnect(
                within(link(endpoint.port, keys, owned), Math.min(settings.handshakeMs, left())),
              ).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    connecting--
                  }),
                ),
              )
            }),
          )
          if (socket === undefined || identify(socket, trust, target) === undefined) {
            heard.delete(target)
            return refuse("transport")
          }
          const session = http2.connect(`https://${endpoint.hostname}:${endpoint.port}`, {
            createConnection: () => socket,
          })
          owned.push(session)
          session.on("error", noop)
          const nonce = id()
          const sent = frameTo(target, InterlinkNetworkProtocol.hello(bootID, nonce))
          const hello = parse(() => InterlinkNetworkCodec.encode(InterlinkNetworkProtocol.Hello, sent))
          if (hello === undefined) return refuse("transport")
          const greeted = yield* post(session, "/peer/v1/hello", hello, false, { sent: false }, maySend)
          // The answer must carry all four expected frame fields and OUR nonce, on this very channel.
          const accepted =
            greeted?.status === 200
              ? parse(() => {
                  const value = InterlinkNetworkCodec.decode(
                    InterlinkNetworkProtocol.Hello,
                    greeted.body,
                    flip(sent),
                  ).body
                  InterlinkNetworkProtocol.acceptHello(value, nonce)
                  return value
                })
              : undefined
          if (accepted === undefined) {
            heard.delete(target)
            return refuse("transport")
          }
          yield* controls.afterHello?.() ?? Effect.void
          // A fresh read AFTER hello, never a cached copy of the pre-connect one: this one decides whether any item byte may leave.
          const fresh = yield* sample(target)
          if (fresh.type === "busy") return refuse("transport")
          if (fresh.value.type !== "valid")
            return refuse(fresh.value.type === "ended" ? "admission-changed" : "transport")
          if (!maySend()) return refuse("transport")
          if (heard.get(target) !== accepted.bootID) {
            heard.set(target, accepted.bootID)
            emit({ type: "reachable", serviceID: target, context, bootID: accepted.bootID })
          }
          return yield* use({
            session,
            pair: { admission: fresh.value.admission, ownAdmission: fresh.value.ownAdmission },
            capabilities: accepted.capabilities,
            progress,
            // There is one item per connection, but a slow hello/Continue can cross certificate expiry.
            maySend: () => maySend() && identify(socket, trust, target) !== undefined,
          })
        })
        return restore(
          within(attempt, left()).pipe(
            Effect.map((value) => value ?? incomplete()),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(incomplete()),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              release()
              for (const resource of owned.reverse()) resource.destroy()
            }),
          ),
          Effect.provideService(Clock.Clock, clock),
        )
      }),
    )

  /**
   * Push one frozen item. Before any item byte the claimed pair must equal the FRESH current pair; a changed pair
   * is notSent/admission-changed and is never rebased. Once a byte may have left, a lost or unusable answer is
   * unknown, never notSent and never a refusal.
   */
  const deliver = (
    context: ContextID,
    target: ServiceID,
    frozen: FrozenItem,
    binding: Binding,
    claim: PositiveDecimal,
  ): Effect.Effect<TransportObservation> =>
    dialog<TransportObservation>(
      context,
      target,
      (dialogue) =>
        Effect.gen(function* () {
          if (dialogue.pair.admission !== binding.destination || dialogue.pair.ownAdmission !== binding.origin)
            return notSent("admission-changed")
          if (
            (frozen.item.kind === "start" && !dialogue.capabilities.includes(InterlinkNetworkProtocol.remoteStart)) ||
            (frozen.item.pairReset !== undefined &&
              !dialogue.capabilities.includes(InterlinkNetworkProtocol.pairReset)) ||
            frozen.item.kind === "warning" ||
            frozen.item.context !== context ||
            frozen.item.from.hostID !== own.hostID ||
            frozen.item.to.hostID !== own.hostID ||
            frozen.item.from.serviceID !== own.serviceID ||
            frozen.item.to.serviceID !== target
          )
            return notSent("transport")
          const attempt: Attempt = {
            context,
            originServiceID: own.serviceID,
            destinationServiceID: target,
            itemID: frozen.item.id,
            digest: frozen.digest,
            claim,
            binding,
          }
          const sent = frameTo(target, { offers: [{ attempt, frozen }] as NonEmpty<Offer> })
          const bytes = parse(() => InterlinkNetworkCodec.encode(InterlinkNetworkCodec.DeliverBody, sent))
          if (bytes === undefined) return notSent("transport")
          const response = yield* post(
            dialogue.session,
            "/peer/v1/deliver",
            bytes,
            true,
            dialogue.progress,
            dialogue.maySend,
          )
          if (!dialogue.progress.sent) return notSent("transport")
          if (response?.status !== 200) return lost
          const answered = parse(() =>
            InterlinkNetworkCodec.decode(InterlinkNetworkCodec.DeliverAnswer, response.body, flip(sent)),
          )
          if (answered === undefined) return lost
          if (answered.body.type === "unavailable") return answered.body.observation
          const [only] = answered.body.replies
          // One offer, one reply, and the whole Attempt echoed unchanged: nothing else is evidence about this item.
          return answered.body.replies.length === 1 &&
            InterlinkNetworkCodec.canonical(only.attempt) === InterlinkNetworkCodec.canonical(attempt)
            ? only.observation
            : lost
        }),
      notSent,
      lost,
    )

  /** A direct service-party query on the same checked channel. Nothing here is a K decision, a retry or an outbox. */
  const query = (context: ContextID, target: ServiceID, request: QueryRequest): Effect.Effect<QueryObservation> =>
    dialog<QueryObservation>(
      context,
      target,
      (dialogue) =>
        Effect.gen(function* () {
          const sent = frameTo(target, request)
          const bytes = parse(() => InterlinkNetworkCodec.encode(InterlinkNetworkCodec.QueryRequest, sent))
          if (bytes === undefined) return notSent("transport")
          const response = yield* post(
            dialogue.session,
            "/peer/v1/query",
            bytes,
            true,
            dialogue.progress,
            dialogue.maySend,
          )
          if (!dialogue.progress.sent) return notSent("transport")
          if (response?.status !== 200) return lost
          const observation = parse(() =>
            InterlinkNetworkCodec.correlateQuery(
              request,
              InterlinkNetworkCodec.decode(InterlinkNetworkCodec.QueryPeerObservation, response.body, flip(sent)).body,
            ),
          )
          return observation ?? lost
        }),
      notSent,
      lost,
    )

  return {
    /** Total attempt time from its start, of which at most handshakeMs may connect. Not 5s plus 10s. */
    attemptDeadline: settings.attemptMs,
    ownServiceID: () => own.serviceID,
    registerHandlers,
    openDispatch,
    dispatchState,
    subscribe,
    deliver,
    query,
    // Same references as the provider's: the descriptive view and the current read are N-02's, not copied here.
    validity: provider.validity,
    labelSnapshot: provider.labelSnapshot,
    resolve: provider.resolve,
  }
}

export type Transport = ReturnType<typeof make>
