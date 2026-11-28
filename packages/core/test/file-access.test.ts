import { afterAll, describe, expect } from "bun:test"
import fs from "fs/promises"
import { realpathSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { Effect, Schema } from "effect"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import { Global } from "@opencode/util/global"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { tempGlobalLayer } from "./fixture/global"

const invocation = {
  ...toolIdentity,
  sessionID: Session.ID.make("ses_file_access"),
  id: Tool.CallID.make("call-read"),
}
const slash = (file: string) => file.replaceAll("\\", "/")

// A denial check without asking: what it was given, the Unattended value it ran under, and an optional explicit Deny.
type Check = { input: Permission.AssertInput; unattended: Permission.Ruleset | undefined }

function provide(
  requests: Permission.AssertInput[],
  denied?: string,
  entries: Document[] = [],
  checks: { seen?: Check[]; deny?: (resource: string) => boolean } = {},
) {
  return Effect.provide(
    AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node, Global.node]), [
      Location.node.replace(tempLocationLayer),
      Global.node.replace(tempGlobalLayer),
      Config.node.replace(Config.testLayer(entries)),
      Permission.node.replace(
        permissionLayer({
          assert: (input) =>
            Effect.gen(function* () {
              requests.push(input)
              if (input.action === denied)
                yield* new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                })
            }),
          assertNotDenied: (input) =>
            Effect.gen(function* () {
              checks.seen?.push({ input, unattended: yield* Permission.Unattended })
              if (input.resources.some((resource) => checks.deny?.(resource)))
                yield* new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                })
            }),
        }),
      ),
    ]),
  )
}

describe("FileAccess.authorizeRead", () => {
  it.live("returns an absolute target and preserves invocation identity on the read assertion", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const location = yield* Location.Service
      const target = yield* access.authorizeRead("src/../README.md", invocation)
      const absolute: AbsolutePath = target.absolute

      expect(absolute).toBe(AbsolutePath.make(path.join(location.directory, "README.md")))
      expect(target.externalDirectory).toBeUndefined()
      expect(requests).toEqual([
        {
          action: "read",
          resources: ["README.md"],
          save: ["*"],
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        },
      ])
    }).pipe(provide(requests))
  })

  it.live("authorizes an external directory before the file's read rules", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const target = yield* access.authorizeRead("../notes.txt", invocation)

      expect(requests).toMatchObject([
        { action: "external_directory", resources: [slash(path.join(path.dirname(target.absolute), "*"))] },
        { action: "read", resources: [slash(target.absolute)] },
      ])
      for (const request of requests) {
        expect(request).toMatchObject({
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        })
      }
    }).pipe(provide(requests))
  })

  for (const action of ["external_directory", "read"]) {
    it.live(`propagates ${action} denial without continuing authorization`, () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const error = yield* access.authorizeRead("../notes.txt", invocation).pipe(Effect.flip)

        expect(error).toBeInstanceOf(Permission.BlockedError)
        expect(requests.map((request) => request.action)).toEqual(
          action === "external_directory" ? ["external_directory"] : ["external_directory", "read"],
        )
      }).pipe(provide(requests, action))
    })
  }

  it.live("reuses a sibling's directory approval only for the supplied recovery call", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const requested = yield* access.authorizeRead("../report final.txt", invocation)
      const recovered = yield* access.authorizeRead("../report\u202ffinal.txt", invocation, { siblingOf: requested })
      yield* access.authorizeRead("../notes.txt", invocation)

      expect(requests.map((request) => request.action)).toEqual([
        "external_directory",
        "read",
        "read",
        "external_directory",
        "read",
      ])
      expect(requests[2].resources).toEqual([slash(recovered.absolute)])
    }).pipe(provide(requests))
  })

  it.live("checks the external directory for a target that is not a sibling", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const requested = yield* access.authorizeRead("README.md", invocation)
      yield* access.authorizeRead("../notes.txt", invocation, { siblingOf: requested })

      expect(requests.map((request) => request.action)).toEqual(["read", "external_directory", "read"])
    }).pipe(provide(requests))
  })

  it.live("batches external resources in first-seen order and preserves broader repository saves", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const external = yield* tmpdirScoped()
      const git = path.join(external.path, "git")
      const hg = path.join(external.path, "hg")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(git, ".git"), { recursive: true })
        await fs.mkdir(path.join(git, "nested"))
        await fs.mkdir(path.join(hg, ".hg"), { recursive: true })
        await fs.mkdir(path.join(hg, "nested"))
      })
      const access = yield* FileAccess.Service
      const first = yield* access.resolve({ path: path.join(git, "nested", "a.txt"), kind: "file" })
      const second = yield* access.resolve({ path: path.join(git, "nested", "b.txt"), kind: "file" })
      const third = yield* access.resolve({ path: path.join(hg, "nested", "c.txt"), kind: "file" })
      const internal = yield* access.resolve({ path: "README.md" })
      const metadata = { filepath: first.absolute, parentDir: path.dirname(first.absolute) }

      yield* access.authorizeExternal([first, internal, second, third, first], invocation, metadata)

      expect(requests).toEqual([
        {
          action: "external_directory",
          resources: [slash(path.join(git, "nested", "*")), slash(path.join(hg, "nested", "*"))],
          save: [slash(path.join(git, "*")), slash(path.join(hg, "*"))],
          metadata,
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        },
      ])

      yield* access.authorizeExternal([internal], invocation)
      expect(requests).toHaveLength(1)
      yield* access.authorizeExternal([second], invocation)
      expect(requests).toHaveLength(2)
      expect(requests[1].resources).toEqual([slash(path.join(git, "nested", "*"))])
      expect(Object.hasOwn(requests[1], "metadata")).toBe(false)
    }).pipe(provide(requests))
  })
})

