export * as ShellParse from "./parse.js"

import { Effect, Result, Schema } from "effect"
import fs from "fs"
import os from "os"
import path from "path"
import { ShellScan } from "./scan.js"
import { ShellSelect } from "./select.js"
import { Wildcard } from "../util/wildcard.js"

type Part = { type: string; text: string; raw: string; unquotedTilde?: boolean }
type Argument = { text: string; literal: boolean; unsavable?: true }
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
// ACF: CP-ocp-062 reviews operands of declared filesystem commands, not only directory changes.
const FILES = new Set([
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const PS_LIST = new Set(["get-childitem", "gci", "ls", "dir"])
const POWERSHELL_PATH_FLAG_RE =
  /^-(?:p(?:ath|at|a)?|lp|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|psp(?:a(?:t(?:h)?)?)?):?$/i
const POWERSHELL_LITERAL_FLAG_RE =
  /^-(?:lp|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|psp(?:a(?:t(?:h)?)?)?):?$/i
const POWERSHELL_STACK_FLAG_RE = /^-(?:stack(?:name|nam|na|n)?|st):?$/i
// ACF CP-ocp-062: Copy-Item/Move-Item -Destination names a path, and PowerShell reads it literally.
const POWERSHELL_DESTINATION_FLAG_RE = /^-destination:?$/i

export type Result = {
  commands: Array<{ resource: string; save: string }>
  directories: string[]
  paths?: Array<{ path: string; kind?: "directory" | "pattern"; literal?: true; unsavable?: true }>
}

/**
 * `home: null` leaves machine-relative tilde expansion to that machine.
 * ACF CP-ocp-062 options for the permission scan:
 * - env: the invocation's post-hook environment, used for PowerShell `$env:` expansion.
 * - paths: report filesystem operands in `paths` (DD-1 exact named scopes and file-operand review). A caller that
 *   only reads `directories` leaves it off: every directory operand then stays in `directories`, as natively.
 */
type Options = { readonly home?: string | null; readonly env?: NodeJS.ProcessEnv; readonly paths?: boolean }

export class OpaqueError extends Schema.TaggedError<OpaqueError>()("ShellParse.OpaqueError", {
  reason: Schema.String,
}) {
  override get message() {
    return `Portable shell scanner cannot analyze command: ${this.reason}`
  }
}

const ARITY: Record<string, number> = {
  cat: 1,
  cd: 1,
  chmod: 1,
  chown: 1,
  cp: 1,
  echo: 1,
  env: 1,
  export: 1,
  grep: 1,
  kill: 1,
  killall: 1,
  ln: 1,
  ls: 1,
  mkdir: 1,
  mv: 1,
  ps: 1,
  pwd: 1,
  rm: 1,
  rmdir: 1,
  sleep: 1,
  source: 1,
  tail: 1,
  touch: 1,
  unset: 1,
  which: 1,
  aws: 3,
  az: 3,
  bazel: 2,
  brew: 2,
  bun: 2,
  "bun run": 3,
  "bun x": 3,
  cargo: 2,
  "cargo add": 3,
  "cargo run": 3,
  cdk: 2,
  cf: 2,
  cmake: 2,
  composer: 2,
  consul: 2,
  "consul kv": 3,
  crictl: 2,
  deno: 2,
  "deno task": 3,
  doctl: 3,
  docker: 2,
  "docker builder": 3,
  "docker compose": 3,
  "docker container": 3,
  "docker image": 3,
  "docker network": 3,
  "docker volume": 3,
  eksctl: 2,
  "eksctl create": 3,
  firebase: 2,
  flyctl: 2,
  gcloud: 3,
  gh: 3,
  git: 2,
  "git config": 3,
  "git remote": 3,
  "git stash": 3,
  go: 2,
  gradle: 2,
  helm: 2,
  heroku: 2,
  hugo: 2,
  ip: 2,
  "ip addr": 3,
  "ip link": 3,
  "ip netns": 3,
  "ip route": 3,
  kind: 2,
  "kind create": 3,
  kubectl: 2,
  "kubectl kustomize": 3,
  "kubectl rollout": 3,
  kustomize: 2,
  make: 2,
  mc: 2,
  "mc admin": 3,
  minikube: 2,
  mongosh: 2,
  mysql: 2,
  mvn: 2,
  ng: 2,
  npm: 2,
  "npm exec": 3,
  "npm init": 3,
  "npm run": 3,
  "npm view": 3,
  npx: 2,
  nvm: 2,
  nx: 2,
  openssl: 2,
  "openssl req": 3,
  "openssl x509": 3,
  pip: 2,
  pipenv: 2,
  pnpm: 2,
  "pnpm dlx": 3,
  "pnpm exec": 3,
  "pnpm run": 3,
  poetry: 2,
  podman: 2,
  "podman container": 3,
  "podman image": 3,
  psql: 2,
  pulumi: 2,
  "pulumi stack": 3,
  python: 2,
  pyenv: 2,
  rake: 2,
  rbenv: 2,
  "redis-cli": 2,
  rustup: 2,
  serverless: 2,
  sfdx: 3,
  skaffold: 2,
  sls: 2,
  sst: 2,
  swift: 2,
  systemctl: 2,
  terraform: 2,
  "terraform workspace": 3,
  tmux: 2,
  turbo: 2,
  ufw: 2,
  vault: 2,
  "vault auth": 3,
  "vault kv": 3,
  vercel: 2,
  volta: 2,
  wp: 2,
  yarn: 2,
  "yarn dlx": 3,
  "yarn run": 3,
}
const PREFIX_LENGTH = Math.max(...Object.values(ARITY))

export function scan(
  command: string,
  shell: string,
  cwd: string,
  options: Options = {},
): Effect.Effect<Result, OpaqueError> {
  // A machine's home is not this server's, so `~` there is left as written for locating to resolve on that machine.
  const home = options.home === null ? undefined : (options.home ?? os.homedir())
  return Effect.suspend(() => {
    const powershell = ShellSelect.ps(shell)
    const shellName = ShellSelect.name(shell)
    const cmd = shellName === "cmd"
    const scanned = powershell
      ? ShellScan.scanPowerShell(command)
      : ShellScan.scan(command, shellName === "bash" || shellName === "zsh" ? shellName : "posix")
    if (scanned.kind === "opaque") return Effect.fail(new OpaqueError({ reason: scanned.reason }))

    const output: Result = { commands: [], directories: [] }
    for (const item of scanned.commands) {
      // Declarations are skipped as standalone permission resources, while nested substitutions remain.
      if (item.declaration) continue
      if (item.redirectPrefixEnd !== undefined) {
        const head = item.resource.slice(0, item.redirectPrefixEnd)
        const next = item.resource[item.redirectPrefixEnd]
        const separator = next === "\t" || next === "\n" ? next : " "
        output.commands.push({ resource: item.resource, save: `${head}${separator}*` })
        continue
      }
      const words =
        item.redirectWordCount === undefined ? item.rawWords : item.rawWords.slice(0, item.redirectWordCount)
      // Bare statement-head foreach blocks act as PowerShell control flow rather than cmdlet invocations.
      if (
        powershell &&
        item.statementHead &&
        /^foreach(?:-|$)/i.test(words[0] ?? "") &&
        words.length > 1 &&
        words.slice(1).every((word) => word.startsWith("{"))
      )
        continue
      const parts = powershell
        ? words.flatMap((raw, index): Part[] => {
            const text =
              !raw.includes("`$") && /['"`]/.test(raw) ? (item.words[index] ?? raw) : raw.replaceAll("`$", "\0")
            if (!/^-[A-Za-z_?][\w?-]*(?::|$)/.test(raw)) return [{ type: "word", text, raw }]
            const colon = text.indexOf(":")
            if (colon >= 0) {
              const rawColon = raw.indexOf(":")
              return colon + 1 < text.length
                ? [
                    { type: "command_parameter", text: text.slice(0, colon), raw: raw.slice(0, rawColon) },
                    { type: "word", text: text.slice(colon + 1), raw: rawColon >= 0 ? raw.slice(rawColon + 1) : raw },
                  ]
                : [{ type: "command_parameter", text: text.slice(0, colon), raw }]
            }
            return [{ type: "command_parameter", text, raw }]
          })
        : item.rawWords.map((raw, index): Part => {
            const word = item.words[index] ?? raw
            // cmd has no backslash escapes: POSIX unescaping would turn C:\outside into the cwd-relative C:outside.
            // ACF CP-ocp-062 keeps cmd words as typed, as before the tree-sitter removal.
            if (cmd) return { type: "word", text: cmdWord(raw, word), raw }
            return {
              type: "word",
              text: isStaticBashWord(raw) ? word.replaceAll("$", "\0") : "$",
              raw,
              unquotedTilde: raw.startsWith("~"),
            }
          })
      // cmd, like PowerShell, has case-insensitive heads and no POSIX builtin/command wrappers.
      const directoryCommand = unwrapDirectoryCommand(powershell ? words : item.rawWords, parts, powershell || cmd)
      if (directoryCommand) {
        const resolved = directoryArgs(directoryCommand, powershell, cwd, shell, home, options)
        for (const arg of resolved.args) {
          const selected = options.paths ? operand(arg, cmd) : []
          // ACF CP-ocp-062 DD-1: a wildcard or a literal metacharacter keeps its complete named scope.
          if (selected.some((entry) => entry.kind === "pattern" || entry.literal)) {
            ;(output.paths ??= []).push(
              ...selected.map((entry) => (entry.kind === "pattern" ? entry : { ...entry, kind: "directory" as const })),
            )
            continue
          }
          output.directories.push(arg.text)
        }
        if (directoryCommand === parts && resolved.complete) continue
      }
      // ACF CP-ocp-062: static file operands get file-access review in addition to the shell permission.
      const head = powershell || cmd ? words[0]?.toLowerCase() : words[0]
      if (options.paths && (FILES.has(head) || (cmd && CMD_FILES.has(head)) || (powershell && PS_LIST.has(head)))) {
        const paths = directoryArgs(parts, powershell, cwd, shell, home, options).args.flatMap((arg) =>
          operand(arg, cmd),
        )
        if (paths.length) (output.paths ??= []).push(...paths)
      }
      const selected = prefix(words.slice(0, PREFIX_LENGTH))
      const conventional = `${selected.join(" ")} *`
      const end = item.wordEnds?.[selected.length - 1]
      // Keep existing grants stable unless normalized spacing loses the original source boundary.
      const save =
        !powershell || end === undefined || Wildcard.match(item.resource, conventional)
          ? conventional
          : item.resource[end] === "("
            ? `${item.resource.slice(0, end)}(*`
            : (() => {
                const boundary =
                  item.wordEnds?.find(
                    (value) => value >= end && (value >= item.resource.length || /\s/.test(item.resource[value])),
                  ) ?? end
                const separator = /^\s+(?:`(?:\r\n|\r|\n)\s*)?/.exec(item.resource.slice(boundary))?.[0]
                return `${item.resource.slice(0, boundary)}${separator ?? " "}*`
              })()
      output.commands.push({
        resource: item.resource,
        save,
      })
    }
    return Effect.succeed(output)
  })
}

/** cmd text as v2.1.4's scanners read it: as typed when it holds a backslash, otherwise with its quotes removed. */
function cmdWord(raw: string, word: string) {
  if (raw.startsWith("$'") || (!/[$`~\\]/.test(raw) && /['"]/.test(raw))) return word
  const quote = raw[0]
  return (quote === '"' || quote === "'") && raw.at(-1) === quote ? raw.slice(1, -1) : raw
}

function unwrapDirectoryCommand(rawWords: string[], parts: Part[], powershell: boolean) {
  const head = powershell ? rawWords[0]?.toLowerCase() : rawWords[0]
  if (CWD.has(head ?? "")) return parts
  if (powershell) return
  let index = 0
  while (rawWords[index] === "builtin" || rawWords[index] === "command") {
    const wrapper = rawWords[index]
    index++
    while (rawWords[index]?.startsWith("-")) {
      const flag = rawWords[index]
      index++
      if (flag === "--") break
      if (wrapper === "command" && /^-[p]*[vV]/.test(flag)) return
    }
  }
  return index > 0 && CWD.has(rawWords[index] ?? "") ? parts.slice(index) : undefined
}

function isStaticBashWord(raw: string) {
  let quote: "'" | '"' | "$'" | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasAnsiEscape = false
  let hasUnquotedGlob = false
  const braces: boolean[] = []
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasAnsiEscape && hasUnquotedGlob) return false
    if (char === "/") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return true
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return !(segmentLeadingDot && segmentGlob)
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === "$'") {
      if (char === "\\") {
        hasAnsiEscape = true
        if (hasUnquotedGlob) return false
        index++
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === '"') {
      if (char === "\\" && '$`"\\\n'.includes(next)) {
        index++
        if (next !== "\n" && !recordChar(next)) return false
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (char === "`" || (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1))))
        return false
      if (!recordChar(char)) return false
      continue
    }
    if (char === "\\") {
      index++
      if (next !== "\n" && !recordChar(next)) return false
      continue
    }
    if (char === "'") {
      quote = "'"
      continue
    }
    if (char === '"') {
      quote = '"'
      continue
    }
    if (char === "$" && next === "'") {
      quote = "$'"
      index++
      continue
    }
    if (char === "$" && next === '"') {
      quote = '"'
      index++
      continue
    }
    if (
      char === "`" ||
      ((char === "<" || char === ">" || char === "=") && next === "(") ||
      (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1)))
    )
      return false
    if (char === "{") {
      braces.push(false)
      if (!recordChar(char)) return false
      continue
    }
    if (braces.length > 0 && (char === "," || (char === "." && next === "."))) {
      braces[braces.length - 1] = true
    }
    if (char === "}" && braces.length > 0) {
      if (braces.pop()) return false
      if (!recordChar(char)) return false
      continue
    }
    if (!recordChar(char, char === "*" || char === "?" || char === "[")) return false
  }
  return quote === undefined
}

function hasPowerShellDotWildcard(raw: string) {
  let quote: "'" | '"' | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasQuoteEscape = false
  let hasUnquotedGlob = false
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasQuoteEscape && hasUnquotedGlob) return true
    if (char === "/" || char === "\\") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return false
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return segmentLeadingDot && segmentGlob
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'" && next === "'") {
        index++
        if (recordChar("'")) return true
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (quote === '"') {
      if (char === "`") {
        hasQuoteEscape = true
        if (hasUnquotedGlob) return true
        index++
        continue
      }
      if (char === '"' && next === '"') {
        index++
        if (recordChar('"')) return true
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (char === "`") {
      index++
      if (recordChar(next)) return true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (recordChar(char, char === "*" || char === "?" || char === "[")) return true
  }
  return false
}

function directoryArgs(
  command: Part[],
  powershell: boolean,
  cwd: string,
  shell: string,
  home: string | undefined,
  options: Options,
) {
  const head = command[0]?.text.toLowerCase() ?? ""
  if (head === "popd" || head === "pop-location") return { args: [], complete: false }

  if (!powershell) {
    const cmd = ShellSelect.name(shell) === "cmd"
    let endOfOptions = false
    const operands = command.slice(1).filter((part) => {
      // ACF CP-ocp-062: in its operand mode, cmd switches (`dir /s`, `cd /d`) and chmod's `+x` modes are not paths.
      if (
        options.paths &&
        ((cmd && part.text.startsWith("/")) || (command[0]?.text === "chmod" && part.text.startsWith("+")))
      )
        return false
      if (endOfOptions) return true
      if (part.text === "--") {
        endOfOptions = true
        return false
      }
      if (part.text === "-") return true
      return !part.text.startsWith("-")
    })
    if (operands.length === 0) return { args: [], complete: false }
    const args = operands.flatMap((part): Argument[] => {
      const text =
        part.text === "-"
          ? undefined
          : directoryArgument(part.text, false, cwd, shell, part.unquotedTilde ?? false, home)
      if (text === undefined) return []
      // Mixed quoting/escaping is not a static glob proof. Keep its name, but do not persist inferred breadth.
      const unsavable = !cmd && /['"\\]/.test(part.raw) && /[?*[]/.test(part.raw)
      return [{ text, literal: false, ...(unsavable ? { unsavable: true as const } : {}) }]
    })
    return { args, complete: args.length === operands.length }
  }

  const args: Argument[] = []
  let pathFlag = false
  let literalFlag = false
  let endOfParameters = false
  let sawOperand = false
  let complete = true
  for (const part of command.slice(1)) {
    if (!endOfParameters && part.text === "--") {
      endOfParameters = true
      continue
    }
    if (pathFlag) {
      sawOperand = true
      const value =
        !literalFlag && (hasPowerShellDotWildcard(part.raw) || part.text === "-" || part.text === "+")
          ? undefined
          : directoryArgument(part.text, true, cwd, shell, false, home, options.env)
      if (value) args.push({ text: value, literal: literalFlag })
      if (!value) complete = false
      pathFlag = false
      literalFlag = false
      continue
    }
    if (!endOfParameters && part.type === "command_parameter") {
      if (POWERSHELL_STACK_FLAG_RE.test(part.text)) {
        complete = false
        return { args, complete }
      }
      const destination = options.paths === true && POWERSHELL_DESTINATION_FLAG_RE.test(part.text)
      pathFlag = destination || POWERSHELL_PATH_FLAG_RE.test(part.text)
      literalFlag = destination || POWERSHELL_LITERAL_FLAG_RE.test(part.text)
      continue
    }
    sawOperand = true
    const value =
      hasPowerShellDotWildcard(part.raw) || (!endOfParameters && (part.raw === "-" || part.raw === "+"))
        ? undefined
        : directoryArgument(part.text, true, cwd, shell, false, home, options.env)
    if (value) args.push({ text: value, literal: false })
    if (!value) complete = false
  }
  return { args, complete: sawOperand && complete }
}

function directoryArgument(
  value: string,
  powershell: boolean,
  cwd: string,
  shell: string,
  unquotedTilde: boolean,
  home: string | undefined,
  env?: NodeJS.ProcessEnv,
) {
  if (!powershell) return expandKnownDirectory(value, false, cwd, unquotedTilde, home)
  const quote = value[0]
  const text = (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value

  // PowerShell exposes environment variables through $env:NAME and provides these
  // automatic directory variables. Expand only values we can determine without executing code: on a machine, whose
  // variables this server does not know, only $PWD. What is left unexpanded keeps its `$` and stays unresolved.
  if (home === undefined)
    return expandKnownDirectory(
      text.replace(/\$(?:\{PWD\}|PWD(?=$|[\\/]))/gi, () => cwd),
      true,
      cwd,
      false,
      home,
    )
  return expandKnownDirectory(
    text
      .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => environment(key, env) ?? "")
      .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => environment(key, env) ?? "")
      .replace(/\$(?:\{(HOME|PWD|PSHOME)\}|(HOME|PWD|PSHOME)(?=$|[\\/]))/gi, (_, braced?: string, bare?: string) => {
        const key = (braced ?? bare ?? "").toUpperCase()
        if (key === "HOME") return home
        if (key === "PWD") return cwd
        return path.dirname(shell)
      }),
    true,
    cwd,
    false,
    home,
  )
}

function expandKnownDirectory(
  value: string,
  powershell: boolean,
  cwd: string,
  unquotedTilde: boolean,
  home: string | undefined,
) {
  // Unknown shell expressions cannot be resolved safely during permission analysis.
  if (value.includes("$") || value.includes("`") || (powershell && value.startsWith("("))) return
  const resolved = value.replaceAll("\0", "$")
  if (resolved.startsWith("~")) {
    // A machine's home is not this server's: leave `~` as written so locating resolves it on that machine. A quoted
    // or escaped `~` is a directory of that name to `sh`, and `./` keeps locating from reading it as a home.
    // PowerShell words carry no such flag and stay as written.
    if (home === undefined) return unquotedTilde || powershell ? resolved : `./${resolved}`
    if (resolved === "~") return home
    if (resolved.startsWith("~/") || (process.platform === "win32" && resolved.startsWith("~\\")))
      return path.join(home, resolved.slice(2))
  }
  if (unquotedTilde && process.platform !== "win32") {
    if (resolved === "~+") return cwd
    if (resolved.startsWith("~+/")) return path.join(cwd, resolved.slice(3))
    if (/^~(?:[-+](?:\d+)?|\d+)(?=$|\/)/.test(resolved)) return
    const userMatch = /^~([A-Za-z_][A-Za-z0-9._-]*)(?=$|\/)/.exec(resolved)
    if (userMatch) {
      const user = userMatch[1]
      const home = resolveUserHome(user)
      if (!home) return
      return path.join(home, resolved.slice(user.length + 1))
    }
  }
  return resolved
}

let cachedPasswdHomes: ReadonlyMap<string, string> | undefined

function passwdHomes() {
  if (cachedPasswdHomes) return cachedPasswdHomes
  const content = Result.try(() => fs.readFileSync("/etc/passwd", "utf8"))
  const entries = Result.isSuccess(content)
    ? content.success.split("\n").flatMap((line): Array<[string, string]> => {
        if (!line || line.startsWith("#")) return []
        const fields = line.split(":")
        const name = fields[0]
        const home = fields[5]
        return name && home ? [[name, home]] : []
      })
    : []
  cachedPasswdHomes = new Map(entries)
  return cachedPasswdHomes
}

function resolveUserHome(user: string) {
  const current = Result.try(() => os.userInfo())
  if (Result.isSuccess(current) && current.success.username === user && current.success.homedir) {
    return current.success.homedir
  }
  const fromPasswd = passwdHomes().get(user)
  if (fromPasswd) return fromPasswd
  if (process.platform === "darwin") {
    const candidate = path.join("/Users", user)
    const exists = Result.try(() => fs.statSync(candidate).isDirectory())
    if (Result.isSuccess(exists) && exists.success) return candidate
  }
}

function environment(key: string, env = process.env) {
  if (process.platform !== "win32") return env[key]
  const name = Object.keys(env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? env[name] : undefined
}

/** Only static filesystem operands: this deliberately does not interpret arbitrary shell programs. */
function operand(value: Argument, cmd: boolean): NonNullable<Result["paths"]> {
  const provider = /^([A-Za-z]+)::(.*)$/.exec(value.text)
  const text = provider ? (provider[1].toLowerCase() === "filesystem" ? provider[2] : undefined) : value.text
  if (!text || /^[A-Za-z]{2,}:(?![\\/])/.test(text)) return []
  const wildcard = (cmd ? /[?*]/ : /[?*[]/).test(text)
  if (!wildcard) return [{ path: text }]
  return value.literal
    ? [{ path: text, literal: true }]
    : [{ path: text, kind: "pattern", ...(value.unsavable ? { unsavable: true } : {}) }]
}

function prefix(tokens: string[]) {
  for (let length = tokens.length; length > 0; length--) {
    const arity = ARITY[tokens.slice(0, length).join(" ")]
    if (arity !== undefined) return tokens.slice(0, arity)
  }
  return tokens.slice(0, 1)
}
