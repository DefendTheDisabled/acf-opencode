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

  test("the disabled-startup entry loads no store, FFI backend, transport or issuer", async () => {
    const graph = await bundleInputs("packages/server/src/interlink-peer-startup.ts")
    const runtime = ["store.ts", "store.win32.ts", "store.posix.ts", "transport.ts", "identity.ts"].map(
      (name) => `${network}${name}`,
    )
    expect(graph.filter((file) => runtime.includes(file))).toEqual([])
    expect(reached(graph)).toEqual([])
  })

  test("the real service entries cannot reach issuance", async () => {
    for (const entry of ["packages/server/src/process.ts", "packages/cli/src/server-process.ts"]) {
      const graph = await bundleInputs(entry)
      expect(graph.length).toBeGreaterThan(100) // A real graph, not an empty build.
      expect([entry, reached(graph)]).toEqual([entry, []])
    }
  })
})

async function bundleInputs(entrypoint: string) {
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
    const metadata = await Bun.file(metafile).json()
    return Object.keys(metadata.inputs).map((input) =>
      path.relative(root, path.resolve(root, input)).replaceAll(path.sep, "/"),
    )
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
