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

// ACF (CP-ocp-091): run from source as `bun --cwd <packages/cli> --no-env-file --no-install src/index.ts`, the CLI gets
// its Solid preload from that folder's bunfig.toml. A respawned service inherits the caller's working folder, and the
// TUI changes to the project, so without these flags the service cannot load TSX and loads the project's bunfig and .env.
function bunFlags() {
  return process.execArgv.flatMap((arg, index, args) => {
    if (index > 0 && args[index - 1] === "--cwd") return []
    if (arg === "--cwd" || arg.startsWith("--cwd=")) return ["--cwd", startDirectory]
    if (arg === "--no-env-file" || arg === "--no-install") return [arg]
    return []
  })
}
