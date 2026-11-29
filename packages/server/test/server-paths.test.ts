// ACF: CP-int-015. Server info's experimental `paths`: the folders the service itself resolved, through the real server
// process on a loopback socket. Each layout runs in its own process, because the folders are fixed when the modules
// load: the side-by-side launcher home, the default XDG home and OPENCODE_CONFIG_DIR must each report their own folders,
// never the test process's or another layout's.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { systemDirectory } from "@opencode/core/config/discovery"

type Paths = { config: string; state: string; configDirs: string[] }
type Entry = { type: string; path?: string; info?: { username?: string } }

const fixture = path.join(import.meta.dir, "fixture", "server-paths-child.ts")
const cwd = path.join(import.meta.dir, "..")
const roots: string[] = []
const temporary = (label: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), `opencode-server-paths-${label}-`))
  roots.push(dir)
  return dir
}

/**
 * Runs the fixture with only these variables beside what the platform needs: its reported paths and, only when
 * `config` asks for it, `/api/config`'s list (empty otherwise), so ordinary layouts never load managed configuration.
 */
async function served(env: Record<string, string>, folder = cwd, config = false): Promise<{ paths: Paths | null; entries: Entry[] }> {
  const temp = temporary("tmp")
  const base: Record<string, string> = { PATH: process.env.PATH ?? "", TEMP: temp, TMP: temp, TMPDIR: temp }
  if (process.platform === "win32") for (const key of ["SystemRoot", "SystemDrive", "windir", "ComSpec"]) if (process.env[key]) base[key] = process.env[key]!
  const child = Bun.spawn([process.execPath, fixture, ...(config ? ["--config"] : [])], { cwd: folder, env: { ...base, ...env }, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`fixture exited ${code}: ${err.slice(-2000)}`)
  const line = (mark: string) => {
    const found = out.split(/\r?\n/).findLast((l) => l.startsWith(`${mark} `))
    if (found === undefined) throw new Error(`fixture printed no ${mark}: ${out.slice(-2000)}`)
    return JSON.parse(found.slice(mark.length + 1)) as unknown
  }
  return { paths: line("PATHS") as Paths | null, entries: config ? (line("CONFIG") as Entry[]) : [] }
}
const reported = async (env: Record<string, string>) => (await served(env)).paths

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
      configDirs: [path.join(launcher, "config", "opencode"), systemDirectory()],
    })
    // No XDG variables: the defaults under the home folder, ~/.config and ~/.local/state, which are not side by side.
    const user = temporary("default")
    const plain = await reported(home(user))
    expect(plain).toEqual({
      config: path.join(user, ".config", "opencode"),
      state: path.join(user, ".local", "state", "opencode"),
      configDirs: [path.join(user, ".config", "opencode"), systemDirectory()],
    })
    // Confusable: neither layout reports the other's folders, or this test process's own.
    expect(plain!.config).not.toBe(side!.config)
    expect(plain!.state).not.toBe(side!.state)
    for (const reply of [side!, plain!]) expect(reply.state.startsWith(launcher) || reply.state.startsWith(user)).toBe(true)
  } finally {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)

test("OPENCODE_CONFIG_DIR moves Core's own configuration folder, given first in configDirs and resolved when relative; config stays the XDG folder, where plugins keep their settings", async () => {
  try {
    const launcher = temporary("launcher"), moved = path.join(temporary("moved"), "cfg")
    const xdg = {
      XDG_CONFIG_HOME: path.join(launcher, "config"),
      XDG_STATE_HOME: path.join(launcher, "state"),
      XDG_DATA_HOME: path.join(launcher, "data"),
      XDG_CACHE_HOME: path.join(launcher, "cache"),
    }
    const reply = await reported({ ...home(temporary("user")), ...xdg, OPENCODE_CONFIG_DIR: moved })
    expect(reply).toEqual({
      config: path.join(launcher, "config", "opencode"),
      state: path.join(launcher, "state", "opencode"),
      configDirs: [moved, systemDirectory()],
    })
    // A folder named relative to the service's working folder works, and is reported as the absolute folder it names.
    const working = temporary("working")
    const named = await served({ ...home(temporary("user")), ...xdg, OPENCODE_CONFIG_DIR: "cfg" }, working)
    expect(named.paths!.configDirs).toEqual([path.join(working, "cfg"), systemDirectory()])
    // On Windows the system folder comes from ProgramData, which may be relative too; it is listed resolved, existing or not.
    if (process.platform === "win32") {
      const system = await served({ ...home(temporary("user")), ...xdg, OPENCODE_CONFIG_DIR: moved, ProgramData: "pd" }, working)
      expect(system.paths!.configDirs).toEqual([moved, path.join(working, "pd", "opencode")])
    }
  } finally {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
}, 120_000)

// The system folder is fixed outside Windows (/etc/opencode, /Library/Application Support/opencode), so a test can
// give it settings only where ProgramData names it.
test.skipIf(process.platform !== "win32")(
  "configDirs is in the order Core applies conflicting settings: the global folder's are overridden by the system folder's",
  async () => {
    try {
      const root = temporary("order"), programData = path.join(root, "programdata"), global = path.join(root, "global")
      const system = path.join(programData, "opencode")
      for (const dir of [system, global]) mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(global, "opencode.json"), JSON.stringify({ username: "from-global" }))
      writeFileSync(path.join(system, "opencode.json"), JSON.stringify({ username: "from-system" }))
      const { paths, entries } = await served({
        ...home(temporary("user")),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_CONFIG_DIR: global,
        ProgramData: programData,
      }, cwd, true)
      // Core's own list, lowest priority first: the document that sets username last is the one that applies.
      const setting = entries.filter((entry) => entry.type === "document" && entry.info?.username !== undefined)
      expect(setting.map((entry) => entry.info!.username)).toEqual(["from-global", "from-system"])
      const folders = setting.map((entry) => path.dirname(entry.path!))
      expect(paths!.configDirs).toEqual(folders)
      expect(paths!.configDirs.at(-1)).toBe(system)
    } finally {
      for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
    }
  },
  120_000,
)
