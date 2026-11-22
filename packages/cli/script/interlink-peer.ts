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
const help = `interlink-peer <${actions.join(" | ")}>
  ${flags.map((flag) => `${flag} <${flag === "--channel" ? "channel" : "absolute path"}>`).join(" ")}
  retire: --grant <original home-grant ID>
  disable-startup / enable-startup: --confirm-stopped
    Confirms the exact home is stopped and no restart is in progress. The helper stops nobody.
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
    const allowed = flags.some((item) => item === flag) || (flag === "--grant" && command === "retire")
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
  const target = await resolveTarget(values, channel)
  if (escape) {
    return startup.recover(command, target, attested)
  }
  const helper = await import("@opencode/server/interlink-peer-helper")
  return helper.run(command satisfies Action, target, grant)
}

async function resolveTarget(values: ReadonlyMap<string, string>, channel: string): Promise<Target> {
  const absolute = (flag: string) => {
    const value = values.get(flag)
    if (!startup.localPath(value)) throw new InputError(`Supply an explicit absolute local path for ${flag}.`)
    return path.normalize(value)
  }
  const directory = async (flag: string) => {
    const value = await realpath(absolute(flag)).catch(() => {
      throw new InputError(`Could not resolve ${flag}.`)
    })
    if (!(await stat(value).catch(() => undefined))?.isDirectory())
      throw new InputError(`${flag} does not name an existing folder.`)
    return value
  }
  const [home, data, state, config] = await Promise.all(
    ["--home-root", "--data-root", "--state-root", "--config-root"].map(directory),
  )
  const rawDatabase = absolute("--database")
  const database = path.join(
    await realpath(path.dirname(rawDatabase)).catch(() => {
      throw new InputError("Could not resolve the database folder.")
    }),
    path.basename(rawDatabase),
  )
  const vault = absolute("--vault")
  if (![data, state, config, database].every((item) => startup.beneath(home, item)))
    throw new InputError("The resolved data, state, config and database paths must belong to the exact home.")
  const name = ServiceConfig.filename(channel)
  const legacy = ServiceConfig.legacyFilename(channel)
  const configFiles: Target["configFiles"] = legacy === undefined ? [name] : [name, legacy]
  const registrations: Target["registrations"] = [
    name,
    ...(legacy ? [legacy] : []),
    ...(name !== "service.json" && channel !== "local" ? ["service.json"] : []),
  ]
  return { home, data, state, config, database, vault, channel, configFiles, registrations }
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
