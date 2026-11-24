export * as V1Attachment from "./v1-attachment.js"

import { Base64, FileAttachment } from "@opencode/schema/prompt"
import type { PromptMention } from "@opencode/schema/prompt"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option } from "effect"
import type { FileSystem } from "effect"
import type { PlatformError } from "effect/PlatformError"
import path from "path"
import { fileURLToPath } from "url"
import { Mime } from "../mime.js"

/**
 * The current bytes of a local file that v1 history only references, as a native inline attachment (CP-ocp-092).
 *
 * Callers pass only references whose content v1 never stored. A reference with a stored Read output keeps that
 * output, and its description here would mislead. Nothing in this module classifies that; the caller does it first.
 *
 * Every outcome is a value: nothing is thrown or logged and nothing is written. Results carry no path, URI, error
 * value or content, except the attachment's own `source.uri` and `data`. Every refusal that depends only on the URI
 * text or the approved roots is decided before the first filesystem call.
 *
 * Reaching other machines. The helper never fetches a URL and refuses UNC, device and other non-local forms by their
 * text. A path that crosses a link (junction, symlink or mount point) is refused before anything that follows links is
 * called. It cannot show that a drive letter is a fixed disk: a mapped network drive, or a reparse point that readlink
 * does not report as a link (a cloud placeholder, for one), is read like any local file. Approved roots confine which
 * paths are touched at all; without roots nothing does.
 */

/** Per-file byte bound. `acquire` reads at most one byte past it; a larger file is "oversize". */
export const MAX_BYTES = 3 * 1024 * 1024

/**
 * What can be said about a reference. "eligible" can be read. "missing", "not-file", "oversize" and "unreadable" are
 * what the filesystem reports. "outside-roots": not inside an approved root. "invalid-uri": not a plain local file
 * path, or a `start`/`end` line range that cannot be honoured as written. "protected": refused by a safety rule before
 * any read, either a credential-like name or a link on the path.
 */
export const STATUSES = [
  "eligible",
  "missing",
  "oversize",
  "protected",
  "outside-roots",
  "invalid-uri",
  "not-file",
  "unreadable",
] as const
export type Status = (typeof STATUSES)[number]
export type Refusal = Exclude<Status, "eligible">

export interface Candidate {
  /** The caller's key, for example the v1 part id. Echoed in results, never interpreted. */
  readonly id: string
  readonly uri: string
  /** The mime v1 stored. It only fills in when the bytes' own type is not specific (see `mimeSource`). */
  readonly mime: string
  readonly name?: string
  readonly mention?: PromptMention
}

export interface Options {
  /**
   * Approved absolute roots. Omitted: unrestricted. Provided, even empty: only files inside one of them are read, and
   * a path outside them is refused from its text alone, without stat or open. A link at or above a root is the
   * caller's choice and is followed; a link below it is refused.
   */
  readonly roots?: ReadonlyArray<string>
  /** Per-file byte bound. Defaults to MAX_BYTES. */
  readonly limit?: number
}

export interface Inspection {
  readonly id: string
  readonly status: Status
  /** File size on disk, for "eligible" and "oversize". */
  readonly size?: number
}

export interface Attached {
  readonly id: string
  readonly status: "attached"
  readonly attachment: FileAttachment
  /** File size on disk. */
  readonly size: number
  /** Bytes held in `attachment.data`; fewer than `size` when a line range applied. */
  readonly bytes: number
  /** "detected": `Mime.detect` of the bytes. "candidate": the bytes' type was not specific, so the stored mime stayed. */
  readonly mimeSource: "detected" | "candidate"
  /** The mime in the attachment differs from the stored one. */
  readonly mimeChanged: boolean
  /** "applied": `?start=&end=` selected lines. "not-applied": a valid range was named but the bytes are not text, so the whole file is attached. */
  readonly range: "none" | "applied" | "not-applied"
}

export interface Refused {
  readonly id: string
  readonly status: Refusal
  readonly size?: number
}

export type Acquisition = Attached | Refused

export interface Preflight {
  readonly results: ReadonlyArray<Inspection>
  readonly counts: Readonly<Record<Status, number>>
  /** Sum of the sizes of the "eligible" results. */
  readonly bytes: number
}

