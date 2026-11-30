// ACF: CP-ocp-114. Commissioned explicit-target helper, not a tool or a service lifecycle route.
import type { Action, Target } from "@opencode/server/interlink-peer-helper"
import { InterlinkPeerStartup as startup } from "@opencode/server/interlink-peer-startup"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"

const actions = [
  "enroll",
  "retire",
  "renew",
  "inspect",
  "repair-permissions",
  "disable-startup",
  "enable-startup",
] as const
type Command = (typeof actions)[number]
const flags = [
  "--home-root",
  "--data-root",
  "--state-root",
  "--config-root",
  "--database",
  "--vault",
  "--channel",
] as const
// The startup escape names only what it touches: the home, its state folder, the vault and the channel.
const escapeFlags = ["--home-root", "--state-root", "--vault", "--channel"] as const
const operands = (list: readonly string[]) =>
  list.map((flag) => `${flag} <${flag === "--channel" ? "channel" : "absolute path"}>`).join(" ")
const help = `interlink-peer <${actions.join(" | ")}>
  ${operands(flags)}
  retire: --grant <original home-grant ID>; the config folder and database need not exist
  disable-startup / enable-startup: ${operands(escapeFlags)} --confirm-stopped
    Confirms the exact home is stopped and no restart is in progress. The helper stops nobody.
A registration left by a crashed service passes only when the process it records is gone. Run the helper on the
machine whose service wrote it: a process ID written on another host, VM or container, or a Windows home reached from
WSL through /mnt/c, can read as gone while that service still runs.
Use resolved OpenCode data/state/config folders, including opencode, and the actual database path.`

class InputError extends Error {}

export async function run(argv: readonly string[]) {
  const command = argv[0] as Command | undefined
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return help
  if (!command || !actions.includes(command)) throw new InputError(help)
  const escape = command === "disable-startup" || command === "enable-startup"
  const values = new Map<string, string>()
  let attested = false
  for (let index = 1; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === "--confirm-stopped" && escape && !attested) {
      attested = true
      continue
    }
    const allowed =
      (escape ? escapeFlags : flags).some((item) => item === flag) || (flag === "--grant" && command === "retire")
    const value = argv[++index]
    if (!allowed || values.has(flag) || !value || value.startsWith("--")) throw new InputError(help)
    values.set(flag, value)
  }
  if (escape && !attested)
    throw new InputError("Pass --confirm-stopped only after the exact home is stopped and no restart is in progress.")
  const channel = values.get("--channel")
  const grant = values.get("--grant")
  if (!startup.validChannel(channel) || (command === "retire" && !/^grt_[A-Za-z0-9_-]{22}$/.test(grant ?? "")))
    throw new InputError(help)
  // The escape resolves nothing it does not use, so a moved-aside data or config folder cannot block recovery.
  if (escape) return startup.recover(command, await recoveryTarget(values, channel), attested)
  const target = await resolveTarget(values, channel, command === "retire")
  const helper = await import("@opencode/server/interlink-peer-helper")
  return helper.run(command satisfies Action, target, grant)
}

const absolute = (values: ReadonlyMap<string, string>, flag: string) => {
  const value = values.get(flag)
  if (!startup.localPath(value)) throw new InputError(`Supply an explicit absolute local path for ${flag}.`)
  return path.normalize(value)
}
const directory = async (values: ReadonlyMap<string, string>, flag: string) => {
  const value = await realpath(absolute(values, flag)).catch(() => {
    throw new InputError(`Could not resolve ${flag}.`)
  })
  if (!(await stat(value).catch(() => undefined))?.isDirectory())
    throw new InputError(`${flag} does not name an existing folder.`)
  return value
}
const registrations = (channel: string): Target["registrations"] => {
  const name = ServiceConfig.filename(channel)
  const legacy = ServiceConfig.legacyFilename(channel)
  return [
    name,
    ...(legacy ? [legacy] : []),
    ...(name !== "service.json" && channel !== "local" ? ["service.json"] : []),
  ]
}

/**
 * Whether the declared folder, or the folder it resolves to, is the `opencode` entry of its own parent: any spelling
 * of native's folder (another case where the namespace ignores case, an alias) and an `opencode` link both qualify.
 */
async function nativeFolder(declared: string, resolved: string) {
  for (const folder of [declared, resolved]) {
    const entry = await realpath(path.join(path.dirname(folder), "opencode")).catch(() => undefined)
    if (entry !== undefined && startup.samePath(entry, resolved)) return true
  }
  return false
}

async function recoveryTarget(values: ReadonlyMap<string, string>, channel: string) {
  const [home, state] = await Promise.all(["--home-root", "--state-root"].map((flag) => directory(values, flag)))
  // The vault is compared with the recorded locator: resolved when it can be, otherwise exactly as recorded.
  const declared = absolute(values, "--vault")
  const vault = await realpath(declared).catch(() => declared)
  return { home, state, vault, channel, registrations: registrations(channel) }
}

/**
 * Retirement opens no database and reads the saved setting only as an observation, so its config folder and the
 * database's folder are taken as declared when they cannot be resolved; the home, data and state folders it binds
 * must still resolve.
 */
async function resolveTarget(values: ReadonlyMap<string, string>, channel: string, retire: boolean): Promise<Target> {
  const [home, data, state] = await Promise.all(
    ["--home-root", "--data-root", "--state-root"].map((flag) => directory(values, flag)),
  )
  const declared = (flag: string) => (retire ? absolute(values, flag) : undefined)
  const config = await directory(values, "--config-root").catch(
    (error) => declared("--config-root") ?? Promise.reject(error),
  )
  const rawDatabase = absolute(values, "--database")
  const database = await startup.databasePath(rawDatabase).catch(() => {
    if (retire) return rawDatabase
    throw new InputError("Could not resolve the database folder.")
  })
  const vault = absolute(values, "--vault")
  if (![data, state, ...(retire ? [] : [config, database])].every((item) => startup.beneath(home, item)))
    throw new InputError("The resolved data, state, config and database paths must belong to the exact home.")
  // Native's data and state folders are always the `opencode` folder in their base folder (util's global-roots). A raw
  // base or another folder would hide a live service's registration from the stopped check and bind folders and place
  // a reference that native never uses. Retirement keeps the folders a grant already binds, so it can end any grant.
  if (!retire)
    for (const [flag, resolved] of [
      ["--data-root", data],
      ["--state-root", state],
    ] as const)
      if (!(await nativeFolder(absolute(values, flag), resolved)))
        throw new InputError(
          `${flag} must be the "opencode" folder inside its base folder, as OpenCode itself resolves it; ${JSON.stringify(absolute(values, flag))} is not.`,
        )
  const name = ServiceConfig.filename(channel)
  const legacy = ServiceConfig.legacyFilename(channel)
  const configFiles: Target["configFiles"] = legacy === undefined ? [name] : [name, legacy]
  return { home, data, state, config, database, vault, channel, configFiles, registrations: registrations(channel) }
}

if (import.meta.main) {
  try {
    const result = await run(process.argv.slice(2))
    console.log(typeof result === "string" ? result : JSON.stringify(result))
  } catch (error) {
    console.error(
      error instanceof InputError || error instanceof startup.OperatorError
        ? error.message
        : "The stopped-home helper refused or could not verify its result. Use inspect before retrying.",
    )
    process.exitCode = 1
  }
}
