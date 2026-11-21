import { execFile } from "node:child_process"
import { isIP } from "node:net"

// ACF: a deliberate stop signals the registered PID only once the operating system shows that PID still listening
// on the registration's port. A registration outlives a crash, and Windows reuses process IDs, so the PID alone can
// name an unrelated process. Kept free of Effect so the Promise client never loads the Effect runtime.

/**
 * The PIDs listening on the address of `url` (its host, or a wildcard address, on its port): empty when nothing
 * listens there, null when this platform's lookup is unavailable or failed. A caller signals a PID only when it is in
 * the list.
 */
export async function listeners(url: string): Promise<ReadonlyArray<number> | null> {
  const target = new URL(url)
  const port = Number(target.port)
  if (!Number.isInteger(port) || port <= 0) return null
  // Only an address literal or localhost names the endpoint a listening row can be matched against.
  const host = target.hostname.replace(/^\[|\]$/g, "")
  if (host !== "localhost" && isIP(host) === 0) return null
  if (process.platform === "win32") {
    // Without -p, netstat lists IPv4 and IPv6 TCP rows alike under "TCP".
    const output = await run("netstat", ["-ano"])
    return output === undefined ? null : windowsListeners(output, port, host)
  }
  const output = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fptn"])
  return output === undefined ? null : lsofListeners(output, port, host)
}

/**
 * Reads `netstat -ano` rows. A listening row's foreign address is the unspecified one, in every display language.
 * With `host`, only rows on that host or a wildcard address count.
 */
export function windowsListeners(output: string, port: number, host?: string) {
  return unique(
    output
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter(
        (columns) =>
          columns.length >= 5 &&
          columns[0]?.toUpperCase().startsWith("TCP") === true &&
          columns[1] !== undefined &&
          serves(columns[1], port, host) &&
          (columns[2] === "0.0.0.0:0" || columns[2] === "[::]:0"),
      )
      .map((columns) => Number(columns[columns.length - 1]))
      .filter(Number.isInteger),
  )
}

/**
 * Reads `lsof -Fptn` output: a `p<pid>` line, then per listening socket an `f<fd>` line, a `t<IPv4|IPv6>` line and an
 * `n<address>` line. The type gives the family of a `*` address.
 */
export function lsofListeners(output: string, port: number, host?: string) {
  const scan = output.split("\n").reduce<{
    readonly pid?: number
    readonly type?: string
    readonly found: ReadonlyArray<number>
  }>(
    (state, line) => {
      if (/^p\d+$/.test(line)) return { pid: Number(line.slice(1)), found: state.found }
      if (line.startsWith("f")) return { pid: state.pid, found: state.found }
      if (line.startsWith("t")) return { pid: state.pid, type: line.slice(1), found: state.found }
      if (line.startsWith("n") && state.pid !== undefined && serves(line.slice(1), port, host, state.type))
        return { ...state, found: [...state.found, state.pid] }
      return state
    },
    { found: [] },
  )
  return unique(scan.found)
}

// An address such as `127.0.0.1:4096`, `[::1]:4096`, `0.0.0.0:4096` or lsof's `*:4096` serves `host` on `port` when
// it names that host, or is a wildcard, OF THE SAME FAMILY: an IPv4 socket does not own an IPv6 endpoint, nor the
// reverse. A `*` whose family is unknown serves nothing. `localhost` stands for both loopback addresses.
function serves(address: string, port: number, host?: string, type?: string) {
  if (!address.endsWith(`:${port}`)) return false
  if (host === undefined) return true
  const bound = address.slice(0, -`:${port}`.length).replace(/^\[|\]$/g, "")
  const family = bound === "*" ? type : bound.includes(":") ? "IPv6" : "IPv4"
  if (family !== "IPv4" && family !== "IPv6") return false
  const wildcard = bound === "*" || bound === "0.0.0.0" || bound === "::"
  const wanted = host.replace(/^\[|\]$/g, "")
  if (wanted === "localhost") return wildcard || bound === "127.0.0.1" || bound === "::1"
  if (family !== (wanted.includes(":") ? "IPv6" : "IPv4")) return false
  return wildcard || bound === wanted
}

/**
 * Whether `pid` names a running process. Only "no such process" means it has gone: a process this user may not
 * signal (EPERM) is still running.
 */
export function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

function unique(pids: ReadonlyArray<number>) {
  return [...new Set(pids)]
}

function run(command: string, args: ReadonlyArray<string>) {
  return new Promise<string | undefined>((resolve) => {
    execFile(command, args, { timeout: 5_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      // lsof exits 1 when nothing matches; that is an answer, not a failed lookup.
      if (error && !(command === "lsof" && error.code === 1)) return resolve(undefined)
      resolve(stdout)
    })
  })
}
