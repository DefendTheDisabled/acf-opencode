import { afterAll, describe, expect } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/core/schema"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Document, Info } from "@opencode/schema/config"
import { Workspace } from "@opencode/schema/workspace"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"

const directory = AbsolutePath.make(FSUtil.resolve("/repo/packages/core"))
const projectDirectory = AbsolutePath.make(FSUtil.resolve("/repo"))
const timestamp = Date.parse("2026-06-03T12:00:00.000Z")
const temporary = os.tmpdir()
const localDate = (time: number) => new Date(time).toDateString()
// CP-ocp-112: a work folder beside, not inside, the fixture's OS temp folder.
const root = path.join(temporary, `opencode-builtins-${process.pid}-${Date.now()}`)
const systemTmp = path.join(root, "system-temp")
const work = path.join(root, "work")
const other = path.join(root, "other")
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const decode = Schema.decodeUnknownSync(Info)
const workConfig = (value: string) =>
  new Document({
    type: "document",
    path: AbsolutePath.make(FSUtil.resolve("/repo/opencode.json")),
    info: decode({ experimental: { work_dir: value } }),
  })
const locationLayer = (workspaceID?: Workspace.ID) =>
  Layer.succeed(
    Location.Service,
    Location.Service.of(
      location(
        { directory, workspaceID },
        { projectDirectory, vcs: { type: "git", store: AbsolutePath.make(FSUtil.resolve("/repo/.git")) } },
      ),
    ),
  )
const build = (config: Layer.Layer<Config.Service>, workspaceID?: Workspace.ID) =>
  testEffect(
    AppNodeBuilder.build(InstructionBuiltIns.node, [
      Location.node.replace(locationLayer(workspaceID)),
      Global.node.replace(Global.layerWith({ config: temporary, tmp: temporary, systemTmp })),
      Config.node.replace(config),
    ]),
  )
// Entries the "changed" case replaces between requests.
const current = { entries: [] as Document[] }
const changing = Layer.succeed(
  Config.Service,
  Config.Service.of({ entries: () => Effect.sync(() => [...current.entries]), changes: () => Stream.empty }),
)
const it = build(Config.testLayer([]))
const configured = build(Config.testLayer([workConfig(work)]))
const reconfigured = build(changing)
const remote = build(Config.testLayer([workConfig(work)]), Workspace.ID.make("wrk_cp112"))
const header = (date: number) => [
  `Session started: ${localDate(date)}`,
  "",
  "Here is some useful information about the environment you are running in:",
  "<env>",
  `  Working directory: ${directory}`,
  `  Workspace root folder: ${projectDirectory}`,
  "  Is directory a git repo: yes",
  `  Platform: ${process.platform}`,
]
const workLines = (folder: string) => [
  `  Working files: ${folder} is the default for your working files: run roots and their outputs and dependencies, notes, data copies and evidence. Project deliverables and worktrees keep their usual places. OpenCode does not age-clean this folder or back it up: save files you cannot regenerate to durable, backed-up storage.`,
  `  Temporary files: ${temporary} is for programs' own temporary files and files you delete in the same command; the operating system may remove its contents.`,
]

describe("InstructionBuiltIns", () => {
  it.effect("loads location-scoped environment and host-local date instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      expect(initialized.text).toBe(
        [
          `Session started: ${localDate(timestamp)}`,
          "",
          "Here is some useful information about the environment you are running in:",
          "<env>",
          `  Working directory: ${directory}`,
          `  Workspace root folder: ${projectDirectory}`,
          "  Is directory a git repo: yes",
          `  Platform: ${process.platform}`,
          `  Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
          "</env>",
        ].join("\n"),
      )
    }),
  )

  it.effect("updates the date without repeating unchanged environment instructions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 24 * 60 * 60 * 1000)
      const refreshed = yield* readUpdate(yield* context.load(), initialized)

      expect(refreshed.text).toBe(`Date is now: ${localDate(timestamp + 24 * 60 * 60 * 1000)}`)
    }),
  )

  it.effect("does not update again within the same local calendar day", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())

      yield* TestClock.setTime(timestamp + 60 * 60 * 1000)
      expect((yield* readUpdate(yield* context.load(), initialized)).changed).toBe(false)
    }),
  )

  configured.effect("names the work folder and the temp folder's purpose when a work folder is configured", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())
      expect(initialized.text).toBe([...header(timestamp), ...workLines(fs.realpathSync(work)), "</env>"].join("\n"))
    }),
  )

  reconfigured.effect("a changed work folder reaches the next request through the changed rendering", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      current.entries = [workConfig(work)]
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())
      expect(initialized.text).toContain(workLines(fs.realpathSync(work))[0])
      current.entries = [workConfig(other)]
      const refreshed = yield* readUpdate(yield* context.load(), initialized)
      expect(refreshed.text).toContain("The environment you are running in is now:")
      expect(refreshed.text).toContain(workLines(fs.realpathSync(other))[0])
      current.entries = []
      const unset = yield* readUpdate(yield* context.load(), refreshed)
      expect(unset.text).toContain(
        `  Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
      )
      expect(unset.text).not.toContain("Working files:")
    }),
  )

  remote.effect("a remote placement gets no host work folder", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(timestamp)
      const context = yield* InstructionBuiltIns.Service
      const initialized = yield* readInitial(yield* context.load())
      expect(initialized.text).not.toContain("Working files:")
      expect(initialized.text).toContain(`  Prefer ${temporary} over generic system temporary directories`)
    }),
  )
})
