import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { linkPaths, network, planReveal, reveal, run, type Reveal } from "../../src/ui/reveal"

const root = mkdtempSync(path.join(os.tmpdir(), "reveal-"))
const folder = path.join(root, "a b, c")
mkdirSync(folder)
const file = path.join(folder, "report final.md")
writeFileSync(file, "x")
afterAll(() => rmSync(root, { recursive: true, force: true }))

const recorder = () => {
  const plans: Reveal[] = []
  return { plans, run: async (plan: Reveal) => (plans.push(plan), true) }
}

test("Windows selects every target in Explorer, folders included, with the path as one quoted field", () => {
  expect(planReveal("C:\\a b\\c,d & e %USERNAME% !x^.txt", "win32")).toEqual({
    cmd: [expect.stringMatching(/\\explorer\.exe$/i), '/select,"C:\\a b\\c,d & e %USERNAME% !x^.txt"'],
    verbatim: true,
  })
  // A folder is selected in its parent too: Explorer is never handed a bare object to open, which for a file that
  // replaced the folder after the check would run it.
  expect(planReveal("C:\\a b", "win32")?.cmd.slice(1)).toEqual(['/select,"C:\\a b"'])
  expect(planReveal("D:\\", "win32")?.cmd.slice(1)).toEqual(['/select,"D:\\"'])
  // explorer.exe has no escapes inside a quoted field, so a quote, which Windows names cannot hold, is refused.
  expect(planReveal('C:\\a" & calc & "', "win32")).toBeUndefined()
  expect(planReveal("C:\\a\nb", "wsl")).toBeUndefined()
  expect(planReveal("", "wsl")).toBeUndefined()
})

