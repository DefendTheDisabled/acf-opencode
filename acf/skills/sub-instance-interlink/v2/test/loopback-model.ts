// Explicitly operated, credential-free model for a disposable test home.
import { linkSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, parse, resolve, sep } from "node:path"
import { requirePrivateWindowsDirectory } from "../windows.ts"

const started = Date.now()
const markerName = "owner.json"
const answer = "Hello from the loopback fixture."

function fail(message: string): never {
  throw new Error(message)
}

function argumentsOf(args: string[]): { portFile: string; seconds: number } {
  let portFile: string | undefined
  let seconds: number | undefined
  for (let i = 0; i < args.length; i++) {
    const option = args[i]
    const value = args[++i]
    if (!value || value.startsWith("--")) fail("Expected --port-file <absolute path> and optional --exit-after <seconds>")
    if (option === "--port-file" && portFile === undefined) portFile = value
    else if (option === "--exit-after" && seconds === undefined && /^\d+$/.test(value)) seconds = Number(value)
    else fail("Unknown, duplicate or invalid option")
  }
  if (!portFile || !isAbsolute(portFile)) fail("--port-file must be an absolute path")
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(portFile)) fail("--port-file must be on an absolute drive path")
  if (normalize(portFile) !== resolve(portFile) || /(^|[\\/])\.\.?([\\/]|$)/.test(portFile)) fail("--port-file must be a direct canonical path")
  if (process.platform === "win32" && (basename(portFile).includes(":") || /[. ]$/.test(basename(portFile)))) fail("Invalid port-file name")
  const limit = seconds ?? 900
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1800) fail("--exit-after must be an integer from 1 to 1800")
  return { portFile: resolve(portFile), seconds: limit }
}

// This is a cooperating-operator check, not protection from a hostile local process
// changing paths after inspection. The marked folder must already be private.
async function inspectParent(portFile: string): Promise<void> {
  const parent = dirname(portFile)
  if (basename(portFile).toLowerCase() === markerName) fail("The port file cannot be the owner marker")
  const root = parse(parent).root
  let current = root
  const components = parent.slice(root.length).split(sep).filter(Boolean)
  for (const component of ["", ...components]) {
    if (component) current = join(current, component)
    const item = lstatSync(current)
    if (item.isSymbolicLink() || !item.isDirectory()) fail("Run folder path is redirected or not a directory")
  }
  const actual = realpathSync(parent)
  const comparable = (s: string) => process.platform === "win32" ? normalize(s).toLowerCase() : normalize(s)
  if (comparable(actual) !== comparable(parent)) fail("Run folder must resolve to its own path")
  const markerPath = join(parent, markerName)
  const item = lstatSync(markerPath)
  if (item.isSymbolicLink() || !item.isFile() || item.size > 8192 || item.nlink > 1) fail("Invalid or redirected run-folder marker")
  const windows = process.platform === "win32"
  const uid = windows ? undefined : process.getuid?.()
  if (windows) {
    await requirePrivateWindowsDirectory(parent)
  } else {
    const directory = lstatSync(parent)
    if (uid === undefined || directory.uid !== uid || item.uid !== uid || (directory.mode & 0o077) !== 0) {
      fail("Run folder and marker must be owned by the operator and the folder private")
    }
  }
  const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { owner?: unknown; owner_uid?: unknown; purpose?: unknown } | null
  // POSIX ownership is independent of the shell's USER value, which a clean child need not inherit.
  const sameOwner = windows
    ? typeof marker?.owner === "string" && marker.owner.toLowerCase() === userInfo().username.toLowerCase()
    : uid !== undefined && marker?.owner_uid === uid
  if (!sameOwner || marker?.purpose !== "interlink-loopback-model") fail("Run-folder marker must name this operator and the fixture purpose")
}

function ensureAbsent(path: string): void {
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  fail("Port file already exists; choose a fresh path")
}

async function publish(portFile: string, port: number, deadline: number): Promise<void> {
  await inspectParent(portFile)
  if (Date.now() >= deadline) fail("Fixture expired during startup")
  const temporary = join(dirname(portFile), `.loopback-${crypto.randomUUID()}.tmp`)
  writeFileSync(temporary, JSON.stringify({ port, pid: process.pid }) + "\n", { flag: "wx", mode: 0o600 })
  try {
    // linkSync is an atomic, no-replace publication of the already-complete file.
    linkSync(temporary, portFile)
  } finally {
    try { unlinkSync(temporary) } catch { console.error("Could not remove the fixture's temporary publication file") }
  }
}

const chunk = (fields: object) => `data: ${JSON.stringify({
  id: "chatcmpl-loopback-fixture", object: "chat.completion.chunk", created: 0, model: "echo", ...fields,
})}\n\n`

async function respond(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname
  if (request.method === "GET" && path === "/v1/models") {
    return Response.json({ object: "list", data: [{ id: "echo", object: "model", created: 0, owned_by: "fixture" }] })
  }
  if (request.method !== "POST" || path !== "/v1/chat/completions") return new Response("Not found", { status: 404 })
  let input: { model?: unknown; stream?: unknown }
  try {
    input = await request.json() as typeof input
  } catch {
    return Response.json({ error: { message: "Invalid request" } }, { status: 400 })
  }
  if (!input || typeof input !== "object" || (input.model !== "echo" && input.model !== "scratch-fixture/echo") ||
      (input.stream !== undefined && typeof input.stream !== "boolean")) {
    return Response.json({ error: { message: "Unsupported model or request" } }, { status: 400 })
  }
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  if (!input.stream) return Response.json({
    id: "chatcmpl-loopback-fixture", object: "chat.completion", created: 0, model: "echo",
    choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage,
  })
  const body = [
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    chunk({ choices: [], usage }),
    "data: [DONE]\n\n",
  ].join("")
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
}

if (import.meta.main) {
  try {
    if (process.argv.slice(2).length === 1 && process.argv[2] === "--help") {
      console.log("loopback-model --port-file <new absolute path in marked run folder> [--exit-after 1..1800]")
    } else {
      const { portFile, seconds } = argumentsOf(process.argv.slice(2))
      const deadline = started + seconds * 1000
      let published = false
      let stopServer: (() => void | Promise<void>) | undefined
      // ACL probes are asynchronous; keep the lifetime bounded from startup, including publication.
      const timer = setTimeout(() => {
        if (!published) console.error("Loopback fixture refused: Fixture expired during startup")
        if (stopServer) void stopServer()
        process.exit(published ? 0 : 1)
      }, Math.max(0, deadline - Date.now()))
      try {
        await inspectParent(portFile)
        ensureAbsent(portFile)
        if (Date.now() >= deadline) fail("Fixture expired during startup")
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond })
        stopServer = () => server.stop(true)
        if (!server.port || Date.now() >= deadline) fail("Fixture did not start in time")
        await publish(portFile, server.port, deadline)
        published = true
      } catch (error) {
        clearTimeout(timer)
        if (stopServer) await stopServer()
        throw error
      }
      console.log("Loopback fixture ready; port file published.")
    }
  } catch (error) {
    // Never print a request, header, prompt, or filesystem contents.
    console.error(`Loopback fixture refused: ${error instanceof Error ? error.message : "unknown error"}`)
    process.exitCode = 1
  }
}
