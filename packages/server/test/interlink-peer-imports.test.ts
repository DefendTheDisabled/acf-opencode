// ACF: CP-ocp-114 (N-T-IMPORT/N-T-RENEW: issuance is reachable only from the stopped-home helper entry).
import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../..")
const network = "packages/core/src/acf/interlink/network/"
const issuance = [
  { name: "issuer", match: (file: string) => file === `${network}issue.ts` },
  { name: "membership acts", match: (file: string) => file === `${network}local.ts` },
  { name: "helper entry", match: (file: string) => file === "packages/server/src/interlink-peer-helper.ts" },
  { name: "@peculiar/x509", match: (file: string) => /\/node_modules\/@peculiar\/x509\//.test(`/${file}`) },
  { name: "reflect-metadata", match: (file: string) => /\/node_modules\/reflect-metadata\//.test(`/${file}`) },
  { name: "tsyringe", match: (file: string) => /\/node_modules\/tsyringe\//.test(`/${file}`) },
]
const reached = (graph: readonly string[]) =>
  issuance.filter((item) => graph.some((file) => item.match(file))).map((item) => item.name)

describe("issuer reachability", () => {
  test("the helper entry reaches the issuer and its certificate stack (positive control)", async () => {
    expect(reached(await bundleInputs("packages/server/src/interlink-peer-helper.ts"))).toEqual(
      issuance.map((item) => item.name),
    )
  })

  test("the N runtime and its address worker verify certificates but cannot reach issuance", async () => {
    for (const entry of [`${network}transport.ts`, `${network}store-address.worker.ts`]) {
      const graph = await bundleInputs(entry)
      expect(graph).toContain(`${network}store.ts`)
      expect(graph).toContain(`${network}identity.ts`)
      expect([entry, reached(graph)]).toEqual([entry, []])
    }
  })

  test("the disabled-startup entry and the no-runtime handle load no store, FFI backend, bootstrap, transport or issuer", async () => {
    const runtime = ["store.ts", "store.win32.ts", "store.posix.ts", "bootstrap.ts", "transport.ts", "identity.ts"].map(
      (name) => `${network}${name}`,
    )
    const pure = await bundle("packages/server/src/interlink-peer-startup.ts")
    const startup = pure.inputs
    // The pure entry: node built-ins, type imports and Core's registration reader only, not even N's text. The reader
    // is the client package's file-system-only module (no service runtime, database or FFI), pinned by the client's
    // own import-boundary test; here the whole graph is exactly the two files, and what they leave outside the bundle
    // is exactly these Node built-ins (no `bun:ffi`, `bun:sqlite` or other runtime module).
    expect(startup.toSorted()).toEqual([
      "packages/client/src/service-liveness.ts",
      "packages/server/src/interlink-peer-startup.ts",
    ])
    expect(pure.external).toEqual(["crypto", "fs", "fs/promises", "path", "timers/promises"])
    expect(reached(startup)).toEqual([])
    const handle = await bundleInputs("packages/server/src/interlink-peer-handle.ts")
    expect(handle.filter((file) => runtime.includes(file))).toEqual([])
    expect(handle).toContain(`${network}text.ts`)
    expect(reached(handle)).toEqual([])
  })

  test("the enrolled start's runtime entry reaches N's store, bootstrap and transport, never issuance", async () => {
    const graph = await bundleInputs("packages/server/src/interlink-peer.ts")
    for (const name of ["store.ts", "bootstrap.ts", "transport.ts", "identity.ts"])
      expect(graph).toContain(`${network}${name}`)
    expect(reached(graph)).toEqual([])
  })

  test("the real service entries cannot reach issuance; the CLI's managed start does reach N's runtime", async () => {
    for (const entry of ["packages/server/src/process.ts", "packages/cli/src/server-process.ts"]) {
      const graph = await bundleInputs(entry)
      expect(graph.length).toBeGreaterThan(100) // A real graph, not an empty build.
      expect([entry, reached(graph)]).toEqual([entry, []])
      // The opposite control: the managed start's own N graph is in this build, so the absence above is not vacuous.
      if (entry === "packages/cli/src/server-process.ts")
        for (const file of [
          "packages/server/src/interlink-peer.ts",
          "packages/server/src/interlink-peer-startup.ts",
          "packages/server/src/interlink-peer-handle.ts",
          `${network}bootstrap.ts`,
          `${network}transport.ts`,
        ])
          expect(graph).toContain(file)
    }
  })
})

async function bundle(entrypoint: string) {
  const temporary = await mkdtemp(path.join(import.meta.dir, ".import-boundary-"))
  const metafile = path.join(temporary, "meta.json")
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "build",
        entrypoint,
        "--target=bun",
        "--format=esm",
        "--packages=bundle",
        "--external=@opentui/core-*",
        // A build-time virtual module (embedded app assets) that only the release build supplies.
        "--external=virtual:opencode-app-assets",
        `--metafile=${metafile}`,
        `--outdir=${path.join(temporary, "out")}`,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (exitCode !== 0) throw new Error(stdout + stderr)
    const metadata: { inputs: Record<string, { imports: Array<{ path: string; external?: boolean }> }> } =
      await Bun.file(metafile).json()
    return {
      inputs: Object.keys(metadata.inputs).map((input) =>
        path.relative(root, path.resolve(root, input)).replaceAll(path.sep, "/"),
      ),
      // Imports left outside the bundle: Node built-ins (reported without their `node:` prefix) and Bun's own modules.
      external: Array.from(
        new Set(
          Object.values(metadata.inputs).flatMap((input) =>
            input.imports.filter((item) => item.external).map((item) => item.path),
          ),
        ),
      ).sort(),
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function bundleInputs(entrypoint: string) {
  return (await bundle(entrypoint)).inputs
}
