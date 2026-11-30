import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Updater } from "../src/services/updater"

type Outcome = { value?: unknown; error?: string }
type Report = {
  result: Record<"run" | "check" | "latest" | "upgrade" | "apply", Outcome>
  requests: string[]
  commands: string[][]
}
// What apply() alone did when the updater found the CLI installed as a package.
type Installed = { result: { apply: Outcome }; requests: string[]; commands: string[][] }

const refusal = "UpgradeError: OpenCode's update service and installers would replace ACF with upstream OpenCode."

// The channel is a build-time constant, so each case runs the updater in a child built with that channel defined.
// With a layout the child's updater finds an installed copy (see the fixture) and only apply() runs.
async function spawn(channel: string, version: string, layout?: "npm" | "volta"): Promise<unknown> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-updater-acf-"))
  try {
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.OPENCODE_DISABLE_AUTOUPDATE
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
        "--define",
        `OPENCODE_VERSION:${JSON.stringify(version)}`,
        path.join(import.meta.dir, "fixture", "updater-channel.ts"),
        root,
        ...(layout ? [layout] : []),
      ],
      { cwd: path.join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" },
    )
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(exit, stderr).toBe(0)
    return JSON.parse(stdout.trim().split("\n").at(-1)!)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const build = (channel: string, version: string) => spawn(channel, version) as Promise<Report>
const installed = (channel: string, version: string, layout: "npm" | "volta") =>
  spawn(channel, version, layout) as Promise<Installed>

test("only local, ACF and disabled builds skip the background check", () => {
  expect(Updater.skipReason("local", undefined)).toBe("local-install")
  expect(Updater.skipReason("acf", undefined)).toBe("acf-build")
  expect(Updater.skipReason("latest", "true")).toBe("disabled")
  expect(Updater.skipReason("latest", undefined)).toBeUndefined()
  expect(Updater.skipReason("acf-main", undefined)).toBeUndefined()
})

test("an ACF build never asks OpenCode's update service or runs an installer", async () => {
  const acf = await build("acf", "2.2.5-acf.1")
  expect(acf.requests).toEqual([])
  expect(acf.commands).toEqual([])
  expect(acf.result.run).toEqual({ value: null })
  expect(acf.result.check.value).toMatchObject({ type: "unavailable" })
  expect(String((acf.result.check.value as { message: string }).message)).toContain("acf-opencode/releases")
  for (const call of [acf.result.latest, acf.result.upgrade, acf.result.apply]) expect(call.error).toBe(refusal)
}, 30_000)

// A source checkout has no installed copy for apply() to probe or manage, so the test above cannot tell a refusal made
// first from one made after the install-method probe or the managed-copy lookup. These run apply() on a copy installed
// as a package and as a Volta-managed copy, where either step would show as a command or an update-service request.
for (const layout of ["npm", "volta"] as const)
  test(`an ACF build's apply() refuses a ${layout} install before probing it or asking the service`, async () => {
    const acf = await installed("acf", "2.2.5-acf.1", layout)
    expect(acf.result.apply.error).toBe(refusal)
    expect(acf.commands).toEqual([])
    expect(acf.requests).toEqual([])
  }, 30_000)

test("negative control: on latest, apply() probes an npm install, asks the service and installs", async () => {
  const latest = await installed("latest", "2.2.5", "npm")
  expect(latest.result.apply).toEqual({ value: null })
  expect(latest.commands.filter(([command, subcommand]) => command === "npm" && subcommand === "list")).toHaveLength(1)
  expect(latest.commands.some((command) => command.includes("install") && command.includes("opencode-ai@9.9.9"))).toBe(
    true,
  )
  expect(latest.requests).toEqual(["https://opencode.ai/update/api/latest/cli/npm?current=2.2.5"])
}, 30_000)

test("negative control: on the latest channel apply() asks the update service about a Volta-managed copy", async () => {
  const latest = await installed("latest", "2.2.5", "volta")
  expect(latest.commands).toEqual([])
  expect(latest.requests).toEqual(["https://opencode.ai/update/api/latest/cli/npm?current=2.2.5"])
  expect(latest.result.apply.error).toBe(
    "Error: OpenCode is managed by Volta. Update it with volta install opencode-ai@9.9.9",
  )
}, 30_000)

test("negative control: the same updater on the latest channel asks the service and installs upstream", async () => {
  const latest = await build("latest", "2.2.5")
  expect(latest.requests).toContain("https://opencode.ai/update/api/latest/cli/npm?current=2.2.5")
  expect(latest.result.latest).toEqual({ value: "9.9.9" })
  // ACF: upstream's npm installer now passes --allow-scripts for the package (#51554); the negative control follows it.
  expect(latest.commands).toContainEqual([
    "npm",
    "install",
    "--global",
    "--allow-scripts=opencode-ai",
    "--force",
    "opencode-ai@9.9.9",
  ])
}, 30_000)
