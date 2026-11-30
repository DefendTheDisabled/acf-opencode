// ACF: the outside-folder Ask on routes v2.4.3 added or rebuilt (CP-ocp-062, CP-ocp-112). Each case pairs the
// guarded result with an opposed control that the same fixture would show if the guard were missing.
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Layer } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"

const invocation = {
  ...toolIdentity,
  sessionID: Session.ID.make("ses_ask_floor"),
  id: Tool.CallID.make("call-ask-floor"),
}
const slash = (file: string) => file.replaceAll("\\", "/")

function provide(asked: Permission.AssertInput[], checked: Permission.AssertInput[]) {
  return Effect.provide(
    AppNodeBuilder.build(LayerNode.group([FileAccess.node, FileMutation.node, FileWrite.node, Location.node, Global.node]), [
      Location.node.replace(tempLocationLayer),
      Global.node.replace(tempGlobalLayer),
      Config.node.replace(Config.testLayer()),
      Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
      Permission.node.replace(
        permissionLayer({
          assert: (input) => Effect.sync(() => void asked.push(input)),
          assertNotDenied: (input) => Effect.sync(() => void checked.push(input)),
        }),
      ),
    ]),
  )
}

describe("ACF Ask floor on v2.4.3's file routes", () => {
  // FileWrite.target is v2.4.3's one route for write, edit and Code Mode writes. It must ask as a write: under system
  // temp a read would skip the outside-folder ask, so a target that lost its write intent would pass unasked.
  it.live("FileWrite.target refuses a write under system temp and asks before writing outside the project", () => {
    const asked: Permission.AssertInput[] = []
    const checked: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const write = yield* FileWrite.Service
      yield* Effect.promise(() => fs.mkdir(global.systemTmp!, { recursive: true }))
      const temp = path.join(global.systemTmp!, "notes.txt")

      // Opposed control: the same file read through FileAccess skips the ask (the system-temp read exemption).
      yield* access.authorizeRead(temp, invocation)
      expect(asked.filter((item) => item.action === "external_directory")).toEqual([])
      expect(checked.map((item) => item.action)).toContain("external_directory")

      const refused = yield* write.target(temp, invocation).pipe(Effect.flip)
      expect(refused.message).toContain("Refusing to write inside the shared OS temp root")
      expect(asked.filter((item) => item.action === "external_directory")).toEqual([])

      const outside = (yield* tmpdirScoped()).path
      const file = path.join(outside, "far.txt")
      yield* write.target(file, invocation)
      expect(asked.filter((item) => item.action === "external_directory").map((item) => item.resources)).toEqual([
        [slash(path.join(outside, "*"))],
      ])
    }).pipe(provide(asked, checked))
  })

  // DD-1: a folder whose name holds `*` or `?` has no exact native rule, so its request offers Once only, and a batch
  // holding one offers Once only for all of it rather than saving the representable part. Shell's path scan calls
  // externalDirectoryRequest directly, so the rule lives there.
  it.live("a wildcard-named outside folder offers Once only, alone or in a batch; a plain one saves its folder", () => {
    const asked: Permission.AssertInput[] = []
    const checked: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const outside = (yield* tmpdirScoped()).path
      const plain = yield* access.resolve({ path: path.join(outside, "plain", "new.txt"), kind: "file" })
      const star = yield* access.resolve({ path: path.join(outside, "a*b", "new.txt"), kind: "file" })

      expect(FileAccess.externalDirectoryRequest([plain])?.save).toEqual([slash(path.join(outside, "plain", "*"))])
      expect(FileAccess.externalDirectoryRequest([star])?.save).toEqual([])
      const batch = FileAccess.externalDirectoryRequest([plain, star])
      expect(batch?.resources).toEqual([slash(path.join(outside, "plain", "*")), slash(path.join(outside, "a*b", "*"))])
      expect(batch?.save).toEqual([])
      // An unsavable entry with the same resource as a savable one (shell's literal `a[12]` beside the PowerShell
      // class `a[12]`) keeps the request Once-only in either order, though deduplication keeps only the first.
      const twin = { ...plain, externalDirectory: { ...plain.externalDirectory!, save: undefined } }
      for (const order of [
        [plain, twin],
        [twin, plain],
      ]) {
        const request = FileAccess.externalDirectoryRequest(order)
        expect(request?.resources).toEqual([slash(path.join(outside, "plain", "*"))])
        expect(request?.save).toEqual([])
      }

      // authorizeExternal asks with the same request.
      yield* access.authorizeExternal([plain, star], invocation, undefined, { intent: "write" })
      expect(asked.map((item) => [item.action, item.save])).toEqual([["external_directory", []]])
    }).pipe(provide(asked, checked))
  })
})