test("WSL hands the path to PowerShell in an environment variable, never in the command text", () => {
  const file = planReveal("C:\\a b\\c,d.txt", "wsl")!
  const share = planReveal("\\\\wsl.localhost\\U\\home\\x y", "wsl")!
  for (const plan of [file, share]) {
    expect(plan.cmd.slice(0, 4)).toEqual(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"])
    expect(plan.cmd.join(" ")).not.toContain("a b")
    expect(plan.cmd.join(" ")).not.toContain("x y")
    expect(plan.env?.WSLENV?.split(":")).toContain("OPENCODE_REVEAL")
    expect(plan.wait).toBe(true)
  }
  expect(file.env?.OPENCODE_REVEAL).toBe("C:\\a b\\c,d.txt")
  expect(file.cmd[4]).toContain("'/select,' + [char]34 + $env:OPENCODE_REVEAL + [char]34")
  // Without the variable PowerShell exits before starting anything, rather than opening Explorer's default view.
  expect(file.cmd[4]).toStartWith("if (-not $env:OPENCODE_REVEAL) { exit 3 }; ")
})

test("macOS reveals in Finder and Linux never hands a file to xdg-open", () => {
  // `open` on an app bundle, which is a folder, would launch it; -R only selects.
  expect(planReveal("/Applications/X.app", "darwin")?.cmd).toEqual(["open", "-R", "/Applications/X.app"])
  const linux = planReveal("/home/u/My Files/a,b.xlsx", "linux")!
  expect(linux.cmd).toContain("org.freedesktop.FileManager1.ShowItems")
  // dbus-send splits array items at commas.
  expect(linux.cmd).toContain("array:string:file:///home/u/My%20Files/a%2Cb.xlsx")
  expect(linux.fallback?.cmd).toEqual(["xdg-open", "/home/u/My Files"])
  expect(planReveal("/home/u", "linux")?.fallback?.cmd).toEqual(["xdg-open", "/home"])
})

test("network paths are refused; WSL's own shares and local paths are not", () => {
  expect(network("\\\\nas\\media\\a.mkv")).toBe(true)
  expect(network("//nas/media/a.mkv")).toBe(true)
  expect(network("\\\\.\\pipe\\x")).toBe(true)
  expect(network("\\\\wsl$\\Ubuntu\\home")).toBe(false)
  expect(network("\\\\WSL.localhost\\Ubuntu\\home")).toBe(false)
  expect(network("C:\\a\\b")).toBe(false)
  expect(network("/home/u")).toBe(false)
})

test("a refused network path touches neither the disk nor the network", async () => {
  const runs = recorder()
  const asked: string[][] = []
  const outcome = await reveal(["\\\\nas\\share\\a b", "\\\\nas\\share\\a"], {
    platform: "wsl",
    run: runs.run,
    output: async (cmd) => (asked.push(cmd), undefined),
  })
  expect(outcome).toEqual({ type: "network", path: "\\\\nas\\share\\a" })
  expect(runs.plans).toEqual([])
  expect(asked).toEqual([])
})

test("the longest reading that exists is shown, folders too, and a missing path is reported", async () => {
  const runs = recorder()
  const where = process.platform === "win32" ? "win32" : "linux"
  expect(await reveal([`${file} and more`, file, path.join(folder, "report")], { platform: where, run: runs.run })).toEqual({
    type: "shown",
    path: file,
  })
  expect(await reveal([folder], { platform: where, run: runs.run })).toEqual({ type: "shown", path: folder })
  // Agents often write folders with a trailing separator.
  expect(await reveal([folder + path.sep], { platform: where, run: runs.run })).toEqual({ type: "shown", path: folder })
  expect(runs.plans).toEqual([
    planReveal(file, where)!,
    planReveal(folder, where)!,
    planReveal(folder, where)!,
  ])
  expect(await reveal([path.join(root, "gone.txt")], { platform: where, run: runs.run })).toEqual({
    type: "missing",
    path: path.join(root, "gone.txt"),
  })
  expect(runs.plans).toHaveLength(3)
  expect(await reveal([file], { platform: where, run: async () => false })).toEqual({ type: "failed", path: file })
  // When a shorter reading also exists ("report" beside "report final.md"), the longer one is meant.
  writeFileSync(path.join(folder, "report"), "x")
  expect(await reveal([file, path.join(folder, "report")], { platform: where, run: runs.run })).toEqual({
    type: "shown",
    path: file,
  })
})

test("under WSL, Windows paths are checked through wslpath and shown as written", async () => {
  const runs = recorder()
  const asked: string[][] = []
  // Stand-in for wslpath: map the Windows-form fixture to the real fixture, and Linux paths to a Windows form.
  const output = async (cmd: string[]) => {
    asked.push(cmd)
    if (cmd[1] === "-u") return cmd[2] === "C:\\fixture\\report final.md" ? `${file}\n` : `${root}/nothing\n`
    return `\\\\wsl.localhost\\U${cmd[2]}\n`
  }
  expect(await reveal(["C:/fixture/report final.md", "C:/fixture/report"], { platform: "wsl", run: runs.run, output })).toEqual({
    type: "shown",
    path: "C:\\fixture\\report final.md",
  })
  expect(runs.plans[0]?.env?.OPENCODE_REVEAL).toBe("C:\\fixture\\report final.md")
  expect(asked.map((cmd) => cmd.slice(0, 2))).toEqual([
    ["wslpath", "-u"],
    ["wslpath", "-u"],
  ])
  // A Linux path is checked as is, then converted for Explorer.
  if (process.platform !== "win32") {
    expect(await reveal([file], { platform: "wsl", run: runs.run, output })).toEqual({ type: "shown", path: file })
    expect(runs.plans[1]?.env?.OPENCODE_REVEAL).toBe(`\\\\wsl.localhost\\U${file}`)
  }
  // A local-looking path whose Windows form is a network address (a share mounted in WSL) is refused, not launched.
  const plans = runs.plans.length
  const mounted = async (cmd: string[]) => (cmd[1] === "-u" ? `${file}\n` : "\\\\nas\\share\\report final.md\n")
  expect(await reveal(["C:/fixture/report final.md"], { platform: "wsl", run: runs.run, output: mounted })).toEqual({
    type: "shown",
    path: "C:\\fixture\\report final.md",
  })
  // A Linux-form path (on a Windows host, the fixture without its drive letter, which stat still finds).
  const linux = process.platform === "win32" ? file.slice(2).replaceAll("\\", "/") : file
  expect(await reveal([linux], { platform: "wsl", run: runs.run, output: mounted })).toEqual({
    type: "network",
    path: "\\\\nas\\share\\report final.md",
  })
  expect(runs.plans).toHaveLength(plans + 1)
})

test("local Markdown links become paths; web and relative links do not", () => {
  expect(linkPaths("file:///C:/a%20b/c.md", "win32")).toEqual(["C:/a b/c.md"])
  expect(linkPaths("file://localhost/C:/a/c.md", "wsl")).toEqual(["C:/a/c.md"])
  expect(linkPaths("file:///home/u/a%20b.md", "linux")).toEqual(["/home/u/a b.md"])
  expect(linkPaths("file:///home/u/a.md", "win32")).toBeUndefined()
  expect(linkPaths("file://nas/share/a.md", "win32")).toEqual(["\\\\nas\\share\\a.md"])
  expect(linkPaths("C:\\a\\b.md", "win32")).toEqual(["C:\\a\\b.md"])
  expect(linkPaths("C:/a%20b/c.md", "win32")).toEqual(["C:/a%20b/c.md", "C:/a b/c.md"])
  expect(linkPaths("/home/u/a.md", "darwin")).toEqual(["/home/u/a.md"])
  expect(linkPaths("/home/u/a.md", "win32")).toBeUndefined()
  expect(linkPaths("https://example.com/C:/x", "win32")).toBeUndefined()
  expect(linkPaths("docs/a.md", "win32")).toBeUndefined()
  expect(linkPaths("//cdn.example.com/a.js", "linux")).toBeUndefined()
  // On Windows a scheme-relative link is a network path, which reveal refuses with its own message.
  expect(linkPaths("//files.example.com/share/a.md", "win32")).toEqual(["//files.example.com/share/a.md"])
  expect(network(linkPaths("//files.example.com/share/a.md", "win32")![0]!)).toBe(true)
  expect(linkPaths("mailto:a@b.c", "linux")).toBeUndefined()
})

test("run waits for commands whose exit code means something and falls back when they fail", async () => {
  const bun = process.execPath
  expect(await run({ cmd: [bun, "-e", "process.exit(0)"], wait: true })).toBe(true)
  expect(await run({ cmd: [bun, "-e", "process.exit(3)"], wait: true })).toBe(false)
  expect(
    await run({
      cmd: [bun, "-e", "process.exit(3)"],
      wait: true,
      fallback: { cmd: [bun, "-e", "process.exit(process.env.MARK === 'x' ? 0 : 4)"], env: { MARK: "x" }, wait: true },
    }),
  ).toBe(true)
  expect(await run({ cmd: [path.join(root, "no-such-program")], wait: true })).toBe(false)
})
