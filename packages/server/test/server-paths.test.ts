// ACF: CP-int-015. Server info's experimental `paths`: the folders the service itself resolved, through the real server
// process on a loopback socket. Each layout runs in its own process, because the folders are fixed when the modules
// load: the side-by-side launcher home, the default XDG home and OPENCODE_CONFIG_DIR must each report their own folders,
// never the test process's or another layout's.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { systemDirectory } from "@opencode/core/config/discovery"

type Paths = { config: string; state: string; configDirs: string[] }

const fixture = path.join(import.meta.dir, "fixture", "server-paths-child.ts")
const roots: string[] = []
const temporary = (label: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), `opencode-server-paths-${label}-`))
  roots.push(dir)
  return dir
}

/** Runs the fixture with only these variables beside what the platform needs, and reads its reported paths. */
async function reported(env: Record<string, string>): Promise<Paths | null> {
  const temp = temporary("tmp")
  const base: Record<string, string> = { PATH: process.env.PATH ?? "", TEMP: temp, TMP: temp, TMPDIR: temp }
  if (process.platform === "win32") for (const key of ["SystemRoot", "SystemDrive", "windir", "ComSpec"]) if (process.env[key]) base[key] = process.env[key]!
  const child = Bun.spawn([process.execPath, fixture], { cwd: path.join(import.meta.dir, ".."), env: { ...base, ...env }, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`fixture exited ${code}: ${err.slice(-2000)}`)
  const line = out.split(/\r?\n/).findLast((l) => l.startsWith("PATHS "))
  if (line === undefined) throw new Error(`fixture printed no paths: ${out.slice(-2000)}`)
  return JSON.parse(line.slice("PATHS ".length)) as Paths | null
}

const home = (dir: string): Record<string, string> => (process.platform === "win32" ? { USERPROFILE: dir, HOME: dir } : { HOME: dir })

test("the side-by-side launcher home and the default XDG home each report their own folders, not the other's or this process's", async () => {
  try {
    // A launcher home: config and state side by side, set through XDG_CONFIG_HOME and XDG_STATE_HOME.
    const launcher = temporary("launcher")
    const side = await reported({
      ...home(temporary("user")),
      XDG_CONFIG_HOME: path.join(launcher, "config"),
      XDG_STATE_HOME: path.join(launcher, "state"),
      XDG_DATA_HOME: path.join(launcher, "data"),
      XDG_CACHE_HOME: path.join(launcher, "cache"),
    })
    expect(side).toEqual({
      config: path.join(launcher, "config", "opencode"),
      state: path.join(launcher, "state", "opencode"),
      configDirs: [systemDirectory(), path.join(launcher, "config", "opencode")],
    })
    // No XDG variables: the defaults under the home folder, ~/.config and ~/.local/state, which are not side by side.
    const user = temporary("default")
    const plain = await reported(home(user))
    expect(plain).toEqual({
      config: path.join(user, ".config", "opencode"),
      state: path.join(user, ".local", "state", "opencode"),
      configDirs: [systemDirectory(), path.join(user, ".config", "opencode")],
    })
    // Confusable: neither layout reports the other's folders, or this test process's own.
    expect(plain!.config).not.toBe(side!.config)
    expect(plain!.state).not.toBe(side!.state)
    for (const reply of [side!, plain!]) expect(reply.state.startsWith(launcher) || reply.state.startsWith(user)).toBe(true)
  } finally {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)

test("OPENCODE_CONFIG_DIR moves Core's own configuration folder, listed last in configDirs; config stays the XDG folder, where plugins keep their settings", async () => {
  try {
    const launcher = temporary("launcher"), moved = path.join(temporary("moved"), "cfg")
    const reply = await reported({
      ...home(temporary("user")),
      XDG_CONFIG_HOME: path.join(launcher, "config"),
      XDG_STATE_HOME: path.join(launcher, "state"),
      XDG_DATA_HOME: path.join(launcher, "data"),
      XDG_CACHE_HOME: path.join(launcher, "cache"),
      OPENCODE_CONFIG_DIR: moved,
    })
    expect(reply).toEqual({
      config: path.join(launcher, "config", "opencode"),
      state: path.join(launcher, "state", "opencode"),
      configDirs: [systemDirectory(), moved],
    })
  } finally {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)
