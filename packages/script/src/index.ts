import semver from "semver"
import path from "path"
import { git } from "./git.js"

const rootPkgPath = path.resolve(import.meta.dir, "../../../package.json")
const rootPkg = await Bun.file(rootPkgPath).json()
const expectedBunVersion = rootPkg.packageManager?.split("@")[1]

if (!expectedBunVersion) {
  throw new Error("packageManager field not found in root package.json")
}

// relax version requirement
const expectedBunVersionRange = `^${expectedBunVersion}`

if (!semver.satisfies(process.versions.bun, expectedBunVersionRange)) {
  throw new Error(`This script requires bun@${expectedBunVersionRange}, but you are using bun@${process.versions.bun}`)
}

const env = {
  OPENCODE_CHANNEL: process.env["OPENCODE_CHANNEL"],
  OPENCODE_VERSION: process.env["OPENCODE_VERSION"],
}
// ACF: the "acf" channel belongs to ACF release versions such as 2.2.5-acf.1. Its binaries never ask OpenCode's
// update service (packages/cli/src/services/updater.ts) and keep their own database and service files.
const ACF_RELEASE = /^v?\d+\.\d+\.\d+-acf\.\d+$/
const CHANNEL = await (async () => {
  if (env.OPENCODE_CHANNEL) return env.OPENCODE_CHANNEL
  if (env.OPENCODE_VERSION && ACF_RELEASE.test(env.OPENCODE_VERSION)) return "acf"
  if (env.OPENCODE_VERSION && !env.OPENCODE_VERSION.startsWith("0.0.0-")) return "latest"
  const branch = await git`git branch --show-current`.text().then((x) => x.trim())
  if (!branch) return "detached"
  const channel = branch.replace(/[^a-zA-Z0-9._-]/g, "-")
  // A preview branch named like the release channel, in any case, keeps neither its identity nor its state files.
  if (channel.toLowerCase() === "acf") return `branch-${channel}`
  if (/^[a-zA-Z0-9]/.test(channel)) return channel
  return `branch-${channel}`
})()
if (CHANNEL.toLowerCase() === "acf" && (CHANNEL !== "acf" || !ACF_RELEASE.test(env.OPENCODE_VERSION ?? "")))
  throw new Error(
    `The acf channel needs an ACF release version such as OPENCODE_VERSION=2.2.5-acf.1, not ${CHANNEL}@${env.OPENCODE_VERSION ?? "(none)"}`,
  )
const IS_PREVIEW = CHANNEL !== "latest"

// The release workflow's plan job owns release versions; builds only read them.
const VERSION = (() => {
  if (env.OPENCODE_VERSION) return env.OPENCODE_VERSION
  if (!IS_PREVIEW) throw new Error("OPENCODE_VERSION is required for latest-channel builds")
  return `0.0.0-${CHANNEL}-${previewBuildNumber()}`
})()

function previewBuildNumber() {
  const runNumber = process.env["GITHUB_RUN_NUMBER"]
  if (!runNumber) return new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")
  const runAttempt = process.env["GITHUB_RUN_ATTEMPT"]
  if (runAttempt && runAttempt !== "1") return `${runNumber}.${runAttempt}`
  return runNumber
}

const bot = ["actions-user", "opencode", "opencode-agent[bot]"]
const teamPath = path.resolve(import.meta.dir, "../../../.github/TEAM_MEMBERS")
const team = [
  ...(await Bun.file(teamPath)
    .text()
    .then((x) => x.split(/\r?\n/).map((x) => x.trim()))
    .then((x) => x.filter((x) => x && !x.startsWith("#")))),
  ...bot,
]

export const Script = {
  get channel() {
    return CHANNEL
  },
  get version() {
    return VERSION
  },
  get preview() {
    return IS_PREVIEW
  },
  get team() {
    return team
  },
}
console.log(`opencode script`, JSON.stringify(Script, null, 2))