/** Metadata only: no bytes are read and no handle is opened. */
export function inspect(candidate: Candidate, options?: Options): Effect.Effect<Inspection, never, FSUtil.Service> {
  return locate(candidate, options).pipe(
    Effect.map(
      (located): Inspection =>
        "refusal" in located
          ? { id: candidate.id, status: located.refusal, ...sized(located.size) }
          : { id: candidate.id, status: "eligible", size: located.size },
    ),
    Effect.catchDefect(() => Effect.succeed<Inspection>({ id: candidate.id, status: "unreadable" })),
  )
}

/**
 * Repeats every check of `inspect`, then reads at most limit + 1 bytes through a scoped read-only handle. A file that
 * grew after the stat is "oversize". The source file is never modified.
 */
export function acquire(candidate: Candidate, options?: Options): Effect.Effect<Acquisition, never, FSUtil.Service> {
  return Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const located = yield* locate(candidate, options)
    if ("refusal" in located) return refused(candidate, located)
    const read = yield* Effect.scoped(readBounded(fs, located.canonical, bound(options))).pipe(
      Effect.catch((error) => Effect.succeed<Declined>({ refusal: why(error) })),
    )
    if ("refusal" in read) return refused(candidate, read)
    // The native Base64 schema bounds what a message can hold; where it rejects the bytes they count as oversize.
    return (
      attach(candidate, located.selected, read) ?? refused(candidate, { refusal: "oversize", size: read.byteLength })
    )
  }).pipe(Effect.catchDefect(() => Effect.succeed(refused(candidate, { refusal: "unreadable" }))))
}

/** `inspect` for every candidate in order, with a count per status. */
export function preflight(
  candidates: ReadonlyArray<Candidate>,
  options?: Options,
): Effect.Effect<Preflight, never, FSUtil.Service> {
  return Effect.forEach(candidates, (candidate) => inspect(candidate, options)).pipe(
    Effect.map((results) => ({
      results,
      counts: Object.fromEntries(
        STATUSES.map((status) => [status, results.filter((item) => item.status === status).length]),
      ) as Record<Status, number>,
      bytes: results.reduce((total, item) => total + (item.status === "eligible" ? (item.size ?? 0) : 0), 0),
    })),
  )
}

interface Declined {
  readonly refusal: Refusal
  readonly size?: number
}

/** The line range a URI names, undefined when it names none. A range that cannot be honoured never gets this far. */
type Selection = { readonly start: number; readonly end: number | undefined } | undefined

const MAX_URI = 32 * 1024
const CHUNK = 1024 * 1024
const win = process.platform === "win32"

const decline = (refusal: Refusal, size?: number): Declined => (size === undefined ? { refusal } : { refusal, size })
const sized = (size: number | undefined) => (size === undefined ? {} : { size })
const refused = (candidate: Candidate, declined: Declined): Refused => ({
  id: candidate.id,
  status: declined.refusal,
  ...sized(declined.size),
})
const why = (error: PlatformError): Refusal => (error.reason._tag === "NotFound" ? "missing" : "unreadable")
const bound = (options: Options | undefined) =>
  options?.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit >= 0 ? options.limit : MAX_BYTES
const inside = (roots: ReadonlyArray<string>, target: string) => roots.some((root) => FSUtil.contains(root, target))

/** The checks that need only the URI text and the roots come first; the filesystem is touched after them. */
const locate = Effect.fnUntraced(function* (candidate: Candidate, options: Options | undefined) {
  const fs = yield* FSUtil.Service
  const parsed = parse(candidate.uri)
  if (parsed === undefined) return decline("invalid-uri")
  if (sensitive(parsed.path)) return decline("protected")
  if (aliased(parsed.path)) return decline("invalid-uri")
  const roots = options?.roots?.filter((root) => path.isAbsolute(root)).map((root) => path.resolve(root))
  // The shortest root that holds the path: the most of the path is then checked for links.
  const base = roots
    ?.filter((root) => FSUtil.contains(root, parsed.path))
    .sort((a, b) => a.length - b.length)
    .at(0)
  if (roots !== undefined && base === undefined) return decline("outside-roots")

  const crossed = yield* crossing(fs, parsed.path, base)
  if (crossed !== undefined) return crossed
  const canonical = yield* fs.realPath(parsed.path).pipe(Effect.catch((error) => Effect.succeed(decline(why(error)))))
  if (typeof canonical !== "string") return canonical
  // The canonical path is what would be opened. A drive letter can still stand for somewhere else: repeat the checks.
  if (sensitive(canonical)) return decline("protected")
  if (!local(canonical)) return decline("invalid-uri")
  if (roots !== undefined) {
    const real = yield* Effect.forEach(roots, (root) => fs.realPath(root).pipe(Effect.orElseSucceed(() => undefined)))
    const approved = real.filter((root) => root !== undefined)
    if (!inside(approved, canonical)) return decline("outside-roots")
  }

  const info = yield* fs.stat(canonical).pipe(Effect.catch((error) => Effect.succeed(decline(why(error)))))
  if ("refusal" in info) return info
  if (info.type !== "File") return decline("not-file")
  const size = Number(info.size)
  if (size > bound(options)) return decline("oversize", size)
  return { canonical, size, selected: parsed.selected }
})

