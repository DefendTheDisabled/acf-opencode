/**
 * Shows a file or folder in the system file manager, selected in its parent folder. On Windows, WSL and macOS every
 * target, folders included, goes to a select operation, never to an "open this object" command, so a path that changes
 * kind between the check and the launch still cannot be run. On Linux, when no file manager answers FileManager1,
 * xdg-open opens the parent folder; a parent replaced by a file in the moment between the check and that fallback would
 * be opened as a file. Every command takes the path as a separate argument or an environment variable, never as shell
 * text.
 */
import { existsSync } from "node:fs"
import { stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export type Platform = "win32" | "darwin" | "linux" | "wsl"

export type Outcome =
  | { type: "shown"; path: string }
  | { type: "missing"; path: string }
  | { type: "network"; path: string }
  | { type: "failed"; path: string }

export interface Reveal {
  cmd: string[]
  env?: Record<string, string>
  /** Windows: hand `cmd` to the process exactly as written; explorer.exe parses its own command line. */
  verbatim?: boolean
  /** Whether the exit code says if it worked. explorer.exe exits 1 even when it works. */
  wait?: boolean
  /** Run if this command fails. */
  fallback?: Reveal
}

export interface RevealOptions {
  platform?: Platform
  /** Runs a command and resolves to its stdout, or undefined if it fails. Tests replace it. */
  output?: (cmd: string[]) => Promise<string | undefined>
  /** Runs a reveal plan and resolves whether it worked. Tests replace it. */
  run?: (reveal: Reveal) => Promise<boolean>
}

let detected: Platform | undefined

/** Where this process runs. Detected once, on the first click that needs it. */
export function platform(): Platform {
  if (detected) return detected
  if (process.platform === "win32") return (detected = "win32")
  if (process.platform === "darwin") return (detected = "darwin")
  const wsl = process.env.WSL_DISTRO_NAME || existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")
  return (detected = wsl ? "wsl" : "linux")
}

// Drive paths and UNC paths, with either separator.
const WINDOWS = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/

/**
 * Written network addresses (\\server\share, //server/share) make Windows connect to the server with the user's
 * sign-in, so they are refused before anything touches the disk; WSL's own shares pass. Device paths such as \\.\ are
 * refused with them. This reads the spelling only: a mapped drive letter or a link on a local disk that leads to a share
 * is followed like any other local path.
 */
export function network(input: string) {
  return /^[\\/]{2}/.test(input) && !/^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]/i.test(input)
}

/**
 * The local path a Markdown link points to, as candidates in order of preference, or undefined for a web or relative
 * link. A bare path may be percent-encoded, so it is offered as written and decoded. A scheme-relative link
 * (//host/...) on Windows is a network path, refused like one.
 */
export function linkPaths(href: string, where: Platform): string[] | undefined {
  const windows = where === "win32" || where === "wsl"
  if (/^file:/i.test(href)) {
    const url = URL.canParse(href) ? new URL(href) : undefined
    const pathname = url && decode(url.pathname)
    if (!url || pathname === undefined) return
    if (url.hostname && url.hostname !== "localhost") return [`\\\\${url.hostname}${pathname.replaceAll("/", "\\")}`]
    if (/^\/[A-Za-z]:\//.test(pathname)) return windows ? [pathname.slice(1)] : undefined
    return where === "win32" ? undefined : [pathname]
  }
  const local = (WINDOWS.test(href) && windows) || (/^\/[^/]/.test(href) && where !== "win32")
  if (!local) return
  const decoded = decode(href)
  return decoded === undefined || decoded === href ? [href] : [href, decoded]
}

function decode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return
  }
}

/**
 * Shows the first candidate that exists. Candidates are readings of one clicked path in order of preference, so they
 * share their start: a network path refuses all of them before anything touches the disk.
 */
export async function reveal(candidates: string[], options: RevealOptions = {}): Promise<Outcome> {
  const where = options.platform ?? platform()
  const shortest = candidates.at(-1) ?? ""
  if (candidates.some(network)) return { type: "network", path: shortest }
  const output = options.output ?? capture
  const found = await locate(candidates, where, output)
  if (!found) return { type: "missing", path: shortest }
  const shown = where === "wsl" ? await windowsPath(found, output) : found
  // A Linux path's Windows form is WSL's own share; anything else is refused, as written network paths are.
  if (shown !== undefined && network(shown)) return { type: "network", path: shown }
  const plan = shown === undefined ? undefined : planReveal(shown, where)
  if (!plan) return { type: "failed", path: found }
  return (await (options.run ?? run)(plan)) ? { type: "shown", path: found } : { type: "failed", path: found }
}

