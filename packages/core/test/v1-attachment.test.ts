import { describe, expect } from "bun:test"
import { Media } from "@opencode/ai"
import { V1Attachment } from "@opencode/core/database/v1-attachment"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { SessionMessage } from "@opencode/core/session/message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import type { FileAttachment } from "@opencode/schema/prompt"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import {
  ByteSize,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect"
import { systemError } from "effect/PlatformError"
import type { PlatformError } from "effect/PlatformError"
import { createHash } from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// Every file here is synthetic and lives in a per-test temporary directory. The helper reads real files through the
// real filesystem; faults are injected by wrapping that filesystem, never by replacing the helper's logic.

const LIMIT = V1Attachment.MAX_BYTES
const windows = process.platform === "win32"

const live = LayerNode.compile(LayerNode.group([FSUtil.node, LayerNodePlatform.filesystem]))
const { live: it } = testEffect(live)
const onWindows = windows ? it : it.skip

// Unprivileged Windows cannot create file symlinks (EPERM); directory junctions work everywhere used below.
const fileLinks = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-attach-probe-"))
  const target = path.join(dir, "target.txt")
  fs.writeFileSync(target, "x")
  const supported = (() => {
    try {
      fs.symlinkSync(target, path.join(dir, "link.txt"), "file")
      return true
    } catch {
      return false
    }
  })()
  fs.rmSync(dir, { recursive: true, force: true })
  return supported
})()
const withFileLinks = fileLinks ? it : it.skip

const DRIFT = "the file may differ from how it was when this message was sent"
const COPY = "read from disk when this conversation was migrated"
const DESCRIPTION = {
  none: `Copy ${COPY}; ${DRIFT}.`,
  span: (lines: string) => `Lines ${lines} of a copy ${COPY}; ${DRIFT}.`,
  notText: `Whole-file copy ${COPY}; this message referenced a line range, which does not apply to a file that is not text, and ${DRIFT}.`,
}

const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex")
// ASCII text of an exact byte length, so the detected type is text/plain.
const text = (size: number) => Buffer.from("line of synthetic text\n".repeat(Math.ceil(size / 23)).slice(0, size))
const put = (dir: string, name: string, content: string | Uint8Array) => {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}
const uri = (file: string, query = "") => pathToFileURL(file).href + query
const candidate = (file: string, extra: Partial<V1Attachment.Candidate> = {}): V1Attachment.Candidate => ({
  id: "part_1",
  uri: uri(file),
  mime: "text/plain",
  ...extra,
})
const attached = (result: V1Attachment.Acquisition) => {
  if (result.status !== "attached") throw new Error(`expected attached, got ${result.status}`)
  return result
}
const isOpen = (fd: number) => {
  try {
    fs.fstatSync(fd)
    return true
  } catch {
    return false
  }
}
const sandbox = () => tmpdirScoped("oc-attach-").pipe(Effect.map((dir) => dir.path))
// The link walk issues one readLink per path component; assertions about the rest of the I/O set those aside.
const io = (ops: ReadonlyArray<string>) => ops.filter((op) => op !== "readLink")
const relative = (dir: string, targets: ReadonlyArray<string>) => targets.map((target) => path.relative(dir, target))

interface Fault {
  /** Every stat reports this size, whatever the file holds. */
  readonly size?: number
  /** A read returns at most this many bytes. */
  readonly chunk?: number
  /** The first read fails with this error. */
  readonly failure?: PlatformError
  /** Completed when the first read starts; that read then never returns. */
  readonly stall?: Deferred.Deferred<void>
  /** realPath throws instead of returning an Effect. */
  readonly defect?: boolean
  /** The opened handle reports this type from its own stat. */
  readonly opened?: FileSystem.File.Type
  /** Every readLink fails with this error. */
  readonly link?: PlatformError
  /** realPath reports this path for a given one, as a drive letter standing for somewhere else would. */
  readonly canonical?: (target: string) => string | undefined
}

/** The real filesystem, with every operation recorded and the faults above applied. */
function trace(real: FileSystem.FileSystem, fault: Fault = {}) {
  const probe = {
    ops: [] as Array<string>,
    /** Every path handed to readLink, in order. */
    links: [] as Array<string>,
    requested: 0,
    returned: 0,
    fds: [] as Array<number>,
    openAtRead: [] as Array<boolean>,
  }
  const descriptor = (file: FileSystem.File) => {
    // The handle's descriptor is not part of the File interface.
    return "fd" in file && typeof file.fd === "number" ? file.fd : -1
  }
  const handle = (file: FileSystem.File) =>
    new Proxy(file, {
      get(target, key) {
        if (key === "readAlloc")
          return (size: number) => {
            probe.ops.push("file.readAlloc")
            probe.requested += size
            probe.openAtRead.push(isOpen(descriptor(target)))
            if (fault.stall) return Deferred.succeed(fault.stall, undefined).pipe(Effect.andThen(Effect.never))
            if (fault.failure) return Effect.fail(fault.failure)
            return target.readAlloc(fault.chunk === undefined ? size : Math.min(size, fault.chunk)).pipe(
              Effect.tap((chunk) =>
                Effect.sync(() => {
                  probe.returned += Option.isSome(chunk) ? chunk.value.byteLength : 0
                }),
              ),
            )
          }
        if (key === "stat")
          return Effect.suspend(() => {
            probe.ops.push("file.stat")
            return target.stat.pipe(
              Effect.map((info) => ({
                ...info,
                ...(fault.opened === undefined ? {} : { type: fault.opened }),
                ...(fault.size === undefined ? {} : { size: ByteSize.bytes(fault.size) }),
              })),
            )
          })
        // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  const files = new Proxy(real, {
    get(target, key) {
      // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding: the property is chosen at run time.
      const value: unknown = Reflect.get(target, key, target)
      if (typeof key !== "string" || typeof value !== "function") return value
      if (key === "open")
        return (...args: Parameters<FileSystem.FileSystem["open"]>) => {
          probe.ops.push("open")
          return real.open(...args).pipe(
            Effect.tap((file) =>
              Effect.sync(() => {
                probe.fds.push(descriptor(file))
              }),
            ),
            Effect.map(handle),
          )
        }
      if (key === "stat" && fault.size !== undefined) {
        const size = ByteSize.bytes(fault.size)
        return (...args: Parameters<FileSystem.FileSystem["stat"]>) => {
          probe.ops.push("stat")
          return real.stat(...args).pipe(Effect.map((info) => ({ ...info, size })))
        }
      }
      if (key === "readLink")
        return (target: string) => {
          probe.ops.push("readLink")
          probe.links.push(target)
          return fault.link ? Effect.fail(fault.link) : real.readLink(target)
        }
      if (key === "realPath" && fault.defect)
        return () => {
          probe.ops.push("realPath")
          throw new Error("synthetic defect")
        }
      if (key === "realPath" && fault.canonical) {
        const report = fault.canonical
        return (target: string) => {
          probe.ops.push("realPath")
          const reported = report(target)
          return reported === undefined ? real.realPath(target) : Effect.succeed(reported)
        }
      }
      return (...args: Array<unknown>) => {
        probe.ops.push(key)
        return value.apply(target, args)
      }
    },
  })
  return { files, probe }
}

/** An FSUtil service over the traced filesystem, and the probe that records what the helper did to it. */
const traced = (fault?: Fault) =>
  Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem
    const { files, probe } = trace(real, fault)
    const service = yield* FSUtil.Service.pipe(
      Effect.provide(FSUtil.layer.pipe(Layer.fresh, Layer.provide(Layer.succeed(FileSystem.FileSystem, files)))),
    )
    return { service, probe }
  })

