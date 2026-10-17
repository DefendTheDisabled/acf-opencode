import fs from "fs/promises"
import path from "path"
import { GitEnvironment } from "@opencode/core/git-environment"

export const redirects = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const

export async function runProbe(
  input: Readonly<Record<string, string>> & { readonly output: string },
  environment: Readonly<Record<string, string>>,
) {
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", path.join(import.meta.dir, "git-environment-probe.ts"), JSON.stringify(input)],
    cwd: path.join(import.meta.dir, "..", ".."),
    env: { ...GitEnvironment.gitEnvironment(process.env), ...environment },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (exit !== 0) throw new Error(`Git environment probe failed (${exit})\n${stdout}\n${stderr}`)
  return (await Bun.file(input.output).json()) as unknown
}

export async function directoryState(root: string) {
  const walk = async (directory: string): Promise<Array<[string, string]>> =>
    (
      await Promise.all(
        (await fs.readdir(directory, { withFileTypes: true })).map(async (entry): Promise<Array<[string, string]>> => {
          const absolute = path.join(directory, entry.name)
          if (entry.isDirectory()) return walk(absolute)
          const relative = path.relative(root, absolute).replaceAll("\\", "/")
          if (entry.isFile()) return [[relative, (await fs.readFile(absolute)).toString("base64")]]
          return [[relative, "non-file"]]
        }),
      )
    ).flat()
  return (await walk(root)).toSorted((a, b) => a[0].localeCompare(b[0]))
}