async function locate(candidates: string[], where: Platform, output: NonNullable<RevealOptions["output"]>) {
  const local = await Promise.all(candidates.map((candidate) => localPath(candidate, where, output)))
  const results = await Promise.all(
    local.map((file) => (file === undefined ? undefined : stat(file).catch(() => undefined))),
  )
  const index = results.findIndex(Boolean)
  if (index < 0) return
  return where === "wsl" ? normal(candidates[index]!, where) : local[index]!
}

function normal(candidate: string, where: Platform) {
  // A trailing separator goes, except a root's, so a folder written as C:\a\ is shown as C:\a.
  const value = candidate.replace(/(?<=[^\\/:])[\\/]+$/, "")
  if (WINDOWS.test(value) && where !== "darwin" && where !== "linux") return path.win32.normalize(value)
  if (where !== "win32" && value.startsWith("~/")) return path.posix.join(os.homedir(), value.slice(2))
  return value
}

/** The path this process can stat. Under WSL a Windows path goes through wslpath. */
async function localPath(candidate: string, where: Platform, output: NonNullable<RevealOptions["output"]>) {
  const value = normal(candidate, where)
  if (where === "wsl" && WINDOWS.test(value)) return line(await output(["wslpath", "-u", value]))
  if (where !== "win32" && WINDOWS.test(value)) return
  return value
}

/** Under WSL, the Windows form of a path: Windows paths as written, Linux paths through wslpath. */
async function windowsPath(value: string, output: NonNullable<RevealOptions["output"]>) {
  if (WINDOWS.test(value)) return value
  return line(await output(["wslpath", "-w", value]))
}

// A helper's answer is one line: drop only its line ending, since a name may end in a space.
function line(text: string | undefined) {
  const value = text?.replace(/\r?\n$/, "")
  return value ? value : undefined
}

// The path reaches PowerShell as an environment variable and explorer.exe as one quoted argument; it is never part of
// the command text. [char]34 is a double quote, which a Windows path cannot contain. Without the variable, nothing runs.
const POWERSHELL =
  "if (-not $env:OPENCODE_REVEAL) { exit 3 }; " +
  "Start-Process -FilePath explorer.exe -ArgumentList ('/select,' + [char]34 + $env:OPENCODE_REVEAL + [char]34)"

/** The command that shows `target` selected in its folder, or undefined if its path cannot be passed safely. */
export function planReveal(target: string, where: Platform): Reveal | undefined {
  if (where === "win32" || where === "wsl") {
    // explorer.exe groups a quoted field and has no escapes, so a path that holds a double quote (which Windows names
    // cannot) or a control character is refused, not escaped.
    if (!target || /[\u0000-\u001f"]/.test(target)) return
    if (where === "wsl")
      return {
        cmd: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL],
        env: { OPENCODE_REVEAL: target, WSLENV: [process.env.WSLENV, "OPENCODE_REVEAL"].filter(Boolean).join(":") },
        wait: true,
      }
    return { cmd: [explorer(), `/select,"${target}"`], verbatim: true }
  }
  // -R reveals; `open` on an app bundle, which is a folder, would launch it.
  if (where === "darwin") return { cmd: ["open", "-R", target], wait: true }
  // FileManager1 (Nautilus, Dolphin, Nemo, Caja, Thunar) selects the item. Without it, xdg-open opens the parent
  // folder, the only thing it is ever given. Encoding each segment also escapes commas, which dbus-send treats as
  // array separators.
  const uri = "file://" + target.split("/").map(encodeURIComponent).join("/")
  return {
    cmd: [
      "dbus-send",
      "--session",
      "--print-reply",
      "--reply-timeout=5000",
      "--dest=org.freedesktop.FileManager1",
      "--type=method_call",
      "/org/freedesktop/FileManager1",
      "org.freedesktop.FileManager1.ShowItems",
      `array:string:${uri}`,
      "string:",
    ],
    wait: true,
    fallback: { cmd: ["xdg-open", path.posix.dirname(target)], wait: true },
  }
}

function explorer() {
  // With verbatim arguments the program path is not quoted, so it must not contain a space.
  const root = process.env.SystemRoot
  return root && !/[\s"]/.test(root) ? path.win32.join(root, "explorer.exe") : "C:\\Windows\\explorer.exe"
}

export async function run(reveal: Reveal): Promise<boolean> {
  const ok = await Promise.resolve()
    .then(() =>
      Bun.spawn(reveal.cmd, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        env: reveal.env ? { ...process.env, ...reveal.env } : undefined,
        windowsVerbatimArguments: reveal.verbatim,
      }),
    )
    .then((child) => (reveal.wait ? child.exited.then((code) => code === 0) : true))
    .catch(() => false)
  if (ok || !reveal.fallback) return ok
  return run(reveal.fallback)
}

async function capture(cmd: string[]) {
  return Promise.resolve()
    .then(() => Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" }))
    .then(async (child) => {
      const text = await new Response(child.stdout).text()
      return (await child.exited) === 0 ? text : undefined
    })
    .catch(() => undefined)
}
