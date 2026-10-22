import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Shell } from "@opencode/core/shell"
import { Tool } from "@opencode/core/tool"
import { ShellSelect } from "@opencode/core/shell/select"
import { Workspace } from "@opencode/schema/workspace"
import { nestedTempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import { hostEnvironmentLayer } from "./fixture/environment"

const requests: Permission.AssertInput[] = []
const remote = Layer.effect(
  Location.Service,
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    return location(
      Location.Ref.make({ directory: AbsolutePath.make(directory.path), workspaceID: Workspace.ID.make("wrk_cp062") }),
    )
  }).pipe(Effect.orDie),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Shell.node, FileAccess.node, Global.node]), [
    Global.node.replace(nestedTempGlobalLayer),
    Location.node.replace(remote),
    Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => requests.push(input)) })),
    // The before callback stops before execution; no virtual workspace or remote process is created.
    Environment.node.replace(hostEnvironmentLayer),
    ShellSelect.node.replace(Layer.mock(ShellSelect.Service, {})),
  ]),
)

describe("CP062 remote temp policy boundary", () => {
  it.live("host-local temp read exemptions and write guidance do not reclassify remote paths", () =>
    Effect.gen(function* () {
      requests.length = 0
      const global = yield* Global.Service
      const access = yield* FileAccess.Service
      const invocation = {
        ...toolIdentity,
        sessionID: Session.ID.make("ses_remote_temp"),
        id: Tool.CallID.make("call-remote-temp"),
      }
      const target = yield* access.resolve({ path: path.join(global.systemTmp!, "remote.txt"), kind: "file" })
      yield* access.authorizeExternal([target], invocation)
      yield* access.authorizeExternal([target], invocation, undefined, { intent: "write" })
      expect(requests.map((request) => request.action)).toEqual(["external_directory", "external_directory"])
    }),
  )

  it.live("agentTemp never sends host temp defaults to a remote shell", () =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const error = yield* shell
        .create({ command: "not executed", shell: "pwsh", agentTemp: true }, (invocation) =>
          Effect.gen(function* () {
            expect(invocation.env.TEMP).toBeUndefined()
            expect(invocation.env.TMP).toBeUndefined()
            expect(invocation.env.TMPDIR).toBeUndefined()
            expect(invocation.env[Global.SYSTEM_TMP_ENV]).toBeUndefined()
            expect(invocation.env.TERM).toBe("xterm-256color")
            return yield* Effect.fail(new Error("remote probe stopped before execution"))
          }),
        )
        .pipe(Effect.flip)
      expect(error.message).toBe("remote probe stopped before execution")
    }),
  )
})
