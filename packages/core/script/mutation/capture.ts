// Ported from v1 packages/opencode/script/mutation-capture.ts (acf-main e4c62d309f) for CP-ocp-056 TEST-01.
// Unchanged in substance: the durable dirty-target capture, armed records and fail-closed recovery.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"

// A capture lives in this worktree's private gitdir, outside both the mutated tree and shared OS
// temp. Publication is staging-directory -> active-directory rename. Each mutant then publishes an
// immutable armed record containing its exact expected bytes BEFORE touching a source. Recovery may
// overwrite only bytes equal to that record; any third value is a concurrent edit and fails closed.
export namespace MutationCapture {
  const format = 1 as const
  const dirname = "opencode-mutation-harness"
  const filename = "capture.json"
  const armedname = "armed.json"

  type FileRecord = {
    readonly file: string
    readonly sha256: string
    readonly data: string
  }

  type CaptureRecord = {
    readonly format: typeof format
    readonly id: string
    readonly root: string
    readonly pid: number
    readonly files: readonly FileRecord[]
  }

  type ArmedRecord = {
    readonly format: typeof format
    readonly capture: string
    readonly mutant: string
    readonly files: readonly FileRecord[]
  }

  export type Active = {
    readonly directory: string
    readonly record: CaptureRecord
    readonly originals: ReadonlyMap<string, Buffer>
  }

  export type CreateInput = {
    readonly root: string
    readonly gitdir: string
    readonly files: ReadonlyMap<string, Buffer>
  }

  export type RecoverInput = {
    readonly root: string
    readonly gitdir: string
  }

