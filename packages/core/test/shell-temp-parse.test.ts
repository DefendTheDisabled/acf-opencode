import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ShellParse } from "@opencode/core/shell/parse"

describe("CP062 filesystem operands", () => {
  for (const portable of [false, true]) {
    const scan = (command: string, shell = "pwsh", env?: NodeJS.ProcessEnv) =>
      Effect.runPromise(ShellParse.scan(command, shell, "C:/workspace", { portable, env }))

    test(`${portable}: listing paths are reviewed without losing shell command permissions`, async () => {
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

    test(`${portable}: content, destructive and destination paths keep file boundaries`, async () => {
      for (const name of ["Get-Content", "Set-Content", "Add-Content", "Remove-Item", "New-Item", "Rename-Item"]) {
        expect((await scan(`${name} -LiteralPath 'C:/outside/file.txt'`)).paths).toEqual([
          { path: "C:/outside/file.txt" },
        ])
      }
      expect(
        (await scan("Copy-Item -LiteralPath:'C:/a.txt' -Destination:'C:/other folder/b.txt' -Force")).paths,
      ).toEqual([{ path: "C:/a.txt" }, { path: "C:/other folder/b.txt" }])
      expect((await scan("Get-Content FileSystem::C:/outside/a.txt")).paths).toEqual([{ path: "C:/outside/a.txt" }])
      expect((await scan("Get-Content Env:PATH")).paths).toBeUndefined()
      expect((await scan("Get-Content $dynamic")).paths).toBeUndefined()
    })

    test(`${portable}: named wildcard expressions stay complete and redirects remain under shell permission`, async () => {
      expect((await scan("Get-ChildItem -Path 'C:/outside/*.txt'")).paths).toEqual([
        { path: "C:/outside/*.txt", kind: "pattern" },
      ])
      expect((await scan("cat C:/outside/*.txt > C:/redirect.txt", "bash")).paths).toEqual([
        { path: "C:/outside/*.txt", kind: "pattern" },
      ])
      expect((await scan("Write-Output hi > C:/redirect.txt")).paths).toBeUndefined()
    })

    test(`${portable}: literal and pattern metacharacters keep their provenance and spelling`, async () => {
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
        expect((await scan(`Get-ChildItem -Path '${expression}'`)).paths).toEqual([
          { path: expression, kind: "pattern" },
        ])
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

    test(`${portable}: cmd switches and chmod modes do not become drive-root asks`, async () => {
      expect((await scan("dir /s C:/outside", "cmd.exe")).paths).toEqual([{ path: "C:/outside" }])
      expect((await scan("cd /d C:/outside", "cmd.exe")).directories).toEqual(["C:/outside"])
      expect((await scan("chmod +x /outside/file", "bash")).paths).toEqual([{ path: "/outside/file" }])
    })

    test(`${portable}: scanning uses the invocation environment, including the temp handoff`, async () => {
      const env = { TEMP: "C:/scratch", KEEP: "C:/inherited", OPENCODE_SYSTEM_TMPDIR: "C:/system" }
      const result = await scan(
        'Set-Content -Path "$env:TEMP/file.txt"; Get-Content -Path "$env:KEEP/a.txt"; Set-Location "$env:OPENCODE_SYSTEM_TMPDIR"',
        "pwsh",
        env,
      )
      expect(result.paths).toEqual([{ path: "C:/scratch/file.txt" }, { path: "C:/inherited/a.txt" }])
      expect(result.directories).toEqual(["C:/system"])
    })
  }
})
