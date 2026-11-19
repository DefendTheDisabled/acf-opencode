import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ShellParse } from "@opencode/core/shell/parse"

// cmd.exe is a shell only on Windows. Elsewhere ShellSelect.name keeps the ".exe", as upstream's does, so a
// "cmd.exe" shell gets POSIX rules and the cmd cases below do not apply.
const windows = process.platform === "win32"

// The agent shell tool requests `paths`; scheduled-prompt checks read only `directories` and must stay native.
describe("CP062 scan modes: native directories by default, DD-1 paths only on request", () => {
  const native = (command: string, shell = "pwsh") => Effect.runPromise(ShellParse.scan(command, shell, "C:/workspace"))
  const requested = (command: string, shell = "pwsh") =>
    Effect.runPromise(ShellParse.scan(command, shell, "C:/workspace", { paths: true }))

  test("a wildcard directory change stays a native directory unless paths are requested", async () => {
    expect(await native("Set-Location -Path 'C:/outside/*/bin'")).toEqual({
      commands: [],
      directories: ["C:/outside/*/bin"],
    })
    expect(await requested("Set-Location -Path 'C:/outside/*/bin'")).toEqual({
      commands: [],
      directories: [],
      paths: [{ path: "C:/outside/*/bin", kind: "pattern" }],
    })
    expect(await native("cd /outside/*", "bash")).toEqual({ commands: [], directories: ["/outside/*"] })
    expect(await requested("cd /outside/*", "bash")).toEqual({
      commands: [],
      directories: [],
      paths: [{ path: "/outside/*", kind: "pattern" }],
    })
  })

  test("a literal bracket directory stays a native directory unless paths are requested", async () => {
    expect(await native("Set-Location -LiteralPath 'C:/outside/a[1]'")).toEqual({
      commands: [],
      directories: ["C:/outside/a[1]"],
    })
    expect(await requested("Set-Location -LiteralPath 'C:/outside/a[1]'")).toEqual({
      commands: [],
      directories: [],
      paths: [{ path: "C:/outside/a[1]", literal: true, kind: "directory" }],
    })
    // Upstream's POSIX case (shell-parse.test.ts) natively; ACF scanning keeps it as an unsavable named pattern.
    expect(await native("cd '.[.]'", "bash")).toEqual({ commands: [], directories: [".[.]"] })
    expect(await requested("cd '.[.]'", "bash")).toEqual({
      commands: [],
      directories: [],
      paths: [{ path: ".[.]", kind: "pattern", unsavable: true }],
    })
  })

  test("file operands and their cmd/chmod filters apply only when paths are requested", async () => {
    expect((await native("Remove-Item -LiteralPath 'C:/outside/f.txt'")).paths).toBeUndefined()
    expect((await requested("Remove-Item -LiteralPath 'C:/outside/f.txt'")).paths).toEqual([{ path: "C:/outside/f.txt" }])
    expect((await native("chmod +x /outside/file", "bash")).paths).toBeUndefined()
    // Ordinary directory changes are identical in both modes.
    for (const scan of [native, requested]) {
      expect(await scan("Set-Location -LiteralPath 'C:/outside'")).toEqual({ commands: [], directories: ["C:/outside"] })
      expect(await scan("cd /outside && git status", "bash")).toEqual({
        commands: [{ resource: "git status", save: "git status *" }],
        directories: ["/outside"],
      })
    }
  })

  test.skipIf(!windows)("cmd switch filters apply only when paths are requested", async () => {
    expect((await native("cd /d C:/outside", "cmd.exe")).directories).toEqual(["/d", "C:/outside"])
    expect((await requested("cd /d C:/outside", "cmd.exe")).directories).toEqual(["C:/outside"])
  })

  // cmd has no backslash escapes, so this applies to both callers: POSIX reading would make C:\outside cwd-relative.
  test.skipIf(!windows)("cmd backslash paths and case-insensitive heads apply in both modes", async () => {
    for (const scan of [native, requested])
      expect(await scan("CD C:\\outside", "cmd.exe")).toEqual({ commands: [], directories: ["C:\\outside"] })
  })
})

