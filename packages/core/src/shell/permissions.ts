export * as ShellPermissions from "./permissions.js"

import { Effect, Result, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { EnvironmentPath } from "../environment/path.js"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { PermissionPolicy } from "../permission/policy.js"
import { ShellParse } from "./parse.js"
import { ShellSelect } from "./select.js"

export class UnverifiableError extends Schema.TaggedError<UnverifiableError>()("ShellPermissions.UnverifiableError", {
  reason: Schema.String,
}) {
  override get message() {
    // ACF: refused whatever the rules say (see authorize).
    return `Portable shell scanner cannot analyze command: ${this.reason}. Neither the shell rules nor the outside-folder rules can be checked against it, so it is refused; rewrite it without eval or other dynamic execution.`
  }
}

// ACF: both shell consumers use one preflight. FileAccess owns the outside-folder and OS-temp boundary;
// the shell's own permission (including the opaque scanner fallback) is additional to it.
export const authorize = Effect.fnUntraced(function* <E>(
  access: FileAccess.Interface,
  input: {
    readonly command: string
    readonly program: string
    readonly target: FileAccess.Target
    readonly context: FileAccess.Invocation
    readonly env?: NodeJS.ProcessEnv
    readonly metadata?: Permission.AssertInput["metadata"]
    readonly once?: boolean
    /**
     * The agent's and session's policy, which upstream reads for a command the scanner can't analyze. ACF refuses such a
     * command and reads none of it.
     */
    readonly policy: Effect.Effect<PermissionPolicy.Policy, E>
  },
) {
  const scanned = yield* Effect.result(
    ShellParse.scan(input.command, input.program, input.target.absolute, {
      home: input.target.environment.local ? undefined : null,
      env: input.env,
      paths: true,
    }),
  )
  const permission = yield* Permission.Service
  const invocation = Permission.invocation(input.context)
  // ACF: a command the scanner can't analyze is refused, as at B, whatever the rules say. v2.4.3 asks for it as a whole
  // (any folder, then the command), but the subcommands and folders it reaches are unknown, so no shell Deny and no
  // outside-folder Ask or Deny can be honored for them: neither the configured rules nor permission hooks (such as
  // managed policy, which matches each folder) can be checked against a folder nobody named. Upstream's `policy` input
  // is not read.
  if (Result.isFailure(scanned)) return yield* new UnverifiableError({ reason: scanned.failure.reason })
  const parsed = scanned.success
  // Directory arguments are relative to the command's working directory on the same machine.
  const directories = yield* Effect.forEach(parsed.directories, (directory) =>
    access.resolve({ path: directory, base: input.target, kind: "directory" }),
  )
  const cmd = ShellSelect.name(input.program) === "cmd"
  const paths = yield* Effect.forEach(parsed.paths ?? [], (entry) => operand(access, input.target, entry, cmd))
  const scopes = new Map<string, number>()
  for (const record of paths) {
    if (!record.pattern) continue
    scopes.set(record.pattern, Math.min(scopes.get(record.pattern) ?? record.prefix, record.prefix))
  }
  const targets = [input.target, ...directories, ...paths.map((item) => item.target)]
  const metadata = scopes.size
    ? {
        ...input.metadata,
        [Permission.PATTERNS]: [...scopes.keys()],
        [Permission.PREFIXES]: Object.fromEntries(scopes),
      }
    : input.metadata
  yield* access.authorizeExternal(
    input.once
      ? targets.map((target) =>
          target.externalDirectory
            ? { ...target, externalDirectory: { ...target.externalDirectory, save: undefined } }
            : target,
        )
      : targets,
    input.context,
    metadata,
    { intent: "shell" },
  )
  if (parsed.commands.length || input.once)
    yield* permission.assert({
      action: "shell",
      resources: parsed.commands.length ? parsed.commands.map((command) => command.resource) : [input.command],
      save: input.once ? undefined : parsed.commands.map((command) => command.save),
      ...invocation,
      metadata: input.metadata,
    })
})

type Operand = NonNullable<ShellParse.Result["paths"]>[number]

// ACF: preserve the full name of a glob in the review, including its already-literal inherited directory prefix.
const operand = Effect.fnUntraced(function* (
  access: FileAccess.Interface,
  base: FileAccess.Target,
  entry: Operand,
  cmd: boolean,
) {
  const rules = base.environment.path
  const windows = rules.sep === "\\"
  const typed = base.environment.local ? FSUtil.windowsPath(entry.path) : entry.path
  const absolute = (yield* access.locate(typed, base)).absolute
  const sameRoot = rules.parse(absolute).root.toLowerCase() === rules.parse(base.absolute).root.toLowerCase()
  const relative = !rules.isAbsolute(typed) && !/^~(?:$|[\\/])/.test(typed)
  let shared = 0
  if (entry.kind === "pattern" && relative && sameRoot) {
    // Walk the written components: `../same[1]` reintroduces a wildcard, rather than inheriting literal brackets.
    const parts = windows ? typed.replace(/^[A-Za-z]:/, "").split(/[\\/]/) : typed.split("/")
    const levels = parts.reduce(
      (state, part) => {
        const depth = state.depth + (part === ".." ? -1 : part === "" || part === "." ? 0 : 1)
        return { depth, min: Math.min(state.min, depth) }
      },
      { depth: 0, min: 0 },
    )
    const parent = rules.resolve(base.absolute, Array(-levels.min).fill("..").join(rules.sep))
    shared = Math.min(absolute.length, parent.length + (parent.endsWith(rules.sep) ? 0 : 1))
  }
  const found = entry.kind === "pattern" ? (cmd ? /[?*]/ : /[?*[]/).exec(absolute.slice(shared)) : undefined
  if (found) {
    // Resolve the whole expression first: its `..` may leave the written static directory.
    const prefix = absolute.slice(0, shared + found.index)
    const split = windows ? Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\")) : prefix.lastIndexOf("/")
    const target = yield* access.resolve({ path: prefix.slice(0, split + 1), base, kind: "directory" })
    const absolutePattern = windows ? absolute.replaceAll("\\", "/") : absolute
    const pattern = base.machine ? EnvironmentPath.format(base.machine, absolutePattern) : absolutePattern
    return target.externalDirectory
      ? {
          target: {
            ...target,
            externalDirectory: {
              ...target.externalDirectory,
              resource: pattern,
              save:
                target.externalDirectory.save === undefined ||
                entry.unsavable ||
                (!cmd && absolutePattern.slice(shared).includes("[")) ||
                pattern.endsWith(" *") ||
                /^\/\/[?.]\//.test(absolutePattern)
                  ? undefined
                  : pattern,
            },
          },
          pattern,
          // The machine name, when present, is also literal.
          prefix: cmd ? pattern.length : pattern.length - absolutePattern.length + shared,
        }
      : { target }
  }
  const target = yield* access.resolve({
    path: absolute,
    base,
    ...(entry.kind === "directory" ? { kind: "directory" } : {}),
  })
  return {
    target:
      target.externalDirectory && (entry.literal || entry.kind === "pattern")
        ? {
            ...target,
            externalDirectory: {
              ...target.externalDirectory,
              save: target.externalDirectory.save === undefined ? undefined : target.externalDirectory.resource,
            },
          }
        : target,
  }
})