describe("CP062 temp policy", () => {
  it.live("exempts system-temp reads before guidance but preserves the read permission", () => {
    const requests: Permission.AssertInput[] = []
    const seen: Check[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const file = path.join(global.systemTmp!, "other-app", "missing.txt")
      const error = yield* access.authorizeRead(file, invocation).pipe(Effect.flip)
      expect(error).toBeInstanceOf(Permission.BlockedError)
      expect(requests.map((item) => item.action)).toEqual(["read"])
      // The ask is skipped; the explicit-Deny check still ran, for the file's folder.
      expect(seen.map((item) => [item.input.action, item.input.resources])).toEqual([
        ["external_directory", [slash(path.join(global.systemTmp!, "other-app", "*"))]],
      ])
    }).pipe(provide(requests, "read", [], { seen }))
  })

  it.live("an explicit Deny refuses a system-temp read before its read permission", () => {
    const requests: Permission.AssertInput[] = []
    const seen: Check[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const error = yield* access
        .authorizeRead(path.join(global.systemTmp!, "secret", "notes.txt"), invocation)
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(Permission.BlockedError)
      expect(requests).toEqual([])
      expect(seen).toHaveLength(1)
    }).pipe(provide(requests, undefined, [], { seen, deny: (resource) => resource.includes("/secret/") }))
  })

  it.live("an unattended run still skips the ask: the Deny check runs without Unattended", () => {
    const requests: Permission.AssertInput[] = []
    const seen: Check[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      yield* access
        .authorizeRead(path.join(global.systemTmp!, "other-app", "out.txt"), invocation)
        .pipe(Effect.provideService(Permission.Unattended, [{ action: "read", resource: "*", effect: "allow" }]))
      // toEqual would treat [] as [undefined]: check the count and the value separately.
      expect(seen).toHaveLength(1)
      expect(seen[0]!.unattended).toBeUndefined()
      expect(requests.map((item) => item.action)).toEqual(["read"])
    }).pipe(provide(requests, undefined, [], { seen }))
  })

  it.live("grep and glob go through the same check: a folder target with the default intent", () => {
    // grep.ts and glob.ts call authorizeExternal([target], context) with no options, the read intent.
    const requests: Permission.AssertInput[] = []
    const seen: Check[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const open = yield* access.resolve({ path: path.join(global.systemTmp!, "other-app"), kind: "directory" })
      yield* access.authorizeExternal([open], invocation)
      expect(requests).toEqual([])
      const secret = yield* access.resolve({ path: path.join(global.systemTmp!, "secret"), kind: "directory" })
      const error = yield* access.authorizeExternal([secret], invocation).pipe(Effect.flip)
      expect(error).toBeInstanceOf(Permission.BlockedError)
      expect(requests).toEqual([])
      expect(seen.map((item) => item.input.resources[0])).toEqual([
        slash(path.join(global.systemTmp!, "other-app", "*")),
        slash(path.join(global.systemTmp!, "secret", "*")),
      ])
    }).pipe(provide(requests, undefined, [], { seen, deny: (resource) => resource.includes("/secret/") }))
  })

  // Windows already compares real paths, and creating a symbolic link there needs a privilege tests do not have.
  const linked = process.platform === "win32" ? it.live.skip : it.live
  linked(
    "a link under system temp that leads out of it is checked as the outside path; one that stays inside is not",
    () => {
      const requests: Permission.AssertInput[] = []
      const seen: Check[] = []
      return Effect.gen(function* () {
        const global = yield* Global.Service
        const access = yield* FileAccess.Service
        const temp = global.systemTmp!
        const outside = path.join(path.dirname(temp), "outside")
        const inside = path.join(temp, "real-dir")
        yield* Effect.promise(async () => {
          for (const folder of [outside, inside]) await fs.mkdir(folder, { recursive: true })
          await Bun.write(path.join(outside, "secret.txt"), "outside")
          await Bun.write(path.join(inside, "kept.txt"), "inside")
          await fs.symlink(outside, path.join(temp, "out-link"), "dir")
          await fs.symlink(inside, path.join(temp, "in-link"), "dir")
        })
        yield* access.authorizeRead(path.join(temp, "out-link", "secret.txt"), invocation)
        expect(requests.map((item) => item.action)).toEqual(["external_directory", "read"])
        expect(seen).toEqual([])
        requests.length = 0
        // Confusable control: a real temp file reached through a link that stays inside temp keeps the exemption.
        yield* access.authorizeRead(path.join(temp, "in-link", "kept.txt"), invocation)
        expect(requests.map((item) => item.action)).toEqual(["read"])
        expect(seen).toHaveLength(1)
      }).pipe(provide(requests, undefined, [], { seen }))
    },
  )

  it.live("refuses known writes irrespective of existence, then reviews only the same session/path", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      yield* Effect.promise(() => fs.mkdir(global.systemTmp!, { recursive: true }))
      const file = path.join(global.systemTmp!, "existing.txt")
      yield* Effect.promise(() => Bun.write(file, "original"))
      for (const value of [file, path.join(global.systemTmp!, "missing.txt")]) {
        const target = yield* access.resolve({ path: value, kind: "file" })
        const first = yield* access
          .authorizeExternal([target], invocation, undefined, { intent: "write" })
          .pipe(Effect.flip)
        expect(first.message).toContain("Refusing to write inside the shared OS temp root")
        expect(first.message).toContain(global.tmp)
        expect(first.message).toContain("repeat the identical request")
        const count = requests.length
        yield* access.authorizeExternal([target], invocation, undefined, { intent: "write" })
        expect(requests.length).toBe(count + 1)
        const other = yield* access
          .authorizeExternal([target], { ...invocation, sessionID: Session.ID.make("ses_other_temp") }, undefined, {
            intent: "write",
          })
          .pipe(Effect.flip)
        expect(other.message).toContain("Refusing to write")
      }
      expect(requests.map((item) => item.action)).toEqual(["external_directory", "external_directory"])
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("original")
    }).pipe(provide(requests))
  })

  it.live("never bypasses scratch write permission or its evaluation hook", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const target = yield* access.resolve({ path: path.join(global.tmp, "nested", "file.txt"), kind: "file" })
      const error = yield* access
        .authorizeExternal([target], invocation, undefined, { intent: "write" })
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(Permission.BlockedError)
      expect(requests).toHaveLength(1)
      expect(requests[0].resources).toEqual([slash(path.join(global.tmp, "nested", "*"))])
    }).pipe(provide(requests, "external_directory"))
  })

  it.live("shell paths retain the existing-directory fallback and repeated-request review", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const existing = path.join(global.systemTmp!, "other-app")
      yield* Effect.promise(() => fs.mkdir(existing, { recursive: true }))
      const target = yield* access.resolve({ path: existing, kind: "directory" })
      yield* access.authorizeExternal([target], invocation, undefined, { intent: "shell" })
      expect(requests).toHaveLength(1)
      const missing = yield* access.resolve({ path: path.join(existing, "invented"), kind: "directory" })
      const error = yield* access
        .authorizeExternal([missing], invocation, undefined, { intent: "shell" })
        .pipe(Effect.flip)
      expect(error.message).toContain("Refusing to write")
      expect(requests).toHaveLength(1)
      yield* access.authorizeExternal([missing], invocation, undefined, { intent: "shell" })
      expect(requests).toHaveLength(2)
    }).pipe(provide(requests))
  })
})

