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

// The channel is a build-time constant, so each case runs the updater in a child built with that channel defined.
async function build(channel: string, version: string): Promise<Report> {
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
  // apply() refuses before it detects an install method, so even method probes never run.
  for (const call of [acf.result.latest, acf.result.upgrade, acf.result.apply])
    expect(call.error).toBe(
      "UpgradeError: OpenCode's update service and installers would replace ACF with upstream OpenCode.",
    )
}, 30_000)

test("negative control: the same updater on the latest channel asks the service and installs upstream", async () => {
  const latest = await build("latest", "2.2.5")
  expect(latest.requests).toContain("https://opencode.ai/update/api/latest/cli/npm?current=2.2.5")
  expect(latest.result.latest).toEqual({ value: "9.9.9" })
  expect(latest.commands).toContainEqual(["npm", "install", "--global", "--force", "opencode-ai@9.9.9"])
}, 30_000)
