import { constants } from "node:fs"
import { lstat, open, type FileHandle } from "node:fs/promises"

// ACF: a service that crashes after registering leaves its registration behind, and recovery tooling for a stopped
// home has to tell that leftover from a live service's registration without starting anything. This module judges a
// registration by the PID it records, in this process, with no network, child process, FFI or native addon. It imports
// only the file system, so a helper can load it without the service runtime or a database.

/** Liveness of the service a registration file names. `unknown` means it may still be running. */
export type Liveness = "dead" | "unknown"

// A registration is a few hundred bytes. Anything larger than this is not one; at most one byte more is read.
const limit = 64 * 1024

// The process query takes a signed 32-bit PID: Bun throws a TypeError above this. Bounding it here keeps a runtime
// that wraps larger values onto a real PID from judging a process the registration never named.
const highest = 2 ** 31 - 1

// Where the platform has them, these keep a symbolic link or a pipe put at the path after the lstat from being opened
// as the registration, or from blocking the open. Windows has neither: there the lstat is the link check, and a link
// put at the path between the lstat and the open is followed to the file it names, which is then judged.
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/**
 * Judge one registration file by the PID it records. The file's name does not matter.
 *
 * `dead` only for a complete registration whose PID is a positive integer that no process holds: the operating
 * system answers "no such process". Everything else is `unknown`: a running PID, including one reused by an unrelated
 * process (reuse can only cause a false refusal, never a `dead`), a PID this user may not query (EPERM), any other
 * failure, and a file that is missing, unreadable, a symbolic link, not a regular file, larger than 64 KiB, partial,
 * or not a registration. Never rejects. (On Windows a symbolic link put at the path between the link check and the open
 * is followed, and the file it names is judged.)
 *
 * The file is decoded as every reader of it decodes it, the service's own ownership check included (`JSON.parse`), and
 * held to the shape both clients accept. The URL and password are never returned, logged or kept; only the PID leaves
 * the decode. A PID means something only to the process query of the host and process namespace that wrote it, so
 * apply this to a home whose service runs on this machine, not to a registration written by another host, VM or
 * container, whatever path the file is reached by.
 */
export function registrationLiveness(file: string): Promise<Liveness> {
  return judge(file).catch(() => "unknown" as const)
}

async function judge(file: string): Promise<Liveness> {
  const pid = await recorded(file).catch(() => undefined)
  if (pid === undefined) return "unknown"
  return absent(pid) ? "dead" : "unknown"
}

// A missing, unreadable or unparseable file rejects, and `judge` reads that as unknown. The service writes its
// registration as a regular file, so a symbolic link, folder, pipe or device at the path is not one and is not opened.
async function recorded(file: string) {
  if (!(await lstat(file)).isFile()) return undefined
  const handle = await open(file, flags)
  return read(handle).finally(() => handle.close())
}

// The open file is checked again, then read to its end but at most one byte past the limit, so a file replaced or
// grown after the lstat is judged only by what it actually holds.
async function read(handle: FileHandle) {
  if (!(await handle.stat()).isFile()) return undefined
  const buffer = new Uint8Array(limit + 1)
  const size = await fill(handle, buffer, 0)
  if (size > limit) return undefined
  // Keeping a byte-order mark makes it a parse failure, as it is for the Promise client's `readFile`.
  return parse(JSON.parse(new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, size))))
}

// A read can return fewer bytes than asked before the end of the file; only a read of none is the end.
async function fill(handle: FileHandle, buffer: Uint8Array, offset: number): Promise<number> {
  if (offset === buffer.length) return offset
  const result = await handle.read(buffer, offset, buffer.length - offset, offset)
  if (result.bytesRead === 0) return offset
  return fill(handle, buffer, offset + result.bytesRead)
}

// The shape both clients accept as a registration (`promise/service.ts` and the Effect client's `Info` schema).
function parse(value: unknown) {
  if (typeof value !== "object" || value === null) return undefined
  const fields = value as Record<string, unknown>
  if (typeof fields.url !== "string") return undefined
  if ([fields.id, fields.version, fields.password].some((field) => field !== undefined && typeof field !== "string"))
    return undefined
  const found = fields.pid
  if (typeof found !== "number" || !Number.isInteger(found) || found <= 0 || found > highest) return undefined
  return found
}

// Signal 0 asks whether the process exists without signalling it. Only "no such process" is absence. EPERM (a process
// this user may not query, such as a SYSTEM process on Windows or init on Linux) and every other failure leave the
// answer unknown. On Windows Bun queries through libuv, which also reads the exit code, so a process that has exited
// while another process still holds it open answers ESRCH too.
function absent(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}
