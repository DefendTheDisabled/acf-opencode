// A detached descendant outlives its intermediate parent and retains the shell's original pipes.
const fs = require("node:fs")
const { spawn } = require("node:child_process")
const [role, pid, release, done] = process.argv.slice(2)
if (role === "parent") {
  const child = spawn(process.execPath, [__filename, "hold", pid, release, done], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  })
  child.unref()
  const ready = setInterval(() => {
    if (!fs.existsSync(pid)) return
    clearInterval(ready)
    process.exit(0)
  }, 10)
}
if (role === "hold") {
  process.stdout.on("error", () => {})
  process.stderr.on("error", () => {})
  process.on("exit", () => fs.writeFileSync(done, "done"))
  fs.writeFileSync(pid, String(process.pid))
  fs.writeSync(1, "descendant-out\n")
  fs.writeSync(2, "descendant-err\n")
  const wait = setInterval(() => {
    if (fs.existsSync(release)) process.exit(0)
  }, 10)
  setTimeout(() => {
    clearInterval(wait)
    process.exit(2)
  }, 20000).unref()
}