  const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)

  function fail(message: string): never {
    throw new Error(`mutation capture: ${message}`)
  }

  function location(root: string, file: string) {
    if (file.length === 0 || file.includes("\\") || file.startsWith("/")) fail(`unsafe target path: ${file}`)
    if (file.split("/").some((part) => part === "" || part === "." || part === ".."))
      fail(`unsafe target path: ${file}`)
    const result = resolve(root, file)
    const suffix = relative(root, result)
    if (suffix === "" || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))
      fail(`target escapes worktree: ${file}`)
    return result
  }

  function decode(entry: FileRecord) {
    const data = Buffer.from(entry.data, "base64")
    if (data.toString("base64") !== entry.data) fail(`non-canonical base64 for ${entry.file}`)
    if (hash(data) !== entry.sha256) fail(`stored hash mismatch for ${entry.file}`)
    return data
  }

  function parseFile(value: unknown, root: string): FileRecord {
    if (!object(value)) fail("file record is not an object")
    if (typeof value.file !== "string") fail("file record has no path")
    if (typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)) fail(`invalid hash for ${value.file}`)
    if (typeof value.data !== "string") fail(`missing bytes for ${value.file}`)
    location(root, value.file)
    const result = { file: value.file, sha256: value.sha256, data: value.data }
    decode(result)
    return result
  }

  function parseCapture(text: string, expectedRoot: string): CaptureRecord {
    const value: unknown = JSON.parse(text)
    if (!object(value)) fail("capture record is not an object")
    if (value.format !== format) fail(`unsupported format: ${String(value.format)}`)
    if (typeof value.id !== "string" || value.id.length === 0) fail("capture has no id")
    if (typeof value.root !== "string" || resolve(value.root) !== expectedRoot)
      fail(`capture belongs to a different worktree: ${String(value.root)}`)
    if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0)
      fail(`invalid owner pid: ${String(value.pid)}`)
    if (!Array.isArray(value.files) || value.files.length === 0) fail("capture has no files")
    const files = value.files.map((entry) => parseFile(entry, expectedRoot))
    if (new Set(files.map((entry) => entry.file)).size !== files.length) fail("capture contains duplicate paths")
    return { format, id: value.id, root: expectedRoot, pid: value.pid, files }
  }

  function parseArmed(text: string, active: Active): ArmedRecord {
    const value: unknown = JSON.parse(text)
    if (!object(value)) fail("armed record is not an object")
    if (value.format !== format) fail(`unsupported armed format: ${String(value.format)}`)
    if (value.capture !== active.record.id) fail("armed record belongs to a different capture")
    if (typeof value.mutant !== "string" || value.mutant.length === 0) fail("armed record has no mutant id")
    if (!Array.isArray(value.files) || value.files.length === 0) fail("armed record has no files")
    const files = value.files.map((entry) => parseFile(entry, active.record.root))
    if (new Set(files.map((entry) => entry.file)).size !== files.length) fail("armed record contains duplicate paths")
    for (const entry of files) {
      if (!active.originals.has(entry.file)) fail(`armed path is absent from capture: ${entry.file}`)
    }
    return { format, capture: active.record.id, mutant: value.mutant, files }
  }

  function load(directory: string, root: string): Active {
    const canonical = resolve(root)
    const record = parseCapture(readFileSync(resolve(directory, filename), "utf8"), canonical)
    const originals = new Map(record.files.map((entry) => [entry.file, decode(entry)]))
    return { directory, record, originals }
  }

  function armed(active: Active) {
    const file = resolve(active.directory, armedname)
    if (!existsSync(file)) return undefined
    return parseArmed(readFileSync(file, "utf8"), active)
  }

  function base(gitdir: string) {
    return resolve(gitdir, dirname)
  }

  function active(gitdir: string) {
    return resolve(base(gitdir), "active")
  }

  async function alive(pid: number) {
    return (
      Promise.resolve()
        .then(() => {
          process.kill(pid, 0)
          return true
        })
        // Only an authoritative "no such process" proves orphanhood. Permission and platform errors
        // fail closed as live, because recovering a capture owned by a running process is destructive.
        .catch((error: unknown) => !(object(error) && error.code === "ESRCH"))
    )
  }

  function restore(active: Active) {
    const currentArm = armed(active)
    const expected = new Map((currentArm?.files ?? []).map((entry) => [entry.file, decode(entry)]))
    const reads = active.record.files.map((entry) => {
      const current = readFileSync(location(active.record.root, entry.file))
      const original = active.originals.get(entry.file)!
      const mutation = expected.get(entry.file)
      return { entry, current, original, mutation }
    })
    const unsafe = reads.filter(
      (entry) => !entry.current.equals(entry.original) && !entry.mutation?.equals(entry.current),
    )
    if (unsafe.length > 0)
      fail(
        `refusing recovery because ${unsafe
          .map((entry) => `${entry.entry.file} is neither captured nor harness-written (sha256 ${hash(entry.current)})`)
          .join("; ")}`,
      )

    for (const entry of reads) {
      if (!entry.current.equals(entry.original))
        writeFileSync(location(active.record.root, entry.entry.file), entry.original)
    }
    return verify(active)
  }

  export async function recover(input: RecoverInput) {
    const root = resolve(input.root)
    const directory = base(input.gitdir)
    if (!existsSync(directory)) return

    const current = active(input.gitdir)
    if (existsSync(current)) {
      const capture = load(current, root)
      if (await alive(capture.record.pid))
        fail(`active capture belongs to live harness pid ${capture.record.pid}; refusing concurrent run`)
      console.error(`!! orphaned mutation capture detected (owner pid ${capture.record.pid} is not running)`)
      const files = restore(capture)
      disarm(capture)
      close(capture)
      for (const file of files) console.error(`   recovered ${file.file} sha256=${file.sha256}`)
      console.error("   orphaned capture recovered and removed")
    }

    const staged = readdirSync(directory, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && entry.name.startsWith("staging-"),
    )
    for (const entry of staged) {
      const match = /^staging-(\d+)-/.exec(entry.name)
      const pid = match ? Number(match[1]) : 0
      if (pid > 0 && (await alive(pid)))
        fail(`capture staging belongs to live harness pid ${pid}; refusing concurrent run`)
      console.error(`!! removing incomplete orphaned mutation capture ${entry.name}; no source mutation was armed`)
      rmSync(resolve(directory, entry.name), { recursive: true, force: false })
    }
  }

  export function create(input: CreateInput): Active {
    const root = resolve(input.root)
    const directory = base(input.gitdir)
    mkdirSync(directory, { recursive: true })
    const staging = resolve(directory, `staging-${process.pid}-${randomUUID()}`)
    mkdirSync(staging)
    const record: CaptureRecord = {
      format,
      id: randomUUID(),
      root,
      pid: process.pid,
      files: [...input.files].map((entry) => {
        location(root, entry[0])
        return { file: entry[0], sha256: hash(entry[1]), data: entry[1].toString("base64") }
      }),
    }
    if (record.files.length === 0) fail("refusing to create an empty capture")
    const target = resolve(staging, filename)
    writeFileSync(target, `${JSON.stringify(record)}\n`, { flag: "wx" })
    load(staging, root)
    renameSync(staging, active(input.gitdir))
    const result = load(active(input.gitdir), root)
    verify(result)
    return result
  }

  export function arm(active: Active, mutant: string, drafts: ReadonlyMap<string, Buffer>) {
    verify(active)
    const target = resolve(active.directory, armedname)
    if (existsSync(target)) fail("a mutant is already armed")
    const record: ArmedRecord = {
      format,
      capture: active.record.id,
      mutant,
      files: [...drafts].map((entry) => {
        if (!active.originals.has(entry[0])) fail(`cannot arm uncaptured path: ${entry[0]}`)
        return { file: entry[0], sha256: hash(entry[1]), data: entry[1].toString("base64") }
      }),
    }
    const temporary = resolve(active.directory, `armed-${randomUUID()}.tmp`)
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { flag: "wx" })
    parseArmed(readFileSync(temporary, "utf8"), active)
    renameSync(temporary, target)
    parseArmed(readFileSync(target, "utf8"), active)
  }

  export function disarm(active: Active) {
    const target = resolve(active.directory, armedname)
    if (existsSync(target)) rmSync(target)
  }

  export function original(active: Active, file: string) {
    const result = active.originals.get(file)
    if (!result) fail(`no captured bytes for ${file}`)
    return Buffer.from(result)
  }

  export function verify(active: Active) {
    return active.record.files.map((entry) => {
      const original = active.originals.get(entry.file)!
      const current = readFileSync(location(active.record.root, entry.file))
      const after = hash(current)
      if (!current.equals(original) || after !== entry.sha256)
        fail(`restore mismatch for ${entry.file}: captured ${entry.sha256}, current ${after}`)
      return { file: entry.file, sha256: after }
    })
  }

  export function recoverCurrent(active: Active) {
    const result = restore(active)
    disarm(active)
    return result
  }

  export function close(active: Active) {
    if (existsSync(resolve(active.directory, armedname))) fail("refusing to close an armed capture")
    verify(active)
    rmSync(active.directory, { recursive: true, force: false })
  }
}