// CP-ocp-112: the refusal names the work folder when one resolves; otherwise its text is unchanged.
describe("CP112 refusal guidance", () => {
  const work = path.join(os.tmpdir(), `cp112-file-access-${process.pid}`)
  afterAll(() => rmSync(work, { recursive: true, force: true }))
  const configured = [
    new Document({
      type: "document",
      path: AbsolutePath.make(path.resolve("/config/opencode.json")),
      info: Schema.decodeUnknownSync(Info)({ work_dir: work }),
    }),
  ]
  const tail = [
    "",
    "If this exact path is genuinely required, repeat the identical request.",
    "It will follow the configured permission rules, including user review when approval is required.",
  ]
  const refusal = (file: string) =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const target = yield* access.resolve({ path: file, kind: "file" })
      return yield* access.authorizeExternal([target], invocation, undefined, { intent: "write" }).pipe(Effect.flip)
    })

  it.live("keeps the pre-change text without a work folder", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const file = path.join(global.systemTmp!, "unset.txt")
      expect((yield* refusal(file)).message).toBe(
        [
          `Refusing to write inside the shared OS temp root: ${file}`,
          "",
          `${global.tmp} is the directory agents are authorized to use for temporary files,`,
          "and is where $TMPDIR / %TEMP% already resolve.",
          `Retry with ${path.join(global.tmp, "unset.txt")}, or another path beneath it.`,
          ...tail,
        ].join("\n"),
      )
    }).pipe(provide(requests))
  })

  it.live("names both folders with a work folder, and still allows writes into the temp folder", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const file = path.join(global.systemTmp!, "set.txt")
      // The work folder is created when it first resolves.
      const error = yield* refusal(file)
      const canonical = realpathSync(work)
      expect(error.message).toBe(
        [
          `Refusing to write inside the shared OS temp root: ${file}`,
          "",
          `${canonical} is the default for working files, and ${global.tmp} for programs' temporary files`,
          "(where $TMPDIR / %TEMP% already resolve).",
          `Retry with ${path.join(canonical, "set.txt")}, or another path beneath either folder.`,
          ...tail,
        ].join("\n"),
      )
      expect(requests).toEqual([])
      const scratch = yield* access.resolve({ path: path.join(global.tmp, "kept.txt"), kind: "file" })
      yield* access.authorizeExternal([scratch], invocation, undefined, { intent: "write" })
      expect(requests.map((item) => item.action)).toEqual(["external_directory"])
    }).pipe(provide(requests, undefined, configured))
  })
})
