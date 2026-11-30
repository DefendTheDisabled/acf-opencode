import { Clock, Effect, FileSystem, Option, Schedule, Schema } from "effect"
import type { DiscoverOptions, EnsureOptions, StopOptions } from "../service.js"
import { contenderPool, spawnServiceContender } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import { listeners, running } from "../service-owner.js"
import {
  busyError,
  decide,
  fallback,
  foreignPortError,
  headers,
  isUninterruptibleDiskSleep,
  knownRefusal,
  lingering,
  probeResult,
  refuse,
  same,
  serviceAddress,
  unconfirmed,
  unreadableError,
  unresponsiveOwner,
  unverifiedError,
  type LocalService,
} from "../service-probe.js"

export * from "../service.js"
export { headers, knownRefusal, refuse }
/** Contents of the local service registration file. */
export type Info = typeof Info.Type

// Find, start, and stop the local opencode background service.
//
// The service daemon advertises itself through a registration file in the
// user's state directory: url, pid, version, and the private password, with
// 0600 permissions. That file is the complete discovery contract — reading it
// is all a client needs to connect. The daemon's own configuration (port,
// persisted password) is CLI-owned and never read here.

// Read-only lookup: registration file plus health check and version gate.
// Never spawns; escalation to ensure() is the caller's policy.
/** Discover a healthy, compatible local service without starting one. */
export const discover = Effect.fn("service.discover")(function* (options: DiscoverOptions = {}) {
  const found = (yield* registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
})

/** Recognize an authenticated compatible service bound to an expected URL, including while it starts or fails. */
export const incumbent = Effect.fn("service.incumbent")(function* (
  options: DiscoverOptions & { readonly url: string },
) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  const found = (yield* Effect.promise(() => probeResult({ ...info, url: options.url }))).service
  if (!found?.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return { endpoint: found.endpoint, state: found.state }
})

/**
 * ACF: fail, naming the file, when a registration file exists but is not a registration: it cannot be read or
 * decoded, or its address is not an http: or https: URL. A missing file passes. For a direct managed start, which
 * would otherwise take `incumbent`'s "no match" as leave to bind and register over the file.
 */
export const requireReadable = Effect.fn("service.requireReadable")(function* (options: DiscoverOptions = {}) {
  if ((yield* record(options.file)) === "unreadable")
    return yield* Effect.fail(unreadableError(options.file ?? fallback()))
})

// Idempotent ensure-running: reuses a healthy compatible server, replaces a
// version-mismatched one, and otherwise spawns small contenders until a server
// becomes discoverable. A contender is never killed merely for slow startup.
/** Ensure a healthy, compatible local service is running. */
export const ensure = Effect.fn("service.ensure")(function* (options: EnsureOptions = {}) {
  const timing = ensureTiming(options)
  const pool = contenderPool(timing)
  const unresponsive = unresponsiveOwner(timing.unresponsiveTimeout)
  const deadline = (yield* Clock.currentTimeMillis) + timing.promiseTimeout
  let announced = false
  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) =>
    Effect.sync(() => {
      if (announced) return
      announced = true
      options.onStart?.(reason, previousVersion)
    })
  const spawnContender = Effect.gen(function* () {
    const [command, ...args] = options.command ?? ["opencode", "serve", "--service"]
    if (command === undefined) return yield* Effect.fail(new Error("Missing service command"))
    const env = yield* Effect.tryPromise(() => PtyHandoff.environment(options.file ?? fallback(), options.env))
    return yield* Effect.try({
      try: () => {
        return spawnServiceContender(command, args, env, options.output)
      },
      catch: (cause) => new Error("Failed to start server", { cause }),
    })
  })
  let unanswered = false
  // ACF: a confirmed service answered 503, which it does both while it starts and while it stops.
  let unready = false
  let unreadable = false
  let busy: Info | undefined
  let unverified: { readonly info: Info; readonly detail: string } | undefined
  // ACF: an owner that holds the address explains the wait better than a competitor that could not bind it.
  const timedOut = () =>
    busy !== undefined
      ? busyError(busy, timing)
      : unverified !== undefined
        ? unverifiedError(unverified.info, unverified.detail)
        : unreadable
          ? unreadableError(options.file ?? fallback())
          : (pool.failure() ??
            new Error(
              unanswered
                ? "Timed out waiting for the background service to respond"
                : unready
                  ? "Timed out waiting for the background service to become ready"
                  : "Timed out waiting for the background service to start",
            ))
  const found = yield* Effect.gen(function* () {
    const probedAt = yield* Clock.currentTimeMillis
    // An owner still within its unresponsive budget holds the deadline open, so a long budget is not cut short.
    if (probedAt >= deadline && !unresponsive.waiting()) return yield* Effect.fail(timedOut())
    const registration = yield* registered(options.file, timing.requestTimeout)
    const info = registration.info
    const service = registration.service
    unreadable = registration.unreadable
    unready = service?.state === "waiting"
    // A server this call started can block its event loop while it boots, opening a large database on a slow disk.
    // The startup deadline bounds it rather than the unresponsive budget, so that boot is never killed and repeated.
    const owner = registration.timedOut && info !== undefined && !pool.spawned(info.pid) ? info : undefined
    unanswered = owner !== undefined
    const diskSleep = owner !== undefined && (yield* Effect.promise(() => isUninterruptibleDiskSleep(owner.pid)))
    const expired = unresponsive.observe(owner, probedAt, yield* Clock.currentTimeMillis, diskSleep)
    // ACF: silence does not identify a hung service. A timed-out probe can be a long synchronous step, a slow boot or
    // a cold disk, and every window and agent shares the service, so a client that only noticed the silence never
    // signals it, clears its terminal handoff or starts a competitor. Once the budget passes this call reports the
    // service busy and names the deliberate, identity-checked restart instead.
    if (expired !== undefined && busy === undefined)
      yield* Effect.logWarning("Background service is not answering; leaving it running", { pid: expired.pid })
    busy = expired
    if (service !== undefined) {
      unverified = undefined
      pool.serviceAnswered()
      const decision = decide(service, options)
      if (decision._tag === "fail") return yield* Effect.fail(decision.error)
      if (decision._tag === "reuse") {
        yield* Effect.tryPromise(() => PtyHandoff.complete(options.file ?? fallback(), service.info))
        return Option.some(service)
      }
      if (decision._tag === "replace") {
        yield* announce("version-mismatch", service.version)
        if (service.state !== "ready")
          yield* Effect.logWarning("Background service is not ready; replacement cannot preserve persistent terminals")
        // ACF: the generation that was probed is the one replaced, and only while it still warrants replacement; if
        // the registration or its answer changed meanwhile, look again.
        const still = (next: LocalService) => {
          const again = decide(next, options)
          return again._tag === "replace" && again.pty === decision.pty
        }
        if (yield* terminate(service.info, options, timing, { pty: decision.pty, automatic: true, still }))
          pool.evict(service.info.pid)
      }
      return Option.none()
    }

    if (registration.unreadable) {
      // ACF: a registration that exists but cannot be read is not absence; wait for it to become readable.
      unverified = undefined
      pool.reap()
      return Option.none()
    }
    if (info === undefined || registration.refused) {
      // Nothing is registered, or nothing listens at the registered address: the address is free for a new service.
      unverified = undefined
      const failed = pool.reap()
      if (failed !== undefined) return yield* Effect.fail(failed)
      if (pool.shouldRecruit(info !== undefined)) {
        yield* announce("missing")
        pool.add(yield* spawnContender)
      }
      return Option.none()
    }
    // ACF: a process holds the registered address. It timed out, or it answered without confirming it is the
    // registered service. Neither frees the address, so a contender could not bind it and would only add load; and an
    // attempt that already failed to bind does not describe this owner. Wait instead.
    pool.reap()
    unverified = registration.detail === undefined ? undefined : { info, detail: registration.detail }
    return Option.none()
  }).pipe(
    // Probes run sequentially, so a slow probe stretches each iteration; the loop is bounded by the wall-clock
    // deadline above rather than by attempt count, like the Promise variant.
    Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(timing.pollInterval) }),
    Effect.ensuring(Effect.sync(() => pool.releaseAll())),
  )
  if (Option.isNone(found)) return yield* Effect.fail(timedOut())
  return found.value.endpoint
})

