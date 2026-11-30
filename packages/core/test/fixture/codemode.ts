import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environment/environments"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"
import { permissionLayer } from "../lib/permission"
import { type EnvironmentFilesTransform, hostEnvironmentLayer, transformEnvironmentFiles } from "./environment"
import { location } from "./location"

/** What a session at `directory` gives Code Mode with `full_codemode`: its Location and file services on the host. */
export const codeModeServices = (
  directory: string,
  permission: Partial<Permission.Interface> = { assert: () => Effect.void },
  formatter: Formatter.Interface["file"] = () => Effect.succeed(false),
  files?: EnvironmentFilesTransform,
  /** ACF: a folder that stands in for system temp, turning the system-temp review on (CP-ocp-062). */
  systemTmp?: string,
) =>
  Effect.runSync(
    CodeModeTool.services.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Environment.node, FileAccess.node, FileMutation.node, FileWrite.node, Location.node]),
          [
            Environment.node.replace(files ? transformEnvironmentFiles(files) : hostEnvironmentLayer),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
              ),
            ),
            Formatter.node.replace(Layer.mock(Formatter.Service, { file: formatter })),
            Flag.node.replace(
              Layer.mock(Flag.Service, {
                enabled: () => Effect.succeed(false),
                current: () => Flag.resolve({ entries: [], channel: "release" }),
              }),
            ),
            Machines.node.replace(
              Layer.mock(Machines.Service, {
                get: (id) => Effect.fail(new Machines.NotFound({ machine: id })),
              }),
            ),
            Environments.node.replace(
              Layer.mock(Environments.Service, {
                lookup: (id) => Effect.fail(new Machines.NotFound({ machine: id })),
                availability: () => Effect.succeed({ _tag: "Ready" }),
              }),
            ),
            Permission.node.replace(permissionLayer(permission)),
            // ACF: FileAccess also reads Config and Global for its system-temp review (CP-ocp-062). Their default
            // layers load from disk, which runSync cannot wait for; these build in place. Test folders live under
            // system temp, where the review exempts reads from the external_directory ask, so the fixture leaves
            // the review off (no systemTmp) unless a test names a folder for it, and asks as upstream's file tools do.
            Config.node.replace(Config.testLayer()),
            Global.node.replace(Layer.succeed(Global.Service, Global.Service.of({ ...Global.make(), systemTmp }))),
          ],
        ),
      ),
    ),
  )