const serve = <A>(effect: Effect.Effect<A, never, FSUtil.Service>, fault?: Fault) =>
  Effect.gen(function* () {
    const { service, probe } = yield* traced(fault)
    const result = yield* effect.pipe(Effect.provideService(FSUtil.Service, service))
    return { result, probe }
  })

const created = DateTime.makeUnsafe(0)
const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") })

/** Stored as the importer stores a row, read back through the native schema, then lowered for a model. */
function lower(files: ReadonlyArray<FileAttachment>) {
  const message = SessionMessage.User.make({
    id: SessionMessage.ID.make("msg_attach"),
    type: "user",
    text: "Review",
    files: [...files],
    time: { created },
  })
  const stored = Schema.decodeUnknownSync(SessionMessage.Info)(
    JSON.parse(JSON.stringify(Schema.encodeSync(SessionMessage.Info)(message))),
  )
  return toLLMMessages([stored], model)
}
// Upstream v2.4 splits `Message` by role, so `content` is a union of arrays; spreading it gives `flatMap` one element type.
const parts = (messages: ReturnType<typeof toLLMMessages>) =>
  messages.flatMap((message) => (typeof message.content === "string" ? [] : [...message.content]))

describe("V1Attachment", () => {
  describe("acquire", () => {
    it("copies the current bytes of a local file into a native inline attachment", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const body = "first line\nsecond line - \u00fcn\u00efcode\nthird line\n"
        const file = put(dir, "note.txt", body)
        const mention = { start: 0, end: 5, text: "@note" }
        const { result, probe } = yield* serve(
          V1Attachment.acquire(candidate(file, { name: "note.txt", mention }), { roots: [dir] }),
        )

        const got = attached(result)
        expect(Buffer.from(got.attachment.data, "base64").toString("utf8")).toBe(body)
        expect(got.attachment).toMatchObject({
          mime: "text/plain",
          source: { type: "uri", uri: uri(file) },
          name: "note.txt",
          mention,
          description: DESCRIPTION.none,
        })
        expect(got).toMatchObject({
          id: "part_1",
          size: Buffer.byteLength(body),
          bytes: Buffer.byteLength(body),
          mimeSource: "detected",
          mimeChanged: false,
          range: "none",
        })
        // The whole I/O contract of one successful acquisition under one root: a link check of the one component below
        // the root, resolve the file and the root, stat, open once, one short read, one EOF read.
        expect(probe.ops).toEqual([
          "readLink",
          "realPath",
          "realPath",
          "stat",
          "open",
          "file.stat",
          "file.readAlloc",
          "file.readAlloc",
        ])
      }))

    it("omits name and mention when the candidate has none", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "plain.txt", "x")
        const { result } = yield* serve(V1Attachment.acquire(candidate(file)))

        const got = attached(result)
        expect(got.attachment.name).toBeUndefined()
        expect(got.attachment.mention).toBeUndefined()
      }))

    it("finds files whose names need URI escaping and keeps the original URI", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "a b#c%d \u00e9.txt", "odd name")
        const { result } = yield* serve(V1Attachment.acquire(candidate(file)))

        const got = attached(result)
        expect(got.attachment.source).toEqual({ type: "uri", uri: uri(file) })
        expect(Buffer.from(got.attachment.data, "base64").toString("utf8")).toBe("odd name")
      }))

    it("accepts a localhost file URI", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "local.txt", "via localhost")
        const localhost = uri(file).replace("file:///", "file://localhost/")
        const { result } = yield* serve(V1Attachment.acquire(candidate(file, { uri: localhost })))

        expect(attached(result).attachment.source).toEqual({ type: "uri", uri: localhost })
      }))
  })

  describe("byte bound", () => {
    it("attaches a file of exactly the bound, and the native schema and lowerer accept it", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "exact.txt", text(LIMIT))
        const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file, { name: "exact.txt" })))

        const got = attached(result)
        expect(got.size).toBe(LIMIT)
        expect(got.bytes).toBe(LIMIT)
        expect(got.attachment.data.length).toBe(4 * Math.ceil(LIMIT / 3))
        expect(sha(Buffer.from(got.attachment.data, "base64"))).toBe(sha(fs.readFileSync(file)))
        // At most one byte beyond the bound is ever requested, and everything requested was actually read.
        expect(probe.requested).toBeLessThanOrEqual(LIMIT + 1)
        expect(probe.returned).toBe(LIMIT)

        const prefix = `\n\nAttached file: exact.txt\nDescription: ${DESCRIPTION.none}\n\n`
        const [lead, body] = parts(lower([got.attachment]))
        expect(lead).toMatchObject({ type: "text", text: "Review" })
        if (body?.type !== "text") throw new Error("expected the attachment as a text part")
        expect(body.text.length).toBe(prefix.length + LIMIT)
        expect(body.text.startsWith(prefix)).toBe(true)
        expect(sha(body.text.slice(prefix.length))).toBe(sha(fs.readFileSync(file)))
      }))

    it("refuses a file one byte over the bound without opening it", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "over.txt", text(LIMIT + 1))
        const acquired = yield* serve(V1Attachment.acquire(candidate(file)))
        const inspected = yield* serve(V1Attachment.inspect(candidate(file)))

        expect(acquired.result).toEqual({ id: "part_1", status: "oversize", size: LIMIT + 1 })
        expect(inspected.result).toEqual({ id: "part_1", status: "oversize", size: LIMIT + 1 })
        expect(io(acquired.probe.ops)).toEqual(["realPath", "stat"])
        expect(io(inspected.probe.ops)).toEqual(["realPath", "stat"])
      }))

    it("handles empty and one-byte files and the boundary neighbours", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        for (const size of [0, 1, LIMIT - 1]) {
          const file = put(dir, `size-${size}.txt`, text(size))
          const { result } = yield* serve(V1Attachment.acquire(candidate(file)))
          const got = attached(result)
          expect(got.size).toBe(size)
          expect(sha(Buffer.from(got.attachment.data, "base64"))).toBe(sha(fs.readFileSync(file)))
        }
      }))

    it("reads at most one byte past the bound when stat under-reports the size", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        // Physically over the bound; every stat claims 10 bytes. Only a bounded read can notice.
        const file = put(dir, "grown.txt", text(LIMIT + 1024 * 1024))
        const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file)), { size: 10 })

        expect(result).toEqual({ id: "part_1", status: "oversize", size: LIMIT + 1 })
        expect(probe.ops).not.toContain("readFile")
        expect(probe.requested).toBeLessThanOrEqual(LIMIT + 1)
        expect(probe.returned).toBe(LIMIT + 1)
      }))

    it("keeps reading across short reads and still bounds the total", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const small = put(dir, "short-reads.txt", text(700_000))
        const kept = yield* serve(V1Attachment.acquire(candidate(small)), { chunk: 100_000 })
        const got = attached(kept.result)
        expect(sha(Buffer.from(got.attachment.data, "base64"))).toBe(sha(fs.readFileSync(small)))
        expect(kept.probe.ops.filter((op) => op === "file.readAlloc").length).toBeGreaterThanOrEqual(8)

        const large = put(dir, "short-reads-large.txt", text(LIMIT + 1024))
        const bounded = yield* serve(V1Attachment.acquire(candidate(large)), { chunk: 100_000, size: 10 })
        expect(bounded.result).toEqual({ id: "part_1", status: "oversize", size: LIMIT + 1 })
        expect(bounded.probe.returned).toBe(LIMIT + 1)
      }))

    it("honours a caller bound and ignores an unusable one", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "twenty.txt", text(20))
        const small = yield* serve(V1Attachment.acquire(candidate(file), { limit: 19 }))
        expect(small.result).toEqual({ id: "part_1", status: "oversize", size: 20 })
        expect(io(small.probe.ops)).toEqual(["realPath", "stat"])
        expect(attached((yield* serve(V1Attachment.acquire(candidate(file), { limit: 20 }))).result).size).toBe(20)
        for (const limit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
          expect(attached((yield* serve(V1Attachment.acquire(candidate(file), { limit }))).result).size).toBe(20)
      }))

    it("refuses when the opened handle is not a regular file", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "swapped.txt", "now a directory, as far as the handle can tell")
        const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file)), { opened: "Directory" })

        expect(result).toEqual({ id: "part_1", status: "not-file" })
        expect(probe.ops).not.toContain("file.readAlloc")
        expect(isOpen(probe.fds[0])).toBe(false)
      }))
  })

  describe("type", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0xff])
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0xff, 0xfe])
    const binary = Buffer.from([0x00, 0xff, 0x00, 0xff, 0x01, 0xfe])
    // ACF: upstream #63822 (e6fc58886a) detects a bitmap only from a valid header, so text that starts with "BM" stays
    // text. This is the OS/2 bitmap header from mime.test.ts, standing for the file the test calls a bmp signature.
    const bmp = Buffer.from("424d1e000000000000001a0000000c000000010001000100180000000000", "hex")
    const table: Array<{
      name: string
      bytes: Uint8Array
      stored: string
      mime: string
      source: "detected" | "candidate"
    }> = [
      {
        name: "text under a structured type",
        bytes: Buffer.from("{}\n"),
        stored: "application/json",
        mime: "text/plain",
        source: "detected",
      },
      {
        name: "text under its own type",
        bytes: Buffer.from("hi\n"),
        stored: "text/plain",
        mime: "text/plain",
        source: "detected",
      },
      { name: "empty file", bytes: Buffer.alloc(0), stored: "text/plain", mime: "text/plain", source: "detected" },
      {
        name: "png signature under a generic type",
        bytes: png,
        stored: "application/octet-stream",
        mime: "image/png",
        source: "detected",
      },
      { name: "bmp signature", bytes: bmp, stored: "image/bmp", mime: "image/bmp", source: "detected" },
      {
        name: "binary under a type the bytes cannot show",
        bytes: zip,
        stored: "application/zip",
        mime: "application/zip",
        source: "candidate",
      },
      {
        name: "binary claimed as an image",
        bytes: binary,
        stored: "image/png",
        mime: "application/octet-stream",
        source: "detected",
      },
      {
        name: "binary claimed as text",
        bytes: binary,
        stored: "text/plain",
        mime: "application/octet-stream",
        source: "detected",
      },
      {
        name: "binary claimed as pdf",
        bytes: binary,
        stored: "application/pdf",
        mime: "application/octet-stream",
        source: "detected",
      },
      {
        name: "binary under a malformed type",
        bytes: binary,
        stored: "not a mime",
        mime: "application/octet-stream",
        source: "detected",
      },
    ]

    for (const row of table)
      it(`decides the type for ${row.name} and reports it`, () =>
        Effect.gen(function* () {
          const dir = yield* sandbox()
          const file = put(dir, "subject.dat", row.bytes)
          const { result } = yield* serve(V1Attachment.acquire(candidate(file, { mime: row.stored })))

          const got = attached(result)
          expect(got.attachment.mime).toBe(row.mime)
          expect(got.mimeSource).toBe(row.source)
          expect(got.mimeChanged).toBe(row.mime !== row.stored)
          expect(Buffer.from(got.attachment.data, "base64").equals(Buffer.from(row.bytes))).toBe(true)
        }))

    it("stores every type natively and lowers only what the lowerer sends", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const [note, picture, bundle, bitmap, fake] = [
          put(dir, "note.txt", "visible text\n"),
          put(dir, "picture.png", png),
          put(dir, "bundle.zip", zip),
          put(dir, "bitmap.bmp", bmp),
          put(dir, "fake.png", binary),
        ]
        const results = yield* Effect.forEach(
          [
            candidate(note, { id: "a", name: "note.txt" }),
            candidate(picture, { id: "b", name: "picture.png", mime: "image/png" }),
            candidate(bundle, { id: "c", name: "bundle.zip", mime: "application/zip" }),
            candidate(bitmap, { id: "d", name: "bitmap.bmp", mime: "image/bmp" }),
            candidate(fake, { id: "e", name: "fake.png", mime: "image/png" }),
          ],
          (item) => serve(V1Attachment.acquire(item)).pipe(Effect.map((run) => attached(run.result))),
        )

        // The stored message decodes through the native schema (lower() does this) and lowers as follows.
        const lowered = parts(lower(results.map((item) => item.attachment)))
        expect(lowered.filter((part) => part.type === "text").map((part) => part.text)).toEqual([
          "Review",
          `\n\nAttached file: note.txt\nDescription: ${DESCRIPTION.none}\n\nvisible text\n`,
          `Attached file: ${fileURLToPath(uri(picture))}`,
        ])
        expect(lowered.filter((part) => part.type === "media")).toEqual([
          expect.objectContaining({
            media: Media.base64(results[1].attachment.data, "image/png"),
            filename: "picture.png",
          }),
        ])
        // Stored, not sent: neither the archive nor the bitmap nor the corrupt "image" reaches a model.
        expect(results.map((item) => item.attachment.mime)).toEqual([
          "text/plain",
          "image/png",
          "application/zip",
          "image/bmp",
          "application/octet-stream",
        ])
      }))
  })

  describe("line ranges", () => {
    const rows = Array.from({ length: 10 }, (_, index) => `row ${index + 1}`).join("\n") + "\n"
    // Each valid selector here has a near-identical invalid one in `refused` below; the pairs tell the two apart.
    const selected = [
      { query: "?start=3&end=5", body: "row 3\nrow 4\nrow 5", description: DESCRIPTION.span("3-5") },
      { query: "?start=2&end=3", body: "row 2\nrow 3", description: DESCRIPTION.span("2-3") },
      { query: "?start=2&end=3&unrelated=1", body: "row 2\nrow 3", description: DESCRIPTION.span("2-3") },
      { query: "?start=2&end=2", body: "row 2", description: DESCRIPTION.span("2-2") },
      {
        query: "?start=2",
        body: "row 2\nrow 3\nrow 4\nrow 5\nrow 6\nrow 7\nrow 8\nrow 9\nrow 10\n",
        description: DESCRIPTION.span("2 to the end"),
      },
      { query: "?start=9", body: "row 9\nrow 10\n", description: DESCRIPTION.span("9 to the end") },
      { query: "?start=99", body: "", description: DESCRIPTION.span("99 to the end") },
      { query: "?start=1&end=1#fragment", body: "row 1", description: DESCRIPTION.span("1-1") },
    ]
    for (const row of selected)
      it(`selects lines for ${row.query}, as a native prompt reference does`, () =>
        Effect.gen(function* () {
          const dir = yield* sandbox()
          const file = put(dir, "rows.txt", rows)
          const named = uri(file, row.query)
          const { result } = yield* serve(V1Attachment.acquire(candidate(file, { uri: named })))

          const got = attached(result)
          expect(Buffer.from(got.attachment.data, "base64").toString("utf8")).toBe(row.body)
          expect(got).toMatchObject({
            range: "applied",
            size: Buffer.byteLength(rows),
            bytes: Buffer.byteLength(row.body),
          })
          expect(got.attachment.description).toBe(row.description)
          // The URI is kept exactly, query and fragment included.
          expect(got.attachment.source).toEqual({ type: "uri", uri: named })
        }))

    // A range the URI names but that cannot be honoured: reading the whole file instead would put more of it in front
    // of a model than the message asked for, so the reference is refused as it stands.
    const refused = [
      "?start=2&end=oops",
      "?start=oops&end=3",
      "?start=3&end=2",
      "?start=3&end=2#fragment",
      "?start=5&end=3",
      "?end=4",
      "?start=x",
      "?start=",
      "?start=0",
      "?start=-1",
      "?start=1.5",
      "?start=2&end=",
      "?start=2&end=0",
    ]
    it("refuses a range it cannot honour as invalid-uri, before any filesystem call", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        // Both files exist, so a guard that failed would visibly attach one of them.
        const textFile = put(dir, "rows.txt", rows)
        const binaryFile = put(dir, "picture.dat", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0a]))
        for (const file of [textFile, binaryFile])
          for (const query of refused) {
            const acquired = yield* serve(V1Attachment.acquire(candidate(file, { uri: uri(file, query) })))
            const inspected = yield* serve(V1Attachment.inspect(candidate(file, { uri: uri(file, query) })))
            const expected = {
              query,
              result: { id: "part_1", status: "invalid-uri" as const },
              ops: [] as Array<string>,
            }
            expect({ query, result: acquired.result, ops: acquired.probe.ops }).toEqual(expected)
            expect({ query, result: inspected.result, ops: inspected.probe.ops }).toEqual(expected)
          }
      }))

    it("counts a refused range as invalid-uri, next to the near-identical ranges it can honour", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "rows.txt", rows)
        const queries = ["?start=2&end=3", "?start=2", "?start=2&end=oops", "?start=oops&end=3", "?start=3&end=2"]
        const { result, probe } = yield* serve(
          V1Attachment.preflight(
            queries.map((query, index) => candidate(file, { id: `range_${index}`, uri: uri(file, query) })),
          ),
        )

        expect(result.results.map((item) => `${item.id}:${item.status}`)).toEqual([
          "range_0:eligible",
          "range_1:eligible",
          "range_2:invalid-uri",
          "range_3:invalid-uri",
          "range_4:invalid-uri",
        ])
        expect(result.counts["invalid-uri"]).toBe(3)
        expect(result.counts.eligible).toBe(2)
        // Only the two ranges that can be honoured reached the filesystem, and nothing was opened.
        expect(probe.ops.filter((op) => op === "realPath")).toHaveLength(2)
        expect(probe.ops).not.toContain("open")
      }))

    it("keeps carriage returns, as the native split on newlines does", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "crlf.txt", "a\r\nb\r\nc\r\n")
        const { result } = yield* serve(V1Attachment.acquire(candidate(file, { uri: uri(file, "?start=2&end=2") })))

        expect(Buffer.from(attached(result).attachment.data, "base64").toString("utf8")).toBe("b\r")
      }))

    it("attaches the bytes of a file that is not text for a valid range, and says the range does not apply", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0a, 0x0a, 0x0a])
        const file = put(dir, "picture.dat", bytes)
        const { result } = yield* serve(V1Attachment.acquire(candidate(file, { uri: uri(file, "?start=1&end=2") })))

        const got = attached(result)
        expect(got).toMatchObject({ range: "not-applied", bytes: bytes.byteLength })
        expect(got.attachment.mime).toBe("image/png")
        expect(got.attachment.description).toBe(DESCRIPTION.notText)
      }))
  })

  describe("statuses from the filesystem", () => {
    it("reports a missing file without opening anything", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const target = path.join(dir, "absent.txt")
        const acquired = yield* serve(V1Attachment.acquire(candidate(target)))
        const inspected = yield* serve(V1Attachment.inspect(candidate(target)))

        expect(acquired.result).toEqual({ id: "part_1", status: "missing" })
        expect(inspected.result).toEqual({ id: "part_1", status: "missing" })
        // The link walk finds it missing itself, so nothing that follows links is ever called.
        expect(io(acquired.probe.ops)).toEqual([])
        expect(acquired.probe.links.at(-1)).toBe(target)
      }))

    // Effect reports ENOTDIR as NotFound on Windows; the POSIX mapping has not been verified here.
    onWindows("reports a path through a file as missing", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "present.txt", "here")
        const { result } = yield* serve(V1Attachment.acquire(candidate(path.join(file, "child.txt"))))

        expect(result).toEqual({ id: "part_1", status: "missing" })
      }),
    )

    it("refuses a directory without listing or opening it", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        put(dir, "folder/inside.txt", "inside")
        const target = path.join(dir, "folder")
        const acquired = yield* serve(V1Attachment.acquire(candidate(target)))
        const inspected = yield* serve(V1Attachment.inspect(candidate(target)))

        expect(acquired.result).toEqual({ id: "part_1", status: "not-file" })
        expect(inspected.result).toEqual({ id: "part_1", status: "not-file" })
        expect(io(acquired.probe.ops)).toEqual(["realPath", "stat"])
      }))

    it("inspects metadata only", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "known.txt", text(1234))
        const { result, probe } = yield* serve(V1Attachment.inspect(candidate(file)))

        expect(result).toEqual({ id: "part_1", status: "eligible", size: 1234 })
        expect(io(probe.ops)).toEqual(["realPath", "stat"])
      }))

    it("maps a read failure to unreadable and a vanished file to missing, closing the handle both times", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "flaky.txt", "bytes")
        const denied = systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readAlloc" })
        const vanished = systemError({ _tag: "NotFound", module: "FileSystem", method: "readAlloc" })
        const first = yield* serve(V1Attachment.acquire(candidate(file)), { failure: denied })
        const second = yield* serve(V1Attachment.acquire(candidate(file)), { failure: vanished })

        expect(first.result).toEqual({ id: "part_1", status: "unreadable" })
        expect(second.result).toEqual({ id: "part_1", status: "missing" })
        for (const run of [first, second]) {
          expect(run.probe.openAtRead).toEqual([true])
          expect(isOpen(run.probe.fds[0])).toBe(false)
        }
      }))

    it("turns a throwing filesystem into unreadable instead of throwing", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "any.txt", "x")
        const acquired = yield* serve(V1Attachment.acquire(candidate(file)), { defect: true })
        const inspected = yield* serve(V1Attachment.inspect(candidate(file)), { defect: true })

        expect(acquired.result).toEqual({ id: "part_1", status: "unreadable" })
        expect(inspected.result).toEqual({ id: "part_1", status: "unreadable" })
      }))
  })

  describe("handles", () => {
    it("closes the descriptor after success and after an oversize read, and proves the probe can tell", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const small = put(dir, "small.txt", "small")
        const large = put(dir, "large.txt", text(LIMIT + 64))
        const ok = yield* serve(V1Attachment.acquire(candidate(small)))
        const over = yield* serve(V1Attachment.acquire(candidate(large)), { size: 10 })

        expect(attached(ok.result).size).toBe(5)
        expect(over.result.status).toBe("oversize")
        for (const run of [ok, over]) {
          // Positive control: the descriptor is open while it is read. Negative: it is closed afterwards.
          expect(run.probe.openAtRead.every(Boolean)).toBe(true)
          expect(run.probe.fds).toHaveLength(1)
          expect(isOpen(run.probe.fds[0])).toBe(false)
        }
      }))

    it("closes the descriptor when the read is interrupted", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "stalled.txt", "never finishes")
        const started = yield* Deferred.make<void>()
        const { service, probe } = yield* traced({ stall: started })
        const fiber = yield* V1Attachment.acquire(candidate(file)).pipe(
          Effect.provideService(FSUtil.Service, service),
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.await(started)
        expect(probe.openAtRead).toEqual([true])
        yield* Fiber.interrupt(fiber)

        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
        expect(isOpen(probe.fds[0])).toBe(false)
      }))
  })

  describe("protected paths", () => {
    const names = [
      ".env",
      ".ENV",
      ".env.local",
      ".envrc",
      ".env-prod",
      ".envExample",
      ".ENV_LOCAL",
      ".environment",
      ".envs/readme.txt",
      "prod.env",
      "auth.json",
      "mcp-auth.json",
      "accounts.json",
      "my-token.txt",
      "credentials.json",
      "client_secret.json",
      "api_key.txt",
      "keys.txt",
      "id_rsa",
      "server.pem",
      "signing.key",
      ".netrc",
      ".npmrc",
      ".git-credentials",
      ".ssh/config",
      ".aws/config",
      "credentials/readme.txt",
    ]
    it("refuses credential-like names before any filesystem call, even for files that exist", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const canary = "SYNTHETIC-CANARY-CONTENT-7f3a"
        for (const name of names) {
          const file = put(dir, name, canary)
          const acquired = yield* serve(V1Attachment.acquire(candidate(file)))
          const inspected = yield* serve(V1Attachment.inspect(candidate(file)))
          expect({ name, result: acquired.result, ops: acquired.probe.ops }).toEqual({
            name,
            result: { id: "part_1", status: "protected" },
            ops: [],
          })
          expect({ name, result: inspected.result, ops: inspected.probe.ops }).toEqual({
            name,
            result: { id: "part_1", status: "protected" },
            ops: [],
          })
          expect(JSON.stringify([acquired.result, inspected.result])).not.toContain(canary)
        }
      }))

    it("refuses names that cannot be created on every platform from their URI alone", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const uriOnly = [
          ".env.",
          ".env ",
          ".ENV-PROD",
          ".EnvExample",
          "AUTH.JSON",
          ".Env.Local",
          "a/.ssh/b.txt",
          "keys",
          "token",
        ]
        for (const name of uriOnly) {
          const { result, probe } = yield* serve(V1Attachment.acquire(candidate(path.join(dir, name))))
          expect({ name, result, ops: probe.ops }).toEqual({
            name,
            result: { id: "part_1", status: "protected" },
            ops: [],
          })
        }
      }))

    it("does not refuse look-alike names that merely contain a sensitive word", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const harmless = [
          "author.txt",
          "authentic.md",
          "keyboard.txt",
          "monkey.txt",
          "tokenizer.ts",
          "secretary.txt",
          "passport.txt",
          "accountant.txt",
          // Close to `.env*` but not starting with `.env`, and not ending in `.env`.
          "env.txt",
          "denv.txt",
          "environment.txt",
          "envelope.txt",
          "a.env.txt",
          "venv/readme.txt",
          ".venv/readme.txt",
        ]
        for (const name of harmless) {
          const file = put(dir, name, "fine")
          const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file)))
          // The same recorder that shows no operations above shows them here: the probe is not blind.
          expect({ name, status: result.status, touched: probe.ops.length > 0 }).toEqual({
            name,
            status: "attached",
            touched: true,
          })
        }
      }))
  })

  // realPath, stat and open all follow links, and a link can lead to another machine. A path that crosses a link is
  // refused by a walk with readLink, which reports a link without following it.
  describe("links", () => {
    const link = (dir: string, target: string, name = "shortcut") => {
      const at = path.join(dir, name)
      fs.symlinkSync(target, at, "junction")
      return at
    }
    // Remove the link itself before the sandbox goes: a junction with rmdir on Windows, a symlink with unlink elsewhere.
    const unlink = (at: string) => (windows ? fs.rmdirSync(at) : fs.unlinkSync(at))

    it("refuses a path that crosses a link without calling anything that follows one", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "store/plain/inside.txt", "SYNTHETIC-CANARY-CONTENT-7f3a")
        const at = link(dir, path.dirname(file))
        const through = path.join(at, "inside.txt")
        // Controls: the fixture is a real link, and a call that follows links does reach the file through it.
        expect(path.resolve(fs.readlinkSync(at)).toLowerCase()).toBe(path.dirname(file).toLowerCase())
        expect(fs.realpathSync(through).toLowerCase()).toBe(file.toLowerCase())

        const rooted = yield* serve(V1Attachment.acquire(candidate(through), { roots: [dir] }))
        const unrestricted = yield* serve(V1Attachment.inspect(candidate(through)))
        const itself = yield* serve(V1Attachment.acquire(candidate(at), { roots: [dir] }))

        for (const run of [rooted, unrestricted, itself]) {
          expect(run.result).toEqual({ id: "part_1", status: "protected" })
          // Only readLink was called, and it stopped at the link: the component below it was never probed.
          expect(run.probe.ops.every((op) => op === "readLink")).toBe(true)
          expect(run.probe.links.at(-1)).toBe(at)
          expect(run.probe.links).not.toContain(through)
        }
        expect(relative(dir, rooted.probe.links)).toEqual(["shortcut"])
        unlink(at)
      }))

    it("checks each component below the root once, shallowest first, and nothing at or above it", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "a/b/c.txt", "x")
        const rooted = yield* serve(V1Attachment.inspect(candidate(file), { roots: [dir] }))
        const unrestricted = yield* serve(V1Attachment.inspect(candidate(file)))

        expect(rooted.result.status).toBe("eligible")
        expect(relative(dir, rooted.probe.links)).toEqual(["a", path.join("a", "b"), path.join("a", "b", "c.txt")])
        // Without roots every component is checked, from the first below the drive root down to the file.
        const all = unrestricted.probe.links
        expect(all.at(-1)).toBe(file)
        expect(all).toHaveLength(path.relative(path.parse(file).root, file).split(path.sep).length)
        expect(all.slice(1).every((next, index) => path.dirname(next) === all[index])).toBe(true)
      }))

    it("follows a link at or above an approved root, which is the caller's choice", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        put(dir, "real/project/file.txt", "inside the project")
        const view = link(dir, path.join(dir, "real"), "view")
        const root = path.join(view, "project")
        const file = path.join(root, "file.txt")
        const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file), { roots: [root] }))

        expect(attached(result).size).toBe(18)
        expect(relative(root, probe.links)).toEqual(["file.txt"])
        unlink(view)
      }))

    it("refuses without following when a link check fails, and reports a vanished component as missing", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "present.txt", "x")
        const denied = systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readLink" })
        const vanished = systemError({ _tag: "NotFound", module: "FileSystem", method: "readLink" })
        const first = yield* serve(V1Attachment.acquire(candidate(file)), { link: denied })
        const second = yield* serve(V1Attachment.acquire(candidate(file)), { link: vanished })

        expect(first.result).toEqual({ id: "part_1", status: "unreadable" })
        expect(second.result).toEqual({ id: "part_1", status: "missing" })
        for (const run of [first, second]) expect(run.probe.ops).toEqual(["readLink"])
      }))

    // readlink answers EINVAL for a component that is not a link. Only an Unknown failure whose cause carries that code
    // lets the walk go on; any other cause, code or tag stops it as unreadable.
    it("takes readlink's failure as not-a-link only when its cause has code EINVAL", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "present.txt", "x")
        const unknown = (cause: unknown) =>
          systemError({ _tag: "Unknown", module: "FileSystem", method: "readLink", cause })
        const cases: ReadonlyArray<readonly [string, PlatformError]> = [
          ["an error with code EINVAL", unknown(Object.assign(new Error("not a link"), { code: "EINVAL" }))],
          ["an object that inherits code EINVAL", unknown(Object.create({ code: "EINVAL" }))],
          ["no cause", systemError({ _tag: "Unknown", module: "FileSystem", method: "readLink" })],
          ["an undefined cause", unknown(undefined)],
          ["a null cause", unknown(null)],
          ["the string EINVAL", unknown("EINVAL")],
          ["a number", unknown(22)],
          ["an error with another code", unknown(Object.assign(new Error("denied"), { code: "EPERM" }))],
          ["an error without a code", unknown(new Error("no code"))],
          [
            "another tag with code EINVAL",
            systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readLink",
              cause: Object.assign(new Error("not a link"), { code: "EINVAL" }),
            }),
          ],
        ]
        const seen: Record<string, string> = {}
        for (const [name, link] of cases)
          seen[name] = (yield* serve(V1Attachment.inspect(candidate(file)), { link })).result.status

        expect(seen).toEqual({
          "an error with code EINVAL": "eligible",
          "an object that inherits code EINVAL": "eligible",
          "no cause": "unreadable",
          "an undefined cause": "unreadable",
          "a null cause": "unreadable",
          "the string EINVAL": "unreadable",
          "a number": "unreadable",
          "an error with another code": "unreadable",
          "an error without a code": "unreadable",
          "another tag with code EINVAL": "unreadable",
        })
      }))

    it("repeats the checks on the path the filesystem says it would open", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "root/where.txt", "x")
        const root = path.join(dir, "root")
        const cases: Array<{ name: string; reported: string; status: V1Attachment.Refusal; resolved: number }> = [
          {
            name: "a credential name",
            reported: path.join(dir, "elsewhere", ".ssh", "config"),
            status: "protected",
            resolved: 1,
          },
          {
            name: "a place outside the roots",
            reported: path.join(dir, "elsewhere", "other.txt"),
            status: "outside-roots",
            resolved: 2,
          },
          { name: "a network form", reported: "\\\\server\\share\\x.txt", status: "invalid-uri", resolved: 1 },
        ]
        for (const item of cases) {
          const { result, probe } = yield* serve(V1Attachment.acquire(candidate(file), { roots: [root] }), {
            canonical: (target) => (target === file ? item.reported : undefined),
          })
          // Refused after resolving, and before anything is statted or opened.
          expect({ name: item.name, result, ops: io(probe.ops) }).toEqual({
            name: item.name,
            result: { id: "part_1", status: item.status },
            ops: Array.from({ length: item.resolved }, () => "realPath"),
          })
        }
      }))

    withFileLinks("refuses a file link, whatever it points to", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const target = put(dir, "store/plain.txt", "x")
        fs.symlinkSync(target, path.join(dir, "innocent.txt"), "file")
        const { result, probe } = yield* serve(
          V1Attachment.acquire(candidate(path.join(dir, "innocent.txt")), { roots: [dir] }),
        )

        expect(result).toEqual({ id: "part_1", status: "protected" })
        expect(probe.ops).toEqual(["readLink"])
      }),
    )
  })

  describe("invalid URIs", () => {
    // The escapes and the long name are built on a real absolute path, so the rule they target is the only thing that
    // can refuse them. A POSIX-style path would already fail on Windows for having no drive letter.
    const real = pathToFileURL(path.join(os.tmpdir(), "x")).href
    const everywhere = [
      "",
      "not a url",
      "relative/path.txt",
      "http://example.test/x.txt",
      "https://example.test/x.txt",
      "data:text/plain;base64,aGk=",
      "file://server/share/x.txt",
      "file://./pipe/x",
      "file://user@host/x.txt",
      `${real}%00.txt`,
      `${real}%ZZ.txt`,
      `${real}%E0%A4%A.txt`,
      `${real}%2Fb.txt`,
      `${real}${"a".repeat(33 * 1024)}`,
    ]
    it("refuses what is not a local file URI before any filesystem call", () =>
      Effect.gen(function* () {
        for (const value of everywhere) {
          const acquired = yield* serve(V1Attachment.acquire({ id: "part_1", uri: value, mime: "text/plain" }))
          const inspected = yield* serve(V1Attachment.inspect({ id: "part_1", uri: value, mime: "text/plain" }))
          const shown = value.slice(0, 40)
          expect({ shown, result: acquired.result, ops: acquired.probe.ops }).toEqual({
            shown,
            result: { id: "part_1", status: "invalid-uri" },
            ops: [],
          })
          expect({ shown, result: inspected.result, ops: inspected.probe.ops }).toEqual({
            shown,
            result: { id: "part_1", status: "invalid-uri" },
            ops: [],
          })
        }
      }))

    const windowsOnly = [
      "file:///etc/passwd",
      "file:///C:/dir/x.txt::$DATA",
      "file:///C:/dir/x.txt:stream",
      "file:///C:/CON",
      "file:///C:/dir/NUL.txt",
      "file:///C:/dir/x.txt.",
      "file:///C:/dir/x.txt%20",
      "file:///C:/dir./x.txt",
      "file:///C:/dir/a%2A.txt",
      "file:///C:/dir/a%3F.txt",
      "file:///C:/dir/a%5Cb.txt",
      "file:////server/share/x.txt",
      "file:relative.txt",
    ]
    onWindows("refuses Windows device, stream, alias, wildcard and network forms before any filesystem call", () =>
      Effect.gen(function* () {
        for (const value of windowsOnly) {
          const { result, probe } = yield* serve(V1Attachment.acquire({ id: "part_1", uri: value, mime: "text/plain" }))
          expect({ value, result, ops: probe.ops }).toEqual({
            value,
            result: { id: "part_1", status: "invalid-uri" },
            ops: [],
          })
        }
      }),
    )

    onWindows("refuses an 8.3 short name, which could hide a protected name", () =>
      Effect.gen(function* () {
        const { result, probe } = yield* serve(
          V1Attachment.acquire({ id: "part_1", uri: "file:///C:/dir/ENVFIL~1", mime: "text/plain" }),
        )
        expect({ result, ops: probe.ops }).toEqual({ result: { id: "part_1", status: "protected" }, ops: [] })
      }),
    )
  })

  describe("approved roots", () => {
    const layout = (dir: string) => {
      const inside = put(dir, "root/inside.txt", "inside")
      const outside = put(dir, "elsewhere/outside.txt", "OUTSIDE-CANARY")
      const sibling = put(dir, "root-evil/sibling.txt", "SIBLING-CANARY")
      return { root: path.join(dir, "root"), inside, outside, sibling }
    }

    it("reads inside a root and nowhere else", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const { root, inside } = layout(dir)
        const { result } = yield* serve(V1Attachment.acquire(candidate(inside), { roots: [root] }))

        expect(attached(result).size).toBe(6)
      }))

    it("refuses outside a root from the path text alone, even when the file exists", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const { root, outside, sibling } = layout(dir)
        const cases: Array<{ file: string; roots: ReadonlyArray<string> }> = [
          { file: outside, roots: [root] },
          { file: sibling, roots: [root] },
          { file: layout(dir).inside, roots: [] },
          { file: layout(dir).inside, roots: ["relative/root"] },
        ]
        for (const item of cases) {
          const acquired = yield* serve(V1Attachment.acquire(candidate(item.file), { roots: item.roots }))
          const inspected = yield* serve(V1Attachment.inspect(candidate(item.file), { roots: item.roots }))
          expect({ result: acquired.result, ops: acquired.probe.ops }).toEqual({
            result: { id: "part_1", status: "outside-roots" },
            ops: [],
          })
          expect({ result: inspected.result, ops: inspected.probe.ops }).toEqual({
            result: { id: "part_1", status: "outside-roots" },
            ops: [],
          })
        }
      }))

    onWindows("compares roots without regard to case", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const { root, inside } = layout(dir)
        const { result } = yield* serve(V1Attachment.acquire(candidate(inside), { roots: [root.toUpperCase()] }))

        expect(attached(result).size).toBe(6)
      }),
    )
  })

  describe("source files and output", () => {
    it("leaves the source file and its directory exactly as they were", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const file = put(dir, "keep.txt", text(50_000))
        const before = { hash: sha(fs.readFileSync(file)), stat: fs.statSync(file), names: fs.readdirSync(dir).sort() }
        yield* serve(V1Attachment.acquire(candidate(file)))
        yield* serve(V1Attachment.inspect(candidate(file)))

        const after = fs.statSync(file)
        expect(sha(fs.readFileSync(file))).toBe(before.hash)
        expect(after.size).toBe(before.stat.size)
        expect(after.mtimeMs).toBe(before.stat.mtimeMs)
        expect(fs.readdirSync(dir).sort()).toEqual(before.names)
      }))

    it("puts no path, content or error value in any result or log, except the attachment's own fields", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const marker = "zq9canarypath"
        const content = "ZQ9-CONTENT-CANARY"
        const readable = put(dir, `${marker}/readable.txt`, content)
        const big = put(dir, `${marker}/big.txt`, text(LIMIT + 1))
        const secret = put(dir, `${marker}/.env`, content)
        const root = path.join(dir, "approved")
        fs.mkdirSync(root)
        const output: Array<unknown> = []
        const logs = Logger.layer([
          Logger.map(Logger.formatStructured, (entry) => {
            output.push(entry)
          }),
        ])
        const candidates = [
          candidate(readable, { id: "attached" }),
          candidate(big, { id: "oversize" }),
          candidate(secret, { id: "protected" }),
          candidate(path.join(dir, marker, "absent.txt"), { id: "missing" }),
          candidate(path.join(dir, marker), { id: "directory" }),
          { id: "invalid", uri: `http://example.test/${marker}`, mime: "text/plain" },
        ]

        const { result: acquired } = yield* serve(
          Effect.forEach(candidates, (item) => V1Attachment.acquire(item, { roots: [path.join(dir, marker)] })).pipe(
            Effect.provide(logs),
            Effect.provideService(References.MinimumLogLevel, "All"),
          ),
        )
        const { result: outside } = yield* serve(
          V1Attachment.acquire(candidate(readable, { id: "outside" }), { roots: [root] }).pipe(
            Effect.provide(logs),
            Effect.provideService(References.MinimumLogLevel, "All"),
          ),
        )
        const { result: preflight } = yield* serve(
          V1Attachment.preflight(candidates, { roots: [path.join(dir, marker)] }).pipe(
            Effect.provide(logs),
            Effect.provideService(References.MinimumLogLevel, "All"),
          ),
        )

        const leaks = (value: unknown) =>
          [marker, content, dir].filter((needle) => JSON.stringify(value)?.includes(needle))
        expect(output).toEqual([])
        expect(acquired.map((item) => item.status)).toEqual([
          "attached",
          "oversize",
          "protected",
          "missing",
          "not-file",
          "invalid-uri",
        ])
        // Only an attached result carries the file's own fields; every other field is a fixed status or a number.
        expect(Object.keys(acquired[0]).sort()).toEqual(
          ["attachment", "bytes", "id", "mimeChanged", "mimeSource", "range", "size", "status"].sort(),
        )
        expect(leaks({ ...acquired[0], attachment: undefined })).toEqual([])
        expect(leaks(acquired.slice(1))).toEqual([])
        expect(leaks(outside)).toEqual([])
        expect(leaks(preflight)).toEqual([])
        expect(acquired[1]).toEqual({ id: "oversize", status: "oversize", size: LIMIT + 1 })
      }))
  })

  describe("preflight", () => {
    it("counts every status and sums the eligible sizes without reading any file", () =>
      Effect.gen(function* () {
        const dir = yield* sandbox()
        const root = path.join(dir, "root")
        const first = put(dir, "root/one.txt", text(10))
        const second = put(dir, "root/two.txt", text(20))
        const large = put(dir, "root/large.txt", text(101))
        const secret = put(dir, "root/.env", "x")
        const outside = put(dir, "outside.txt", "x")
        fs.mkdirSync(path.join(root, "folder"))
        const { result, probe } = yield* serve(
          V1Attachment.preflight(
            [
              candidate(first, { id: "a" }),
              candidate(path.join(root, "absent.txt"), { id: "b" }),
              candidate(large, { id: "c" }),
              candidate(secret, { id: "d" }),
              candidate(outside, { id: "e" }),
              { id: "f", uri: "http://example.test/x", mime: "text/plain" },
              candidate(path.join(root, "folder"), { id: "g" }),
              candidate(second, { id: "h" }),
            ],
            { roots: [root], limit: 100 },
          ),
        )

        expect(result.results.map((item) => `${item.id}:${item.status}`)).toEqual([
          "a:eligible",
          "b:missing",
          "c:oversize",
          "d:protected",
          "e:outside-roots",
          "f:invalid-uri",
          "g:not-file",
          "h:eligible",
        ])
        expect(result.counts).toEqual({
          eligible: 2,
          missing: 1,
          oversize: 1,
          protected: 1,
          "outside-roots": 1,
          "invalid-uri": 1,
          "not-file": 1,
          unreadable: 0,
        })
        expect(result.bytes).toBe(30)
        expect(probe.ops.filter((op) => op === "open" || op.startsWith("file."))).toEqual([])
      }))
  })
})