/** Stop the registered local service. */
export const stop = Effect.fn("service.stop")(function* (options: StopOptions = {}) {
  const info = yield* record(options.file)
  if (info === "unreadable") return yield* Effect.fail(unreadableError(options.file ?? fallback()))
  if (info === undefined)
    return yield* Effect.tryPromise(() => PtyHandoff.clear(options.file ?? fallback())).pipe(
      Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)),
    )
  yield* terminate(info, options, ensureTiming(options), { pty: options.pty ?? "clear", automatic: false })
})

/** Schema for the local service registration file. */
export const Info = Schema.Struct({
  id: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  url: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  password: Schema.optional(Schema.String),
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Info))
// ACF: only a missing file is absence. A file that exists but cannot be read or decoded is "unreadable": its owner
// may still run, so callers that would start or stop a service do neither (the owner's own check shuts it down if its
// registration stays unreadable; the file stays for the operator). Lookups that only compare a registration use `read`.
const record = Effect.fnUntraced(function* (file?: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file ?? fallback()).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.option,
  )
  if (Option.isNone(text)) return "unreadable" as const
  if (Option.isNone(text.value)) return undefined
  const info = yield* decode(text.value.value).pipe(Effect.option)
  // ACF: a registration whose address is not a service address (http: or https:) is not a registration either;
  // probing it would fail as a defect.
  return Option.isSome(info) && serviceAddress(info.value.url) ? info.value : ("unreadable" as const)
})