describe("CP062 filesystem operands", () => {
  const scan = (command: string, shell = "pwsh", env?: NodeJS.ProcessEnv) =>
    Effect.runPromise(ShellParse.scan(command, shell, "C:/workspace", { env, paths: true }))

  test("listing paths are reviewed without losing shell command permissions", async () => {
    for (const name of ["Get-ChildItem", "gEt-ChIlDiTeM", "gci", "ls", "dir"]) {
      const command = `${name} -LiteralPath 'C:/outside folder' -File | Sort-Object LastWriteTime`
      const result = await scan(command)
      expect(result.paths).toEqual([{ path: "C:/outside folder" }])
      expect(result.commands.map((item) => item.resource)).toEqual([
        `${name} -LiteralPath 'C:/outside folder' -File`,
        "Sort-Object LastWriteTime",
      ])
    }
    expect((await scan("Write-Output 'C:/outside folder'")).paths).toBeUndefined()
  })

  test("content, destructive and destination paths keep file boundaries", async () => {
    for (const name of ["Get-Content", "Set-Content", "Add-Content", "Remove-Item", "New-Item", "Rename-Item"]) {
      expect((await scan(`${name} -LiteralPath 'C:/outside/file.txt'`)).paths).toEqual([
        { path: "C:/outside/file.txt" },
      ])
    }
    expect((await scan("Copy-Item -LiteralPath:'C:/a.txt' -Destination:'C:/other folder/b.txt' -Force")).paths).toEqual(
      [{ path: "C:/a.txt" }, { path: "C:/other folder/b.txt" }],
    )
    expect((await scan("Get-Content FileSystem::C:/outside/a.txt")).paths).toEqual([{ path: "C:/outside/a.txt" }])
    expect((await scan("Get-Content Env:PATH")).paths).toBeUndefined()
    expect((await scan("Get-Content $dynamic")).paths).toBeUndefined()
  })

  test("named wildcard expressions stay complete and redirects remain under shell permission", async () => {
    expect((await scan("Get-ChildItem -Path 'C:/outside/*.txt'")).paths).toEqual([
      { path: "C:/outside/*.txt", kind: "pattern" },
    ])
    expect((await scan("cat C:/outside/*.txt > C:/redirect.txt", "bash")).paths).toEqual([
      { path: "C:/outside/*.txt", kind: "pattern" },
    ])
    expect((await scan("Write-Output hi > C:/redirect.txt")).paths).toBeUndefined()
  })

  test("literal and pattern metacharacters keep their provenance and spelling", async () => {
    expect((await scan("Get-ChildItem -LiteralPath 'C:/outside/Artifacts_*'")).paths).toEqual([
      { path: "C:/outside/Artifacts_*", literal: true },
    ])
    expect((await scan("Get-ChildItem -LP:'../outside/a[1]/b.txt'")).paths).toEqual([
      { path: "../outside/a[1]/b.txt", literal: true },
    ])
    for (const expression of [
      "C:/outside/Artifacts_*",
      "C:/outside/*/bin",
      "../outside/a?",
      "*/../../outside/a[12]",
    ]) {
      expect((await scan(`Get-ChildItem -Path '${expression}'`)).paths).toEqual([{ path: expression, kind: "pattern" }])
    }
    expect((await scan("Set-Location -LiteralPath 'C:/outside/a[1]'")).paths).toEqual([
      { path: "C:/outside/a[1]", literal: true, kind: "directory" },
    ])
    expect((await scan("Set-Location -Path 'C:/outside/*/bin'")).paths).toEqual([
      { path: "C:/outside/*/bin", kind: "pattern" },
    ])
    expect((await scan("cat '/outside/a*b/file'", "bash")).paths).toEqual([
      { path: "/outside/a*b/file", kind: "pattern", unsavable: true },
    ])
  })

  test.skipIf(!windows)("cmd switches do not become drive-root asks", async () => {
    expect((await scan("dir /s C:/outside", "cmd.exe")).paths).toEqual([{ path: "C:/outside" }])
    expect((await scan("cd /d C:/outside", "cmd.exe")).directories).toEqual(["C:/outside"])
  })

  test("chmod modes do not become path asks", async () => {
    expect((await scan("chmod +x /outside/file", "bash")).paths).toEqual([{ path: "/outside/file" }])
  })

  // POSIX unescaping would read C:\outside as the cwd-relative C:outside and skip the outside ask.
  test.skipIf(!windows)("cmd keeps backslash paths as typed and matches heads case-insensitively", async () => {
    expect((await scan("del C:\\outside\\file.txt", "cmd.exe")).paths).toEqual([{ path: "C:\\outside\\file.txt" }])
    expect((await scan('DIR "C:\\Program Files\\x"', "cmd.exe")).paths).toEqual([{ path: "C:\\Program Files\\x" }])
    expect(await scan("CD C:\\outside", "cmd.exe")).toEqual({ commands: [], directories: ["C:\\outside"] })
  })

  test("scanning uses the invocation environment, including the temp handoff", async () => {
    const env = { TEMP: "C:/scratch", KEEP: "C:/inherited", OPENCODE_SYSTEM_TMPDIR: "C:/system" }
    const result = await scan(
      'Set-Content -Path "$env:TEMP/file.txt"; Get-Content -Path "$env:KEEP/a.txt"; Set-Location "$env:OPENCODE_SYSTEM_TMPDIR"',
      "pwsh",
      env,
    )
    expect(result.paths).toEqual([{ path: "C:/scratch/file.txt" }, { path: "C:/inherited/a.txt" }])
    expect(result.directories).toEqual(["C:/system"])
  })
})
