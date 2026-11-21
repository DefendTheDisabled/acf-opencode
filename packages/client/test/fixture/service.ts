import { appendFile, rename, rm, writeFile } from "node:fs/promises"

const [registration, mode, delay] = process.argv.slice(2)
if (registration === undefined || mode === undefined) throw new Error("Missing service fixture arguments")
if (mode === "failed") process.exit(1)
if (mode === "stderr-failed") {
  process.stderr.write("x".repeat(16_384) + "\nactionable startup failure\n")
  process.exit(1)
}
if (mode === "record-start") {
  await writeFile(registration + ".started", "")
  process.exit(1)
}
if (mode === "environment") {
  await writeFile(registration + ".environment", process.env.OPENCODE_SERVICE_ENV_TEST ?? "")
  await writeFile(registration + ".handoff", process.env.OPENCODE_PTY_HANDOFF ?? "null")
}
if (mode === "signal") process.kill(process.pid, process.platform === "win32" ? "SIGTERM" : "SIGKILL")

let controlled = ""
if (mode === "controlled") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const release = registration + `.release-${process.pid}`
  while (!(await Bun.file(release).exists())) await Bun.sleep(5)
  controlled = await Bun.file(release).text()
  if (controlled === "fail") {
    process.stderr.write("actionable startup failure: storage initialization denied\n")
    process.exit(23)
  }
}

if (mode === "delayed" || mode === "delayed-failed" || mode === "coordinated" || mode === "coordinated-failed-loser") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const owner = await writeFile(registration + ".owner", String(process.pid), { flag: "wx" })
    .then(() => true)
    .catch(() => false)
  if (!owner) process.exit(mode === "coordinated-failed-loser" ? 1 : 0)
  if (mode === "coordinated" || mode === "coordinated-failed-loser") {
    while ((await Bun.file(registration + ".starts").text()).trim().split("\n").length < 2) await Bun.sleep(10)
    if (mode === "coordinated-failed-loser") await Bun.sleep(Number(delay ?? 1_500))
  } else await Bun.sleep(Number(delay))
  if (mode === "delayed-failed") process.exit(1)
}

let requests = 0
let version = "test"
// ACF: old-starting reports 503 until released; rewrite-on-probe points the registration at the service registered in
// the file named by its third argument when first probed; handoff-stall stops answering once it hands off terminals;
// handoff-starting reports 503 once it hands off terminals; handoff-rekey rewrites its registration's password at every
// handoff; probe-rekey rewrites it at every health probe after its first handoff, never at the handoff itself;
// redirect sends its health probe to a closed port.
let stalled = false
let handed = false
let rekeyed = 0
if (
  [
    "old",
    "handoff",
    "old-starting",
    "rewrite-on-probe",
    "handoff-stall",
    "handoff-starting",
    "handoff-rekey",
    "probe-rekey",
  ].includes(mode)
)
  version = "old"
if (mode === "incompatible") version = "1.9.0"
if (mode === "compatible" || mode === "delayed-compatible") version = "2.1.0-next.1"
const id = crypto.randomUUID()
const handoff = {
  directory: registration + ".daemon",
  instanceID: crypto.randomUUID(),
  ticket: crypto.randomUUID(),
  expiresAt: Date.now() + 30_000,
}
const server = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (mode === "protocol" && pathname === "/api/experimental/persistent-pty/handoff") {
      await writeFile(registration + ".handoff-request", "")
      return Response.json({ handoff: null })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff") {
      if (request.method !== "POST" || request.headers.get("authorization") !== "Basic " + btoa("opencode:private"))
        return new Response(null, { status: 401 })
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff-broken")
      return new Response(null, { status: 500 })
    if (
      pathname === "/api/experimental/persistent-pty/handoff" &&
      (mode === "handoff-stall" || mode === "handoff-starting")
    ) {
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      stalled = true
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff-rekey") {
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      await rekey()
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "probe-rekey") {
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      handed = true
      return Response.json({ handoff })
    }
    if (pathname !== "/api/info") return new Response(null, { status: 404 })
    // Once it has handed off, it keeps rewriting its credential, so no checked binding stands until a signal.
    if (mode === "handoff-rekey" && rekeyed > 0) await rekey()
    // The registration changes while the last health answer is on its way, after any check made before that probe.
    if (mode === "probe-rekey" && handed) await rekey()
    if (mode === "redirect") return Response.redirect("http://127.0.0.1:9/api/info", 302)
    if (mode === "handoff-starting" && stalled) {
      await appendFile(registration + ".requests", process.pid + "\n")
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 503 },
      )
    }
    if (mode === "handoff-stall" && stalled) {
      await appendFile(registration + ".requests", process.pid + "\n")
      return new Promise<Response>(() => {})
    }
    if (mode === "unauthorized" && !(await Bun.file(registration + ".release").exists()))
      return Response.json({ error: "unauthorized" }, { status: 401 })
    if (mode === "rewrite-on-probe" && delay !== undefined && !(await Bun.file(registration + ".rewritten").exists())) {
      await writeFile(registration + ".rewrite", await Bun.file(delay).text())
      await rename(registration + ".rewrite", registration)
      await writeFile(registration + ".rewritten", "")
    }
    if (mode === "protocol" && (await Bun.file(registration + ".missing-health").exists()))
      return new Response(null, { status: 404 })
    requests += 1
    if (mode === "starting" || mode === "old-starting") await writeFile(registration + ".status-request", "")
    if ((mode === "hanging" || controlled === "hang") && !(await Bun.file(registration + ".release").exists())) {
      await appendFile(registration + ".requests", process.pid + "\n")
      return new Promise<Response>(() => {})
    }
    if (mode === "modern" && requests === 1) {
      await writeFile(registration + ".first-request", "")
      while (!(await Bun.file(registration + ".release").exists())) await Bun.sleep(5)
      return new Response(null, { status: 503 })
    }
    if ((mode === "starting" || mode === "old-starting") && !(await Bun.file(registration + ".release").exists()))
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 503 },
      )
    if (mode === "failed-owner")
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 500 },
      )
    return Response.json({
      version,
      pid: process.pid,
      urls: [server.url.toString()],
      paths: { tmp: "/tmp/opencode" },
    })
  },
})

// Install handlers before publishing: a test may signal as soon as the registration appears.
if (controlled !== "hang") {
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

await writeFile(
  registration + ".tmp",
  JSON.stringify({
    id,
    version,
    url: server.url.toString(),
    pid: process.pid,
    password: "private",
  }),
  { mode: 0o600 },
)
await rename(registration + ".tmp", registration)
// A service that reports something on stderr long after startup, when no client reads a pipe anymore.
if (mode === "stderr-later") setTimeout(() => process.stderr.write("late service warning\n"), 200)

async function rekey() {
  rekeyed += 1
  await writeFile(
    registration + ".rekey",
    JSON.stringify({ id, version, url: server.url.toString(), pid: process.pid, password: `rotated-${rekeyed}` }),
  )
  await rename(registration + ".rekey", registration)
}

async function shutdown(signal?: NodeJS.Signals) {
  if (signal !== undefined) await writeFile(registration + ".signal", signal)
  // A lingering server unregisters on SIGTERM but keeps running, and holds its port, until killed.
  if (mode === "lingering") {
    await rm(registration, { force: true })
    await writeFile(registration + ".unregistered", "")
    await Bun.sleep(Number(delay))
  }
  server.stop(true)
  process.exit()
}