const read = Effect.fnUntraced(function* (file?: string) {
  const found = yield* record(file)
  return found === "unreadable" ? undefined : found
})

const registered = Effect.fnUntraced(function* (file?: string, timeout?: number) {
  const found = yield* record(file)
  if (found === undefined || found === "unreadable")
    return {
      info: undefined,
      service: undefined,
      timedOut: false,
      refused: false,
      detail: undefined,
      unreadable: found === "unreadable",
    }
  return { info: found, unreadable: false, ...(yield* Effect.promise(() => probeResult(found, timeout))) }
})

// 50ms cadence bounded at ~5s, shared by stop escalation and each ensure
// discovery window.
const poll = (timing: EnsureTiming) =>
  Schedule.max([Schedule.spaced(timing.stopPollInterval), Schedule.recurs(timing.stopPollAttempts)])

const signal = (pid: number, name: NodeJS.Signals) =>
  Effect.try({ try: () => process.kill(pid, name), catch: (cause) => cause }).pipe(Effect.ignore)

const stopped = Effect.fnUntraced(function* (pid: number) {
  if (!running(pid)) return true
  return yield* Effect.fail(new Error(`Server process ${pid} is still running`))
})

/**
 * Stop the service `info` names, if the registration still names it. Returns whether it was stopped.
 *
 * ACF: nothing is changed, terminals included, until the operating system shows the registered PID listening on the
 * registered address. Nothing listening means the registration is stale: it stays for the next service to replace,
 * since deleting a registration a new service has just written would make that service shut down. A port owned
 * only by other PIDs, or an owner the lookup cannot confirm, is refused, naming what to do. An automatic replacement
 * must still be warranted by the owner's answer after the terminal step (`still`), and after that last wait the
 * registration must still be the one checked; otherwise nothing is signalled. A process that outlives SIGTERM is force-stopped only
 * while it still listens there.
 */
const terminate = Effect.fnUntraced(function* (
  info: Info,
  options: { readonly file?: string },
  timing: EnsureTiming,
  how: {
    readonly pty: "handoff" | "clear"
    readonly automatic: boolean
    readonly still?: (service: LocalService) => boolean
  },
) {
  const file = options.file ?? fallback()
  const current = yield* read(options.file)
  if (current === undefined || !same(current, info)) return false
  const owners = yield* Effect.promise(() => listeners(info.url))
  if (owners !== null && owners.length === 0) return false
  if (owners !== null && !owners.includes(info.pid)) return yield* Effect.fail(foreignPortError(info, owners))
  if (owners === null) return yield* Effect.fail(unconfirmed(info, how.automatic))
  // Terminal handoff is best-effort; it must never keep the old service running.
  yield* Effect.tryPromise(() =>
    how.pty === "handoff" ? PtyHandoff.prepare(file, info, defaultEnsureTiming.requestTimeout) : PtyHandoff.clear(file),
  ).pipe(Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)))
  if (how.still !== undefined) {
    const answer = (yield* Effect.promise(() => probeResult(info, timing.requestTimeout))).service
    if (answer === undefined || !how.still(answer)) return false
  }
  // After every wait above, as near the signal as this can be, the registration must still be the one checked.
  const latest = yield* read(options.file)
  if (latest === undefined || !same(latest, info)) return false
  yield* signal(info.pid, "SIGTERM")
  const done = yield* stopped(info.pid).pipe(Effect.retry(poll(timing)), Effect.option)
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  if (Option.isNone(done)) {
    const holders = yield* Effect.promise(() => listeners(info.url))
    if (holders === null || !holders.includes(info.pid)) return yield* Effect.fail(lingering(info))
    yield* signal(info.pid, "SIGKILL")
    yield* stopped(info.pid).pipe(Effect.retry(poll(timing)))
  }
  // On Windows a signal ends the process without letting it remove its own registration.
  yield* forget(info, options)
  return true
})

/** Remove the registration, unless another service has registered since. */
const forget = Effect.fnUntraced(function* (info: Info, options: { readonly file?: string }) {
  const latest = yield* read(options.file)
  if (latest === undefined || !same(latest, info)) return
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(options.file ?? fallback()).pipe(Effect.ignore)
})

/** Effect-based local service lifecycle operations. */
export const Service = { discover, incumbent, requireReadable, ensure, stop, headers, Info }
