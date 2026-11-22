import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import path from "node:path"

// ACF: CP-ocp-115. The fixture entry launches this client from an allowlisted process. The real
// contender's process.env merge therefore cannot reintroduce the test runner's configuration.
export async function managedEnsure(entry: string, version?: string) {
  const root = path.dirname(entry)
  await Effect.runPromise(
    Service.ensure({
      file: path.join(root, "state", "opencode", "service-local.json"),
      version,
      command: [process.execPath, "--no-env-file", "--no-install", entry, "serve", "--service"],
      output: path.join(root, "fixture-service-output.log"),
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  )
}
