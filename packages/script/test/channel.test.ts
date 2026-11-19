import { expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { git } from "../src/git"

// Script reads its environment once, at import, so each case runs the channel fixture in its own process.
async function channel(env: Record<string, string>, cwd = path.join(import.meta.dir, "..")) {
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixture", "channel.ts")], {
    cwd,
    env: { ...process.env, OPENCODE_CHANNEL: "", OPENCODE_BUMP: "", OPENCODE_VERSION: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exit, channel: /SAFE02_CHANNEL=(\S+)/.exec(stdout)?.[1], stderr }
}

// A preview build takes its channel from the current branch.
async function onBranch(branch: string, env: Record<string, string> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "channel-"))
  try {
    // The constructed Git environment drops inherited repository redirects such as GIT_DIR, so the fixture is the repo.
    await git`git init -q -b ${branch}`.cwd(root).quiet()
    return await channel(env, root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("ACF release versions build the acf channel; other release versions stay on latest", async () => {
  expect(await channel({ OPENCODE_VERSION: "2.2.5-acf.1" })).toMatchObject({ exit: 0, channel: "acf" })
  expect(await channel({ OPENCODE_VERSION: "v2.2.5-acf.12" })).toMatchObject({ exit: 0, channel: "acf" })
  // Negative controls: upstream's release versions, and an explicit channel, keep upstream's rule.
  expect(await channel({ OPENCODE_VERSION: "2.2.5" })).toMatchObject({ exit: 0, channel: "latest" })
  expect(await channel({ OPENCODE_VERSION: "2.2.5-beta.1" })).toMatchObject({ exit: 0, channel: "latest" })
  expect(await channel({ OPENCODE_VERSION: "2.2.5-acf.1", OPENCODE_CHANNEL: "beta" })).toMatchObject({
    exit: 0,
    channel: "beta",
  })
}, 30_000)

test("preview builds never take the acf channel", async () => {
  // A branch spelled like the release channel, in any case, is renamed; other branch names are kept.
  expect(await onBranch("acf")).toMatchObject({ exit: 0, channel: "branch-acf" })
  expect(await onBranch("ACF")).toMatchObject({ exit: 0, channel: "branch-ACF" })
  expect(await onBranch("acf-main")).toMatchObject({ exit: 0, channel: "acf-main" })
  // A preview version that merely ends like an ACF release keeps the branch rule.
  expect(await onBranch("dev", { OPENCODE_VERSION: "0.0.0-dev-acf.1" })).toMatchObject({ exit: 0, channel: "dev" })
}, 30_000)

test("the acf channel is refused without an ACF release version", async () => {
  for (const env of [
    { OPENCODE_CHANNEL: "acf", OPENCODE_VERSION: "2.2.5" },
    { OPENCODE_CHANNEL: "acf", OPENCODE_VERSION: "0.0.0-acf-1" },
    { OPENCODE_CHANNEL: "ACF", OPENCODE_VERSION: "2.2.5-acf.1" },
  ]) {
    const result = await channel(env)
    expect(result.exit).not.toBe(0)
    expect(result.stderr).toContain("The acf channel needs an ACF release version")
  }
  expect(await channel({ OPENCODE_CHANNEL: "acf", OPENCODE_VERSION: "2.2.5-acf.1" })).toMatchObject({
    exit: 0,
    channel: "acf",
  })
}, 30_000)
