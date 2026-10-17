import { $, type ShellExpression } from "bun"
import { gitEnvironment } from "./git-environment.js"

export function git(strings: TemplateStringsArray, ...expressions: ShellExpression[]) {
  return $(strings, ...expressions).env(gitEnvironment(process.env))
}
