import { $, type ShellExpression } from "bun"

const redirects = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
])

export function gitEnvironment(input: Readonly<Record<string, string | undefined>>) {
  return Object.fromEntries(
    Object.entries(input).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !redirects.has(process.platform === "win32" ? entry[0].toUpperCase() : entry[0]),
    ),
  )
}

export function git(strings: TemplateStringsArray, ...expressions: ShellExpression[]) {
  return $(strings, ...expressions).env(gitEnvironment(process.env))
}
