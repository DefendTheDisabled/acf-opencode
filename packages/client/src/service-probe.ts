import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { DiscoverOptions, Endpoint, Info } from "./service.js"
import { defaultEnsureTiming, type EnsureTiming } from "./service-timing.js"
import { matchesVersion } from "./service-version.js"

// Shared by the Effect and Promise clients. Keep this module free of Effect so the
// Promise client never loads the Effect runtime.

export type LocalService = {
  readonly info: Info
  readonly endpoint: Endpoint
  readonly version?: string
  readonly state: "ready" | "waiting" | "failed"
  readonly compatible: boolean
}

/**
 * What `ensure()` does with a registered service that answered: return it, keep polling while
 * it starts, replace it because its version does not meet the requirement, or fail.
 */
export function decide(service: LocalService, options: DiscoverOptions) {
  if (!matchesVersion(service.version, options)) {
    // ACF: replace only an owner whose state is settled. A ready one hands off its terminals and a failed one has none
    // to keep; one still starting or stopping is left to finish, and ensure() looks again.
    if (service.state === "waiting") return { _tag: "wait" } as const
    return { _tag: "replace", pty: service.state === "ready" ? "handoff" : "clear" } as const
  }
  if (!service.compatible)
    return fail(
      refuse(
        new Error(
          "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
        ),
      ),
    )
  if (service.state === "ready") return { _tag: "reuse" } as const
  if (service.state === "failed") return fail(new Error("Background service failed to start"))
  return { _tag: "wait" } as const
}

function fail(error: Error) {
  return { _tag: "fail" as const, error }
}

/**
 * The default registration file. An empty `XDG_STATE_HOME` means unset, matching the XDG
 * specification and `roots()` in `packages/util/src/global-roots.ts`, so the client and server
 * always resolve the same registration path.
 */
