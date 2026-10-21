// Declarative mutant manifest for script/mutation/run.ts (CP-ocp-056 TEST-01, B1 only).
//
// Each entry names one restore-safety guard, the exact edit that removes it, and the suite claimed to detect
// the removal. The harness applies the edit, runs that suite, and restores the source byte-exactly. File paths
// are relative to the repository root; test paths are relative to the suite's package.
//
// ADDING A MUTANT
//   1. Write `find` as the smallest snippet that occurs EXACTLY ONCE in the file. The harness refuses to run if
//      a `find` is missing or ambiguous. Anchors are written with LF; `adapt` re-expands a multi-line anchor to
//      the endings the checkout actually has.
//   2. Point `suite` at the package and test files that should go red; `pattern` narrows to named tests through
//      Bun's --test-name-pattern. A test path that does not exist aborts preflight, and a selection that runs no
//      passing test is an error, never a green baseline or a kill.
//   3. Set `expect`. "survived" is only for a mutant that is genuinely undetectable on this platform, and needs a
//      `note` saying why.
//
// Ported from v1 packages/opencode/script/mutation-manifest.ts (acf-main e4c62d309f): the anchor discipline and
// `adapt` are unchanged; the v1 closure manifest is not carried.

export type Edit = {
  readonly file: string
  readonly find: string
  readonly replace: string
}

export type Suite = {
  /** Package directory under packages/. Core runs through its isolated script/test.ts wrapper. */
  readonly package: "core" | "server" | "util"
  readonly files: readonly string[]
  readonly pattern?: string
}

export type Mutant = {
  readonly id: string
  readonly description: string
  readonly suite: Suite
  readonly expect: "killed" | "survived"
  readonly note?: string
  readonly edits: readonly Edit[]
}

const occurrences = (text: string, find: string) => {
  let total = 0
  let at = text.indexOf(find)
  while (at !== -1) {
    total++
    at = text.indexOf(find, at + 1)
  }
  return total
}

/**
 * Adapt one edit's line endings to the target text, so an anchor written once in LF matches from any checkout.
 * `core.autocrlf=true` leaves the working tree CRLF or LF depending on the last writer, so a multi-line anchor
 * cannot assume either. Byte-preserving: `replace` is expanded the same way as `find`. Single-line edits are
 * endings-agnostic and pass through.
 */
export const adapt = (text: string, edit: Edit) => {
  const lf = { find: edit.find.replaceAll("\r\n", "\n"), replace: edit.replace.replaceAll("\r\n", "\n") }
  if (!lf.find.includes("\n")) return lf
  if (occurrences(text, lf.find) === 1) return lf
  const crlf = { find: lf.find.replaceAll("\n", "\r\n"), replace: lf.replace.replaceAll("\n", "\r\n") }
  return occurrences(text, crlf.find) === 1 ? crlf : lf
}

const git = "packages/core/src/git.ts"
const snapshot = "packages/core/src/snapshot.ts"
const fsUtil = "packages/util/src/fs-util.ts"
const sessionError = "packages/server/src/handlers/session-error.ts"

const restoreTests = (pattern: string): Suite => ({ package: "core", files: ["test/git-restore.test.ts"], pattern })
const windows = process.platform === "win32"
// Case-insensitive identity only exists on Windows; elsewhere these guards are the identity function.
const windowsOnly = windows ? ("killed" as const) : ("survived" as const)
const windowsNote = windows
  ? undefined
  : "Path identity is exact on POSIX, so this guard has no observable effect off Windows."

function escapeEdit(): Edit {
  return {
    file: git,
    find: 'if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))',
    replace: "if (!relative)",
  }
}