// readlink reports EINVAL for anything that is not a link.
const plain = (error: PlatformError) =>
  error.reason._tag === "Unknown" &&
  typeof error.reason.cause === "object" &&
  error.reason.cause !== null &&
  "code" in error.reason.cause &&
  error.reason.cause.code === "EINVAL"

/**
 * Refuses a path that crosses a link, without following one: realPath, stat and open all follow links, and a link may
 * lead to another machine. readlink does not follow the last component it is given but does follow every earlier one,
 * so the walk goes from the shallowest component down and stops at the first link. Components at or above an approved
 * root are the caller's choice and are not checked.
 */
const crossing = Effect.fnUntraced(function* (fs: FSUtil.Interface, target: string, base: string | undefined) {
  const origin = base ?? path.parse(target).root
  const names = path
    .relative(origin, target)
    .split(path.sep)
    .filter((name) => name !== "")
  for (const index of names.keys()) {
    const found = yield* fs.readLink(path.join(origin, ...names.slice(0, index + 1))).pipe(
      Effect.map(() => decline("protected")),
      Effect.catch((error) => Effect.succeed(plain(error) ? undefined : decline(why(error)))),
    )
    if (found !== undefined) return found
  }
  return undefined
})

const readBounded = Effect.fnUntraced(function* (fs: FSUtil.Interface, canonical: string, limit: number) {
  const file = yield* fs.open(canonical, { flag: "r" })
  // The handle is the object read, so its own type and size are checked again: the path may have changed since locate.
  const info = yield* file.stat
  if (info.type !== "File") return decline("not-file")
  if (Number(info.size) > limit) return decline("oversize", Number(info.size))
  const bytes = yield* readUpTo(file, limit + 1)
  return bytes.byteLength > limit ? decline("oversize", bytes.byteLength) : bytes
})

const readUpTo = Effect.fnUntraced(function* (file: FileSystem.File, cap: number) {
  const chunks: Array<Uint8Array> = []
  const take = (total: number): Effect.Effect<number, PlatformError> =>
    total >= cap
      ? Effect.succeed(total)
      : file.readAlloc(Math.min(CHUNK, cap - total)).pipe(
          Effect.flatMap((chunk) => {
            if (Option.isNone(chunk) || chunk.value.byteLength === 0) return Effect.succeed(total)
            chunks.push(chunk.value)
            return take(total + chunk.value.byteLength)
          }),
        )
  return Buffer.concat(chunks, yield* take(0))
})

function parse(uri: string) {
  // Bun converts malformed percent escapes leniently, so refuse them before the conversion.
  if (uri.length > MAX_URI || /%(?![0-9A-Fa-f]{2})/.test(uri)) return undefined
  const url = URL.parse(uri)
  if (url === null || url.protocol !== "file:" || url.hostname !== "") return undefined
  const target = convert(url)
  if (target === undefined || /[\0\uFFFD]/.test(target) || !local(target)) return undefined
  const selected = selection(url.searchParams)
  // A range the URI names but that cannot be honoured is refused here, before any filesystem call: reading the whole
  // file instead would put more of it in front of a model than the message asked for.
  if (selected === "invalid") return undefined
  return { path: target, selected }
}

function convert(url: URL) {
  try {
    return fileURLToPath(url)
  } catch {
    return undefined
  }
}

