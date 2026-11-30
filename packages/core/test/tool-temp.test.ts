import { describe, expect } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { nestedTempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { permissionLayer } from "./lib/permission"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const requests: Permission.AssertInput[] = []
const tools = makeLocationNode({
  name: "test/cp062-temp-tools",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      yield* registerToolPlugin(WriteTool.Plugin)
      yield* registerToolPlugin(EditTool.Plugin)
      yield* registerToolPlugin(PatchTool.Plugin)
    }),
  ),
  deps: [
    Tool.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    Formatter.node,
    Location.node,
    Permission.node,
  ],
})
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([tools, Tool.node, Global.node]), [
    Global.node.replace(nestedTempGlobalLayer),
    Location.node.replace(tempLocationLayer),
    Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
    Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => requests.push(input)) })),
  ]),
)
const call = (name: string, input: object) => ({
  sessionID: Session.ID.make("ses_temp_tools"),
  ...toolIdentity,
  call: { type: "tool-call" as const, id: `call-temp-${name}`, name, input },
})

describe("CP062 declared file-tool writes", () => {
  it.live("production-layout scratch writes skip guidance but retain external-directory and edit review", () =>
    Effect.gen(function* () {
      requests.length = 0
      const global = yield* Global.Service
      const registry = yield* Tool.Service
      expect(global.tmp.startsWith(global.systemTmp! + path.sep)).toBe(true)
      const file = path.join(global.tmp, "approved.txt")
      const result = yield* executeTool(registry, call("write", { path: file, content: "approved" }))
      expect(result.status).toBe("completed")
      expect(requests.map((request) => request.action)).toEqual(["external_directory", "edit"])
      expect(requests[0].resources).toEqual([path.join(global.tmp, "*").replaceAll("\\", "/")])
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("approved")
    }),
  )
  for (const name of ["write", "edit", "patch"]) {
    it.live(`${name} returns guidance as a model-visible tool error, then permits deliberate review`, () =>
      Effect.gen(function* () {
        requests.length = 0
        const global = yield* Global.Service
        const registry = yield* Tool.Service
        yield* Effect.promise(() => fs.mkdir(global.systemTmp!, { recursive: true }))
        const file = path.join(global.systemTmp!, `${name}.txt`)
        if (name === "edit") yield* Effect.promise(() => Bun.write(file, "before"))
        const input =
          name === "write"
            ? { path: file, content: "after" }
            : name === "edit"
              ? { path: file, oldString: "before", newString: "after" }
              : { patchText: `*** Begin Patch\n*** Add File: ${file}\n+after\n*** End Patch` }
        const refused = yield* executeTool(registry, call(name, input))
        expect(refused.status).toBe("error")
        expect(refused.error?.message).toContain("Refusing to write inside the shared OS temp root")
        expect(requests).toEqual([])
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(name === "edit")
        if (name === "edit") expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("before")
        const reviewed = yield* executeTool(registry, call(name, input))
        expect(reviewed.status).toBe("completed")
        expect(requests.map((request) => request.action)).toEqual(["external_directory", "edit"])
        expect((yield* Effect.promise(() => Bun.file(file).text())).trim()).toBe("after")
      }),
    )
  }
})
