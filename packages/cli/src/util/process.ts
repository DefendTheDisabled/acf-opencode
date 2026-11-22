import path from "node:path"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined
// Bun applies --cwd before it loads the entry, so this is the folder whose bunfig.toml preload the CLI started with.
const startDirectory = process.cwd()

export function selfCommand() {
  const runtime = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()
  if (runtime !== "bun" && runtime !== "node" && runtime !== "nodejs") return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (runtime === "node" || runtime === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  return [process.execPath, ...bunFlags(), entrypoint]
}

function nodeFlags() {
  return process.execArgv.flatMap((arg, index, args) => {
    if (index > 0 && args[index - 1] === "--conditions") return []
    if (arg === "--conditions") return args[index + 1] ? [arg, args[index + 1]] : []
    if (arg.startsWith("--conditions=")) return [arg]
    if (
      arg === "--experimental-ffi" ||
      arg === "--use-system-ca" ||
      arg === "--enable-source-maps" ||
      arg === "--no-addons"
    )
      return [arg]
    if (arg === "--no-warnings" || arg.startsWith("--disable-warning=")) return [arg]
    return []
  })
}

// ACF (CP-ocp-091 / CP-ocp-118): run from source as `bun --cwd <packages/cli> --no-env-file --no-install
// src/index.ts`, the CLI gets its Solid preload from that folder's bunfig.toml. A respawned service inherits the
// caller's working folder, and the TUI changes to the project, so without these flags the service cannot load TSX and
// loads the project's bunfig and .env. The CP-ocp-118 launcher keeps the caller's working folder instead, with
// `--config=<file>` pinning bunfig and `--preload <file>` naming the Solid preload; forward both, with relative paths
// made absolute against the start folder.
function bunFlags() {
  const args = process.execArgv
  // The values of the paired flags, found left to right, so a value that looks like a flag is still a value.
  const values = args.reduce<number[]>(
    (found, arg, index) => (found.includes(index) || !paired.has(arg) ? found : [...found, index + 1]),
    [],
  )
  // Another Bun option may take a value that looks like one of these flags; without a full grammar of Bun's options,
  // a command line with anything else keeps the CP-ocp-091 forwarding.
  if (!args.every((arg, index) => values.includes(index) || known(arg)))
    return args.flatMap((arg, index) => {
      if (index > 0 && args[index - 1] === "--cwd") return []
      if (arg === "--cwd" || arg.startsWith("--cwd=")) return ["--cwd", startDirectory]
      if (arg === "--no-env-file" || arg === "--no-install") return [arg]
      return []
    })
  return args.flatMap((arg, index) => {
    if (values.includes(index)) return []
    if (arg === "--cwd" || arg.startsWith("--cwd=")) return ["--cwd", startDirectory]
    if (arg === "--no-env-file" || arg === "--no-install") return [arg]
    // An empty `--config=` is Bun's default selection, not a named file: nothing to forward.
    const config = arg.startsWith("--config=") ? arg.slice("--config=".length) : arg.startsWith("-c=") ? arg.slice(3) : ""
    if (config) return [`--config=${path.resolve(startDirectory, config)}`]
    if (arg === "--preload" || arg === "-r") return index + 1 < args.length ? ["--preload", preload(args[index + 1])] : []
    const value = arg.startsWith("--preload=") ? arg.slice("--preload=".length) : arg.startsWith("-r=") ? arg.slice(3) : ""
    if (value) return ["--preload", preload(value)]
    return []
  })
}

const paired = new Set(["--cwd", "--preload", "-r"])
const known = (arg: string) =>
  paired.has(arg) ||
  arg === "--no-env-file" ||
  arg === "--no-install" ||
  ["--cwd=", "--config=", "-c=", "--preload=", "-r="].some((prefix) => arg.startsWith(prefix))

// A preload resolves as Bun resolved it for this process, from the start folder, so a service that starts in another
// folder loads the same file. A name Bun cannot resolve here is passed on as given, for the service to report.
function preload(value: string) {
  if (path.isAbsolute(value)) return value
  if (value.startsWith(".")) return path.resolve(startDirectory, value)
  try {
    return Bun.resolveSync(value, startDirectory)
  } catch {
    return value
  }
}