export function fallback() {
  return join(process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state"), "opencode", "service.json")
}

/**
 * ACF: whether a registration's `url` is a service address: an absolute http: or https: URL, which a client can probe
 * and connect to. Text that does not parse, and a URL of another scheme (`data:`, `file:`), are not one; probing them
 * throws from `new URL` or reaches something other than a service.
 */
export function serviceAddress(url: string) {
  if (!URL.canParse(url)) return false
  const protocol = new URL(url).protocol
  return protocol === "http:" || protocol === "https:"
}

/** Whether two registrations describe the same service instance. */
export function same(left: Info, right: Info) {
  // ACF: the credential is part of the instance; a rewritten one is a different binding to act on.
  return (
    left.id === right.id &&
    left.version === right.version &&
    left.url === right.url &&
    left.pid === right.pid &&
    left.password === right.password
  )
}

/**
 * What probing a registration found. Without a service, `timedOut`, `refused` and `detail` tell apart an owner too
 * busy to answer, an address nothing listens on, and something that answered without being the registered service.
 */
export type Probe = {
  readonly service: LocalService | undefined
  readonly timedOut: boolean
  /** ACF: nothing accepts connections at the registered address, so it is free for a new service. */
  readonly refused: boolean
  /** ACF: what the address did instead of answering as the registered service, when it did something. */
  readonly detail?: string
}

/** Ask a registered owner for its health and classify the answer. */
export async function probeResult(info: Info, timeout = defaultEnsureTiming.requestTimeout): Promise<Probe> {
  const endpoint = {
    url: info.url,
    auth: info.password === undefined ? undefined : { type: "basic", username: "opencode", password: info.password },
  } satisfies Endpoint
  const signal = AbortSignal.timeout(timeout)
  // ACF: only the registered address speaks for the registered service; a redirect is an answer from it, not one to
  // follow (a refusal at a redirect target would otherwise read as the registered address being free).
  const result = await fetch(new URL("/api/info", info.url), { headers: headers(endpoint), signal, redirect: "manual" })
    .then(async (response) => ({
      response,
      body:
        response.status === 404
          ? undefined
          : ((await response.json().catch((cause: unknown) => {
              if (signal.aborted) throw cause
              return undefined
            })) as unknown),
    }))
    .catch((cause: unknown) => ({ cause }))
  if ("cause" in result) {
    if (signal.aborted) return { service: undefined, timedOut: true, refused: false }
    if (refusal(result.cause)) return { service: undefined, timedOut: false, refused: true }
    return {
      service: undefined,
      timedOut: false,
      refused: false,
      detail: `failed the connection (${code(result.cause)})`,
    }
  }
  const response = result.response
  // A missing health endpoint identifies protocol incompatibility, not an older
  // version. Only an unmet version requirement lets ensure replace this owner.
  if (response.status === 404)
    return {
      service: {
        info,
        endpoint,
        version: info.version,
        state: "ready",
        compatible: false,
      } satisfies LocalService,
      timedOut: false,
      refused: false,
    }
  const serverInfo = decodeInfo(result.body)
  if (serverInfo === undefined)
    return { service: undefined, timedOut: false, refused: false, detail: `answered HTTP ${response.status}` }
  if (serverInfo.pid !== info.pid)
    return { service: undefined, timedOut: false, refused: false, detail: `answered as PID ${serverInfo.pid}` }
  if (info.version !== undefined && serverInfo.version !== info.version)
    return { service: undefined, timedOut: false, refused: false, detail: `answered as version ${serverInfo.version}` }
  return {
    service: {
      info,
      endpoint,
      version: serverInfo.version,
      state: response.ok ? "ready" : response.status === 500 ? "failed" : "waiting",
      compatible: true,
    } satisfies LocalService,
    timedOut: false,
    refused: false,
  }
}

// Bun names a refused connection `ConnectionRefused`; Node's fetch puts `ECONNREFUSED` on its cause.
function refusal(cause: unknown) {
  return [cause, cause instanceof Error ? cause.cause : undefined].some(
    (error) => errorCode(error) === "ConnectionRefused" || errorCode(error) === "ECONNREFUSED",
  )
}

function code(cause: unknown) {
  return errorCode(cause) ?? errorCode(cause instanceof Error ? cause.cause : undefined) ?? String(cause)
}

function errorCode(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

/** Create HTTP authentication headers for a service endpoint. */
export function headers(endpoint: Endpoint) {
  if (endpoint.auth === undefined) return undefined
  return {
    authorization: "Basic " + Buffer.from(endpoint.auth.username + ":" + endpoint.auth.password).toString("base64"),
  }
}

function decodeInfo(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if (!("version" in input) || typeof input.version !== "string") return
  if (!("pid" in input) || typeof input.pid !== "number" || !Number.isInteger(input.pid) || input.pid < 0) return
  return { version: input.version, pid: input.pid }
}

/**
 * ACF: what an implicit connection reports when the registered service stays silent past its budget. It names the
 * deliberate restart, which checks the process's identity before signalling it, rather than ending it on silence.
 */
export function busyError(info: Info, timing: EnsureTiming) {
  return refuse(
    new Error(
      `The background service (PID ${info.pid}) has not answered for ${Math.ceil(timing.unresponsiveTimeout / 1000)} s ` +
        "and was left running: it may be busy. If it stays stuck, run `opencode service restart`, which interrupts the " +
        "current step of every session.",
    ),
  )
}

/**
 * ACF: what a connection reports when the registered address keeps answering, but not as the registered service. A
 * new service could not bind the address, and the answer does not identify a process to stop.
 */
export function unverifiedError(info: Info, detail: string) {
  return refuse(
    new Error(
      `The registered background service (PID ${info.pid}) could not be confirmed: ${info.url} ${detail}. Nothing was ` +
        "started or stopped. If it stays this way, run `opencode service restart`.",
    ),
  )
}

/**
 * ACF: what a start or stop reports when the registration file exists but cannot be read or is not a registration.
 * That is not absence: a service may still run from it, perhaps on an address a new service would not contend for, so
 * nothing is started, stopped or rewritten. A registration is written by an atomic rename, so this takes a disk fault
 * or a hand edit; the operator, who can check that no service is running, may remove the file.
 */
export function unreadableError(file: string) {
  return refuse(
    new Error(
      `The background service registration ${file} exists but could not be read, so no service was started or ` +
        "stopped: one may still be running from it. If no OpenCode service is running, delete that file and try again.",
    ),
  )
}

/**
 * ACF: marks a known refusal, a condition whose message says what to do. The CLI prints a marked error's message
 * alone, without a stack trace, and exits 1 as for any failure (packages/cli/src/index.ts, which tests the key without
 * importing the client). An unmarked failure keeps its trace.
 */
export const knownRefusal = Symbol.for("acf.refusal")

export function refuse<E extends Error>(error: E): E {
  Object.defineProperty(error, knownRefusal, { value: true })
  return error
}

/**
 * ACF: what a stop or replacement reports when the operating system cannot say which process listens on the
 * registered address (on Linux, `lsof` is missing). The PID alone can name an unrelated process, so nothing is
 * signalled; the operator, who can check the PID, may end it.
 */
export function unconfirmed(info: Info, automatic: boolean) {
  return refuse(
    new Error(
      `Could not confirm which process listens on ${info.url}, so the background service (PID ${info.pid}) was not ` +
        (automatic
          ? "replaced. Run `opencode service restart` to replace it."
          : `stopped. If you are sure PID ${info.pid} is the service, end it with your system's process tools.`),
    ),
  )
}

/**
 * ACF: what a stop or replacement reports when the operating system shows only other PIDs listening on the registered
 * address. The registered PID is not identified as holding it, so nothing is signalled; the operator, who can check
 * those PIDs, may end them.
 */
export function foreignPortError(info: Info, owners: ReadonlyArray<number>) {
  const pids = owners.join(", ")
  return refuse(
    new Error(
      `Port of ${info.url} belongs to PID ${pids}, not the registered service PID ${info.pid}; nothing was stopped. ` +
        `If PID ${pids} should not hold that port, end it with your system's process tools.`,
    ),
  )
}

/**
 * ACF: what a stop reports when the process outlives SIGTERM but no longer shows as listening on the registered
 * address, so it is no longer identified as the service and is not force-stopped.
 */
export function lingering(info: Info) {
  return refuse(
    new Error(
      `Server process ${info.pid} did not stop and no longer shows as listening on ${info.url}, so it was not ` +
        `force-stopped. If it stays, end PID ${info.pid} with your system's process tools.`,
    ),
  )
}

/**
 * Parse the single-character task state from Linux `/proc/<pid>/stat`.
 * `comm` is enclosed in parentheses and may itself contain spaces or `)`, so scan from the final `)`.
 */
export function parseLinuxProcStatState(stat: string) {
  const close = stat.lastIndexOf(")")
  if (close === -1) return undefined
  const state = stat[close + 2]
  return state && state !== " " ? state : undefined
}

/**
 * Tracks how long one registered owner has accepted connections without answering its health probe.
 * An owner that answers, or a different owner, starts the clock over. Time the owner spends in disk sleep
 * does not count: it is waiting for the disk, not hung, and a check only at the end of the budget would
 * evict it the moment the disk catches up.
 */
export function unresponsiveOwner(budget: number) {
  let current:
    | {
        readonly info: Info
        readonly since: number
        readonly last: number
        readonly counted: number
        readonly past: boolean
      }
    | undefined
  return {
    /**
     * Records a probe that began at `probedAt`, timed out for `info` (or answered, when `info` is undefined), and
     * whether the owner was then in disk sleep. Returns the owner once its counted time reaches the budget.
     */
    observe(info: Info | undefined, probedAt: number, now: number, diskSleep: boolean) {
      if (info === undefined) {
        current = undefined
        return undefined
      }
      const previous =
        current !== undefined && same(current.info, info)
          ? current
          : { info, since: probedAt, last: probedAt, counted: 0, past: false }
      const counted = previous.counted + (diskSleep ? 0 : now - previous.last)
      current = {
        info,
        since: previous.since,
        last: now,
        counted,
        past: counted >= budget || now - previous.since >= budget,
      }
      return counted >= budget ? info : undefined
    },
    /**
     * Whether no probe has yet seen the owner past its budget, so the startup deadline waits for the probe that may
     * evict it. Wall time also ends the wait, so an owner that stays in disk sleep cannot hold the deadline forever.
     */
    waiting() {
      return current !== undefined && !current.past
    },
  }
}

/**
 * Whether `pid` is currently in Linux uninterruptible disk sleep (`state D`). Always false elsewhere.
 * It is one sample per probe, so the time it excludes from an unresponsive budget is an estimate.
 */
export async function isUninterruptibleDiskSleep(pid: number) {
  if (process.platform !== "linux") return false
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)
  return stat !== undefined && parseLinuxProcStatState(stat) === "D"
}