// The native prompt reads `start` and `end` the same way (session/prompt.ts positiveInt).
function positiveInt(value: string | null) {
  if (value === null) return
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

// A named range requires positive `start`; an optional `end` must be positive and not before it. End-only is refused.
function selection(params: URLSearchParams): Selection | "invalid" {
  if (!params.has("start") && !params.has("end")) return undefined
  const start = positiveInt(params.get("start"))
  const end = positiveInt(params.get("end"))
  if (start === undefined || (params.has("end") && (end === undefined || end < start))) return "invalid"
  return { start, end }
}

/** Windows: drive-absolute, with no stream (`:`), wildcard or reserved character. UNC, device and drive-relative paths are not local. */
function local(target: string) {
  if (!win) return path.isAbsolute(target)
  return /^[A-Za-z]:\\/.test(target) && !/[<>"|?*:]/.test(target.slice(2))
}

const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i

/** Windows reads these names differently from how they are written: a trailing dot or space, and device names. */
function aliased(target: string) {
  return (
    win &&
    target
      .slice(3)
      .split("\\")
      .some((part) => /[. ]$/.test(part) || DEVICE.test(part.split(".")[0]))
  )
}

// Name-based and deliberately broad: a false refusal leaves a placeholder, a miss reads a secret. It checks every path
// component, so a file under a directory named for credentials is refused too. Any name that starts with `.env` is
// refused, as the project's `.env*` exclusion is.
const NAMES = [
  /^\.env/,
  /\.env$/,
  /^[._]?netrc$/,
  /^\.(npmrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/,
  /(^|[^a-z0-9])(credentials?|secrets?|passwords?|passwd|tokens?|oauth|auth|accounts?|api[-_]?keys?|private[-_]?keys?|keys?)([^a-z0-9]|$)/,
]
const DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".kube", ".azure", ".docker", ".password-store"])
// `realpath` does not expand 8.3 short names, so an alias could hide any name above.
const SHORT = /^[^.~]{1,6}~[0-9]+(\.[^.]{0,3})?$/

function sensitive(target: string) {
  return target.split(/[\\/]+/).some((part) => {
    const name = part.replace(/[. ]+$/, "").toLowerCase()
    return name !== "" && (DIRECTORIES.has(name) || NAMES.some((rule) => rule.test(name)) || (win && SHORT.test(name)))
  })
}

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i
// Types a model would be sent as text or media. Only the bytes may establish them; a stored claim cannot.
const VERIFIED = /^(?:text|image)\/|^application\/(?:pdf|x-directory)$/i

function attach(candidate: Candidate, selected: Selection, bytes: Buffer): Attached | undefined {
  const detected = Mime.detect(bytes)
  const kept = detected === "application/octet-stream" && MIME.test(candidate.mime) && !VERIFIED.test(candidate.mime)
  const mime = kept ? candidate.mime : detected
  // The same selection as a native prompt reference: text only, 1-based lines, inclusive.
  const lines = detected === "text/plain" ? selected : undefined
  const content = lines
    ? Buffer.from(
        bytes
          .toString("utf8")
          .split("\n")
          .slice(lines.start - 1, lines.end)
          .join("\n"),
      )
    : bytes
  try {
    return {
      id: candidate.id,
      status: "attached",
      attachment: FileAttachment.create({
        data: Base64.make(content.toString("base64")),
        mime,
        source: { type: "uri", uri: candidate.uri },
        ...(candidate.name === undefined ? {} : { name: candidate.name }),
        description: describe(lines, selected !== undefined),
        ...(candidate.mention === undefined ? {} : { mention: candidate.mention }),
      }),
      size: bytes.byteLength,
      bytes: content.byteLength,
      mimeSource: kept ? "candidate" : "detected",
      mimeChanged: mime !== candidate.mime,
      range: lines ? "applied" : selected === undefined ? "none" : "not-applied",
    }
  } catch {
    return undefined
  }
}

// Model-visible text. It says what the bytes are, a copy read at migration, and no more: whether the file still
// matches what it was when the message was sent is not something the migration can know.
const COPY = "read from disk when this conversation was migrated"
const NOTE = "the file may differ from how it was when this message was sent"

function describe(lines: { readonly start: number; readonly end: number | undefined } | undefined, named: boolean) {
  if (lines) {
    const span = lines.end === undefined ? `${lines.start} to the end` : `${lines.start}-${lines.end}`
    return `Lines ${span} of a copy ${COPY}; ${NOTE}.`
  }
  // A valid range with no lines to select means the bytes are not text, so the range has nothing to apply to.
  if (named)
    return `Whole-file copy ${COPY}; this message referenced a line range, which does not apply to a file that is not text, and ${NOTE}.`
  return `Copy ${COPY}; ${NOTE}.`
}
