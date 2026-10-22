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

    test(`${portable}: wildcard prefixes select directories and redirects remain under shell permission`, async () => {
      expect((await scan("Get-ChildItem -Path 'C:/outside/*.txt'")).paths).toEqual([
        { path: "C:/outside/", kind: "directory" },
      ])
      expect((await scan("cat C:/outside/*.txt > C:/redirect.txt", "bash")).paths).toEqual([
        { path: "C:/outside/", kind: "directory" },
      ])
      expect((await scan("Write-Output hi > C:/redirect.txt")).paths).toBeUndefined()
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