export const manifest: readonly Mutant[] = [
  {
    id: "unlink-recursive",
    description: "Git.tree.restore removes an absent-in-tree path recursively instead of unlinking one entry",
    suite: restoreTests("after admission"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "fs.unlink(path.join(repository.worktree, file)).pipe(",
        replace: "fs.remove(path.join(repository.worktree, file), { recursive: true, force: true }).pipe(",
      },
    ],
  },
  {
    id: "fsutil-unlink-recursive",
    description: "FSUtil.unlink removes recursively, so it can empty a directory",
    suite: { package: "util", files: ["test/fs-util-unlink.test.ts"] },
    expect: "killed",
    edits: [
      {
        file: fsUtil,
        find: 'import { readdir, unlink } from "fs/promises"',
        replace: 'import { readdir, rm, unlink } from "fs/promises"',
      },
      {
        file: fsUtil,
        find: "unlink(target).catch((cause: unknown) => {",
        replace: "rm(target, { recursive: true, force: true }).catch((cause: unknown) => {",
      },
    ],
  },
  {
    id: "nested-boundary",
    description: "a directory holding a .git entry is walked through instead of refused",
    suite: restoreTests("nested repositor|embedded repository|submodule"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (children.some((entry) => restoreIdentity(entry.name) === ".git"))',
        replace: 'if (false && children.some((entry) => restoreIdentity(entry.name) === ".git"))',
      },
    ],
  },
  {
    id: "gitlink-pointer",
    description: "a gitlink in the source tree is checked out or unlinked instead of refused",
    suite: restoreTests("gitlink"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (found.mode === "160000") return yield* refused(',
        replace: "if (false) return yield* refused(",
      },
    ],
  },
  {
    id: "whole-plan-order",
    description: "the first planned path is restored before the current-path check refuses the request",
    suite: restoreTests("current path is"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: [
          "            yield* inspectWorktree(input.repository, targets)",
          "            const plan = yield* planTrees(input.repository, targets)",
        ].join("\n"),
        replace: [
          "            const plan = yield* planTrees(input.repository, targets)",
          "            yield* Effect.forEach(plan.slice(0, 1), (step) => restoreStep(input.repository, step), { discard: true })",
          "            yield* inspectWorktree(input.repository, targets)",
        ].join("\n"),
      },
    ],
  },
  {
    id: "directory-refusal-absent-only",
    description: "a directory target is refused only when the path is absent from its tree, not before a checkout",
    suite: restoreTests("current path is"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (last) return yield* refused(repository, "invalid_restore_target", target.file)',
        replace: 'if (false) return yield* refused(repository, "invalid_restore_target", target.file)',
      },
      {
        file: git,
        find: "        steps.push({ ...target, checkout: found?.path })",
        replace: [
          "        if (found === undefined && (yield* fs.isDir(path.join(repository.worktree, target.file))))",
          '          return yield* refused(repository, "invalid_restore_target", target.file)',
          "        steps.push({ ...target, checkout: found?.path })",
        ].join("\n"),
      },
    ],
  },
  {
    id: "actual-spelling",
    description: "a present target is checked out under the selected key instead of the tree's own spelling",
    suite: restoreTests("case-only rename"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: "steps.push({ ...target, checkout: found?.path })",
        replace: "steps.push({ ...target, checkout: found ? target.file : undefined })",
      },
    ],
  },
  {
    id: "identity-exact",
    description: "paths match case-sensitively on Windows, so a differently cased key reads as absent",
    suite: restoreTests("case-only rename"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: 'return process.platform === "win32" ? file.toLowerCase() : file',
        replace: "return file",
      },
    ],
  },
  {
    id: "ambiguous-tree-entry",
    description: "a key matching two tree entries takes the first instead of refusing",
    suite: restoreTests("two tree entries"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: [
          '          if (matches.length > 1) return yield* refused(repository, "invalid_restore_target", target.file)',
          "          found = matches[0]",
        ].join("\n"),
        replace: "          found = matches[0]",
      },
    ],
  },
  {
    id: "path-dotgit",
    description: "a .git component in a selected path is admitted",
    suite: restoreTests("unsafe selected paths"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (parts.some((part) => restoreIdentity(part) === ".git")) return undefined',
        replace: "if (false) return undefined",
      },
    ],
  },
  {
    id: "path-escape",
    description: "a selected path outside the worktree is admitted",
    suite: restoreTests("unsafe selected paths"),
    expect: windows ? "survived" : "killed",
    note: windows
      ? "On Windows every escaping key keeps a `..` component, which the trailing dot/space rule also rejects, and other drives or roots are refused earlier; path-escape-and-trailing-dot removes both."
      : undefined,
    edits: [escapeEdit()],
  },
  {
    id: "path-trailing-dot",
    description: "a Windows component ending in a dot or space is admitted, so `a.txt.` aliases `a.txt`",
    suite: restoreTests("unsafe selected paths"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: 'if (process.platform === "win32" && parts.some((part) => /[. ]$/.test(part))) return undefined',
        replace: "if (false) return undefined",
      },
    ],
  },
  {
    id: "path-escape-and-trailing-dot",
    description: "both the containment check and the Windows trailing dot/space rule are removed",
    suite: restoreTests("unsafe selected paths"),
    expect: "killed",
    edits: [
      escapeEdit(),
      {
        file: git,
        find: 'if (process.platform === "win32" && parts.some((part) => /[. ]$/.test(part))) return undefined',
        replace: "if (false) return undefined",
      },
    ],
  },
  {
    id: "path-control",
    description: "control and format characters in a selected path are admitted",
    suite: restoreTests("unsafe selected paths"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "if (!file || unsafeRestoreCharacter.test(file) || path.isAbsolute(file)) return undefined",
        replace: "if (!file || path.isAbsolute(file)) return undefined",
      },
    ],
  },
  {
    id: "link-refusal",
    description: "a linked directory in the current path is followed instead of refused",
    suite: restoreTests("linked directory"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (found.type === "symlink" || found.type === "other")',
        replace: 'if (found.type === "other")',
      },
    ],
  },
  {
    id: "tree-truncation",
    description: "a truncated or unterminated tree listing is parsed instead of refused",
    suite: restoreTests("truncated listing|final NUL"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (result.truncated || (result.text && !result.text.endsWith("\\0")))',
        replace: "if (false)",
      },
    ],
  },
  {
    id: "tree-malformed",
    description: "a malformed tree record is skipped instead of refused",
    suite: restoreTests("malformed record"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "if (!match || !treeEntryKinds.has(`${match[1]} ${match[2]}`))",
        replace: "if (!match) continue\n        if (!treeEntryKinds.has(`${match[1]} ${match[2]}`))",
      },
    ],
  },
  {
    id: "tree-lookup-failure",
    description: "a failed tree listing reads as an empty tree, so every target looks absent",
    suite: restoreTests("failed lookup|unreadable later tree"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: ']).pipe(Effect.mapError((cause) => refused(repository, "invalid_restore_target", file, cause)))',
        replace: ']).pipe(Effect.orElseSucceed(() => ({ text: "", stderr: "", truncated: false })))',
      },
    ],
  },
  {
    id: "file-over-path",
    description: "a file restored at one selected path is admitted with another selected path beneath it",
    suite: restoreTests("together with a selected path beneath it"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: 'if (outer) return yield* refused(repository, "invalid_restore_target", outer.file)',
        replace: 'if (false) return yield* refused(repository, "invalid_restore_target", outer.file)',
      },
    ],
  },
  {
    id: "any-overlap",
    description: "every selected path beneath another is refused, even when the outer path is absent and harmless",
    suite: restoreTests("outer path is absent"),
    expect: "killed",
    edits: [{ file: git, find: ".find((entry) => entry?.checkout !== undefined)", replace: ".find(Boolean)" }],
  },
  {
    id: "tree-twin",
    description: "an existing file the tree records under another spelling is removed instead of refused",
    suite: restoreTests("under another spelling"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "if (twin(target.tree, prefix) && !(yield* absent(path.join(repository.worktree, target.file))))",
        replace: "if (false)",
      },
    ],
  },
  {
    id: "fold-simple-case",
    description: "the wide fold stops at lower case, so capital and final sigma no longer count as one name",
    suite: restoreTests("under another spelling"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "    .toLowerCase()\n    .toUpperCase()\n",
        replace: "    .toLowerCase()\n",
      },
    ],
  },
  {
    id: "fold-ignorables",
    description: "the wide fold keeps zero-width and format characters, which HFS+ ignores when comparing names",
    suite: restoreTests("under another spelling"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: '.replace(/[\\p{Default_Ignorable_Code_Point}\\p{Cf}]/gu, "")',
        replace: '.replace(/(?!)/gu, "")',
      },
    ],
  },
  {
    id: "removal-first",
    description: "removals run after the checkouts, so a link a checkout leaves can redirect a removal",
    suite: restoreTests("runs every removal before any checkout"),
    expect: "killed",
    edits: [
      {
        file: git,
        find: "            const removals = yield* Effect.forEach(",
        replace: "            const removeAll = Effect.forEach(",
      },
      {
        file: git,
        find: "            const failed = removals.find(Exit.isFailure)",
        replace: [
          "            const removals = yield* removeAll",
          "            const failed = removals.find(Exit.isFailure)",
        ].join("\n"),
      },
    ],
  },
  {
    id: "physical-absence",
    description: "a name missing from the directory listing is taken as missing, though a short name reaches it",
    suite: restoreTests("short name"),
    expect: windowsOnly,
    note: windows
      ? "Needs 8.3 short names on the test volume; without them the named test is skipped and the run errors."
      : windowsNote,
    edits: [
      {
        file: git,
        find: "            if (yield* absent(path.join(directory, name))) break\n",
        replace: "            break\n",
      },
    ],
  },
  {
    id: "first-wins",
    description: "a later selection of the same Windows path replaces the first one and its tree",
    suite: restoreTests("first selection"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: "if (!targets.has(identity)) targets.set(identity, { file: RelativePath.make(key), tree })",
        replace: "targets.set(identity, { file: RelativePath.make(key), tree })",
      },
    ],
  },
  {
    id: "path-windows-namespace",
    description: "a Windows stream selector or device name in a selected path is admitted",
    suite: restoreTests("unsafe selected paths"),
    expect: windowsOnly,
    note: windowsNote,
    edits: [
      {
        file: git,
        find: 'if (process.platform === "win32" && parts.some((part) => part.includes(":") || windowsDeviceName.test(part)))',
        replace: "if (false)",
      },
    ],
  },
  {
    id: "snapshot-refusal-propagation",
    description: "Snapshot.Error drops the restore refusal Git reported",
    suite: { package: "core", files: ["test/snapshot.test.ts"], pattern: "refuses a path beneath a file" },
    expect: "killed",
    edits: [{ file: snapshot, find: "...(refusal ? { refusal } : {}),", replace: "...{}," }],
  },
  {
    id: "snapshot-empty-before-enabled",
    description: "an empty restore reaches the enabled check and repository discovery",
    suite: { package: "core", files: ["test/snapshot.test.ts"], pattern: "empty restore" },
    expect: "killed",
    edits: [
      {
        file: snapshot,
        find: "      if (!input.files.size) return\n",
        replace: "",
      },
    ],
  },
  {
    id: "server-refusal-transport",
    description: "a refused stage or clear falls back to the generic 500",
    suite: { package: "server", files: ["test/session-revert-refusal.test.ts"] },
    expect: "killed",
    edits: [
      { file: sessionError, find: "if (!refusal) return fallback(error)", replace: "if (true) return fallback(error)" },
    ],
  },
]
