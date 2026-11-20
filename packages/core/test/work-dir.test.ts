// CP-ocp-112: resolving the agent work folder from config or OPENCODE_WORK_DIR.
import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Logger, Schema } from "effect"
import { WorkDir } from "@opencode/core/work-dir"
import { AbsolutePath } from "@opencode/core/schema"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const decode = Schema.decodeUnknownSync(Info)
// ACF: CP-ocp-117. `work_dir` is a top-level setting; other keys here stay under `experimental`.
const document = ({ work_dir, ...experimental }: Record<string, unknown>, file = "/config/opencode.json") =>
  new Document({
    type: "document",
    path: AbsolutePath.make(file),
    info: decode({ ...(work_dir === undefined ? {} : { work_dir }), experimental }),
  })

// A fake OS temp folder per test, so each case has its own cache key.
const fixture = Effect.gen(function* () {
  const directory = yield* tmpdirScoped()
  const systemTmp = path.join(directory.path, "system-temp")
  yield* Effect.promise(() => fs.mkdir(path.join(systemTmp, "opencode"), { recursive: true }))
  return {
    root: directory.path,
    global: Global.make({ tmp: path.join(systemTmp, "opencode"), systemTmp }),
  }
})

const warnings = () => {
  const messages: unknown[] = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") messages.push(message)
  })
  return { messages, layer: Logger.layer([logger]) }
}

const withEnv = <A, E, R>(value: string | undefined, body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env[WorkDir.ENV]
      if (value === undefined) delete process.env[WorkDir.ENV]
      if (value !== undefined) process.env[WorkDir.ENV] = value
      return previous
    }),
    () => body,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env[WorkDir.ENV]
        if (previous !== undefined) process.env[WorkDir.ENV] = previous
      }),
  )

describe("WorkDir.resolve", () => {
  it.live("is undefined when neither config nor the environment sets it", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      expect(yield* withEnv(undefined, WorkDir.resolve([], test.global))).toBeUndefined()
      expect(yield* withEnv(undefined, WorkDir.resolve([document({ todo: true })], test.global))).toBeUndefined()
    }),
  )

  it.live("creates and canonicalizes the configured folder, taking the latest document that sets it", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const first = path.join(test.root, "first")
      const second = path.join(test.root, "nested", "second")
      const entries = [document({ work_dir: first }), document({ work_dir: second }), document({ todo: true })]
      const work = yield* withEnv(undefined, WorkDir.resolve(entries, test.global))
      expect(work).toBe(yield* Effect.promise(() => fs.realpath(second)))
      expect((yield* Effect.promise(() => fs.stat(second))).isDirectory()).toBe(true)
      expect(
        yield* Effect.promise(() =>
          fs.stat(first).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)
    }),
  )

  it.live("lets OPENCODE_WORK_DIR override config", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const configured = path.join(test.root, "configured")
      const inherited = path.join(test.root, "inherited")
      const work = yield* withEnv(inherited, WorkDir.resolve([document({ work_dir: configured })], test.global))
      expect(work).toBe(yield* Effect.promise(() => fs.realpath(inherited)))
      // An empty variable is unset, so config applies.
      expect(yield* withEnv("", WorkDir.resolve([document({ work_dir: configured })], test.global))).toBe(
        yield* Effect.promise(() => fs.realpath(configured)),
      )
    }),
  )

  it.live("ignores relative and OS-temp-overlapping values with one warning each, creating nothing", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const system = test.global.systemTmp!
      const inside = path.join(system, "work")
      const cases = ["relative-work", system, inside, test.root]
      const log = warnings()
      yield* Effect.gen(function* () {
        for (const value of cases) {
          expect(
            yield* withEnv(undefined, WorkDir.resolve([document({ work_dir: value })], test.global)),
          ).toBeUndefined()
          expect(
            yield* withEnv(undefined, WorkDir.resolve([document({ work_dir: value })], test.global)),
          ).toBeUndefined()
        }
      }).pipe(Effect.provide(log.layer))
      expect(log.messages).toHaveLength(cases.length)
      expect(
        yield* Effect.promise(() =>
          fs.stat(inside).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)
    }),
  )

  it.live("compares the OS temp folder case-insensitively on Windows", () =>
    Effect.gen(function* () {
      if (process.platform !== "win32") return
      const test = yield* fixture
      const value = path.join(test.global.systemTmp!.toUpperCase(), "work")
      expect(yield* withEnv(undefined, WorkDir.resolve([document({ work_dir: value })], test.global))).toBeUndefined()
    }),
  )

  it.live("caches the result per value, doing no filesystem work on repeat", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const value = path.join(test.root, "cached")
      const entries = [document({ work_dir: value })]
      const first = yield* withEnv(undefined, WorkDir.resolve(entries, test.global))
      yield* Effect.promise(() => fs.rm(value, { recursive: true }))
      expect(yield* withEnv(undefined, WorkDir.resolve(entries, test.global))).toBe(first)
      expect(
        yield* Effect.promise(() =>
          fs.stat(value).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)
    }),
  )

  // A junction needs no symlink privilege on Windows; elsewhere the "junction" type is ignored and a symlink is made.
  // Teardown unlinks the link itself, never its target.
  const link = (target: string, alias: string) =>
    Effect.acquireRelease(
      Effect.promise(() => fs.symlink(target, alias, "junction")),
      () => Effect.promise(() => fs.unlink(alias).catch(() => undefined)),
    )

  it.live("canonicalizes through an alias: the real folder, not the alias's spelling", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const real = path.join(test.root, "real-work")
      const alias = path.join(test.root, "alias-work")
      yield* Effect.promise(() => fs.mkdir(real))
      yield* link(real, alias)
      const work = yield* withEnv(undefined, WorkDir.resolve([document({ work_dir: alias })], test.global))
      expect(work).toBe(yield* Effect.promise(() => fs.realpath(real)))
      expect(work).not.toBe(alias)
    }),
  )

  it.live("refuses an alias that leads into the OS temp folder, though its spelling is outside", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const alias = path.join(test.root, "temp-alias")
      yield* link(test.global.systemTmp!, alias)
      const log = warnings()
      const work = yield* withEnv(
        undefined,
        WorkDir.resolve([document({ work_dir: path.join(alias, "work") })], test.global),
      ).pipe(Effect.provide(log.layer))
      expect(work).toBeUndefined()
      expect(log.messages).toHaveLength(1)
    }),
  )

  it.live("retries a folder that could not be created, warning once, and resolves once the cause is gone", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const value = path.join(test.root, "occupied")
      yield* Effect.promise(() => fs.writeFile(value, "a file where the folder should be"))
      const entries = [document({ work_dir: value })]
      const log = warnings()
      yield* Effect.gen(function* () {
        expect(yield* withEnv(undefined, WorkDir.resolve(entries, test.global))).toBeUndefined()
        expect(yield* withEnv(undefined, WorkDir.resolve(entries, test.global))).toBeUndefined()
      }).pipe(Effect.provide(log.layer))
      expect(log.messages).toHaveLength(1)
      yield* Effect.promise(() => fs.rm(value))
      expect(yield* withEnv(undefined, WorkDir.resolve(entries, test.global))).toBe(
        yield* Effect.promise(() => fs.realpath(value)),
      )
    }),
  )

  it.live("is undefined without an OS temp folder (workerd)", () =>
    Effect.gen(function* () {
      const test = yield* fixture
      const global = { ...test.global, systemTmp: undefined }
      const value = path.join(test.root, "workerd")
      expect(yield* withEnv(undefined, WorkDir.resolve([document({ work_dir: value })], global))).toBeUndefined()
    }),
  )
})
