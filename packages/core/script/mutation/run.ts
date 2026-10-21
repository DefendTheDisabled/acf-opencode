// Mutation-testing harness (CP-ocp-056 TEST-01). Applies each mutant in script/mutation/manifest.ts, runs the
// suite claimed to detect it, and restores the source byte-exactly before moving on.
//
//   bun run script/mutation/run.ts                                  # whole manifest
//   MUTATION_FILTER=tree bun run script/mutation/run.ts             # ids containing "tree"
//   MUTATION_LIST=1 bun run script/mutation/run.ts                  # print the manifest, run nothing
//   MUTATION_CAPTURE_DIRTY=1 bun run script/mutation/run.ts         # durable dirty-target escape
//   MUTATION_TEST_ABORT_AFTER_APPLY=<id> ...                        # verification-only abrupt exit
//
// Exits 0 only when every mutant's observed outcome matches its recorded `expect`.
//
// Ported from v1 packages/opencode/script/run-mutations.ts (acf-main e4c62d309f): baseline-first, single-anchor
// edits, byte-exact restoration that refuses to overwrite a concurrent edit, and durable dirty-target capture are
// unchanged. Adapted for v2:
//   - Core suites run through packages/core/script/test.ts, the native isolated dispatcher (private HOME/XDG/
//     TEMP, credential stripping, sanitized Git, exact-executable inner test process), never raw `bun test`.
//     Server and util suites use their packages' own `bun test`. Recording is forced off.
//   - classify() requires executed passing tests for a green baseline or a survivor, and treats Bun's "N error"
//     line as a load/syntax failure. Bun 1.4.2 counts an import or syntax failure as both "1 fail" and "1 error",
//     so v1's "fail > 0 and exit != 0 is a kill" rule would have certified a broken mutant as detected.
//   - Git children get GitEnvironment's sanitized environment (SAFE-02), not v1's metadata helper.
//
// Sources are mutated through node:fs sync writes on purpose: restore is the safety property this harness lives or
// dies by, and a pending async write can be lost on abnormal exit.

import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { GitEnvironment } from "../../src/git-environment"
import { MutationCapture } from "./capture"
import { adapt, manifest, type Mutant, type Suite } from "./manifest"

export type Outcome = "killed" | "survived" | "errored"

export interface Classified {
  readonly outcome: Outcome
  readonly why: string
  readonly ran: number
  readonly pass: number
  readonly fail: number
  readonly skip: number
  readonly errors: number
  readonly code: number
  readonly output: string
}

const count = (output: string, pattern: RegExp) => {
  const match = output.match(pattern)
  return match ? Number(match[1]) : 0
}

/**
 * One suite run's outcome. A kill is a reported assertion failure with no load error; a survivor or green
 * baseline needs at least one executed passing test, no failure and exit zero. Everything else is errored:
 * a load or syntax error, an unmatched path, a skip-only selection, or counts that disagree with the exit code.
 */
export function classify(output: string, code: number): Classified {
  const counts = {
    ran: count(output, /Ran (\d+) tests? across/),
    pass: count(output, /^\s*(\d+) pass\b/m),
    fail: count(output, /^\s*(\d+) fail\b/m),
    skip: count(output, /^\s*(\d+) skip\b/m),
    errors: count(output, /^\s*(\d+) errors?\b/m),
    code,
    output,
  }
  const result = (outcome: Outcome, why = "") => ({ ...counts, outcome, why })
  if (counts.ran === 0) return result("errored", "no tests ran - a non-zero exit here is not a kill")
  if (counts.errors > 0)
    return result("errored", `${counts.errors} load or unhandled error(s) - a broken file is not detection`)
  if (code === 0 && counts.fail === 0 && counts.pass > 0) return result("survived")
  if (code === 0 && counts.fail === 0) return result("errored", "no test passed - a skip-only selection proves nothing")
  if (code !== 0 && counts.fail > 0) return result("killed")
  return result("errored", `exit ${code} with ${counts.fail} reported failures - not a clean detection`)
}

export interface Dispatch {
  readonly repository: string
  readonly runner: string
  readonly suite: Suite
  readonly timeout?: string
}

/**
 * The argument vector and directory for one suite run. Test files are passed as paths (`./` or absolute), never
 * as Bun's substring filters, so `git.test.ts` cannot also select `vcs-git.test.ts`.
 */
export function command(input: Dispatch) {
  const files = input.suite.files.map((file) => (path.isAbsolute(file) ? file : `./${file}`))
  const pattern = input.suite.pattern ? ["--test-name-pattern", input.suite.pattern] : []
  const cwd = path.join(input.repository, "packages", input.suite.package)
  // The test process gets its own --no-env-file/--no-install: script/test.ts starts a fresh executable, which does
  // not inherit the wrapper's options. Its --timeout comes after the wrapper's default, so it wins.
  const restricted = ["--no-env-file", "--no-install", "--timeout", input.timeout ?? "30000", ...files, ...pattern]
  if (input.suite.package === "core")
    return { cwd, cmd: [input.runner, "--no-env-file", "--no-install", "run", "script/test.ts", ...restricted] }
  return { cwd, cmd: [input.runner, "test", ...restricted] }
}

export async function run(input: Dispatch) {
  const invocation = command(input)
  const proc = Bun.spawn(invocation.cmd, {
    cwd: invocation.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, RECORD: "false" },
  })
  const [output, error, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return classify(output + error, code)
}

if (import.meta.main) await main()

async function main() {
  const repository = path.resolve(import.meta.dir, "../../../..")
  const runner = Bun.env.MUTATION_BUN ?? process.execPath
  const timeout = Bun.env.MUTATION_TIMEOUT ?? "30000"
  const filter = Bun.env.MUTATION_FILTER ?? ""
  const captureDirty = Bun.env.MUTATION_CAPTURE_DIRTY === "1"
  const abortAfterApply = Bun.env.MUTATION_TEST_ABORT_AFTER_APPLY ?? ""
  const own = ["script/mutation/run.ts", "script/mutation/manifest.ts", "script/mutation/capture.ts"]

  const absolute = (file: string) => path.join(repository, file)
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1
  const unique = <T>(values: readonly T[]) => [...new Set(values)]
  const label = (suite: Suite) =>
    `${suite.package}: ${suite.files.join(" ")}${suite.pattern ? ` -t ${JSON.stringify(suite.pattern)}` : ""}`

  const selected = manifest.filter((mutant) => filter === "" || mutant.id.includes(filter))
  const targets = unique(selected.flatMap((mutant) => mutant.edits.map((edit) => edit.file)))

  // Files currently holding mutated content, mapped to their pristine bytes, and the exact bytes this harness
  // wrote, so restore can tell "still as I left it" from "somebody else edited this file underneath me".
  const pending = new Map<string, Buffer>()
  const written = new Map<string, Buffer>()
  const durable = { active: undefined as MutationCapture.Active | undefined }

  const rollback = () => {
    const active = durable.active
    if (active) {
      const files = MutationCapture.recoverCurrent(active)
      MutationCapture.close(active)
      durable.active = undefined
      for (const file of files) console.error(`   restored ${file.file} sha256=${file.sha256}`)
      pending.clear()
      written.clear()
      return
    }
    const unsafe = [...pending].filter((entry) => {
      const current = readFileSync(absolute(entry[0]))
      const mutation = written.get(entry[0])
      return !current.equals(entry[1]) && !mutation?.equals(current)
    })
    if (unsafe.length > 0) {
      for (const entry of unsafe) console.error(`   NOT restoring concurrent edit in ${entry[0]}`)
      return
    }
    for (const entry of pending) {
      writeFileSync(absolute(entry[0]), entry[1])
      if (!readFileSync(absolute(entry[0])).equals(entry[1]))
        throw new Error(`rollback verification failed: ${entry[0]}`)
      console.error(`   restored ${entry[0]}`)
    }
    pending.clear()
    written.clear()
  }

  process.on("SIGINT", () => {
    console.error("\n!! interrupted - restoring mutated sources")
    rollback()
    process.exit(130)
  })
  process.on("uncaughtException", (error) => {
    console.error("\n!! uncaught failure - restoring mutated sources")
    console.error(error)
    rollback()
    process.exit(2)
  })

  // stdout and stderr stay separate: Git's autocrlf advisories on stderr would make an empty diff look dirty.
  const git = async (args: readonly string[]) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: repository,
      stdout: "pipe",
      stderr: "pipe",
      env: GitEnvironment.gitEnvironment(process.env),
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { stdout, stderr, code }
  }

  const gitdirResult = await git(["rev-parse", "--path-format=absolute", "--git-dir"])
  if (gitdirResult.code !== 0) throw new Error(`cannot resolve git directory: ${gitdirResult.stderr.trim()}`)
  const gitdir = gitdirResult.stdout.trim()
  await MutationCapture.recover({ root: repository, gitdir })

  // Untracked harness files are exempt; any other dirt counts, because mutating over uncommitted work risks it.
  const dirt = async () =>
    (await git(["status", "--porcelain"])).stdout
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .filter((line) => !own.some((file) => line.trimEnd().endsWith(file)))

  if (Bun.env.MUTATION_LIST) {
    for (const mutant of manifest) {
      console.log(`${mutant.expect.padEnd(8)} ${mutant.id}`)
      console.log(`         ${mutant.description}`)
      console.log(`         suite: ${label(mutant.suite)}`)
    }
    process.exit(0)
  }

  // ---- preflight ----------------------------------------------------------------------------------------------

  const problems: string[] = []
  if (selected.length === 0) problems.push(`filter selected no mutants: ${JSON.stringify(filter)}`)
  if (abortAfterApply && !captureDirty)
    problems.push("MUTATION_TEST_ABORT_AFTER_APPLY requires MUTATION_CAPTURE_DIRTY=1")
  if (abortAfterApply && !selected.some((mutant) => mutant.id === abortAfterApply))
    problems.push(`MUTATION_TEST_ABORT_AFTER_APPLY does not name a selected mutant: ${abortAfterApply}`)
  for (const file of targets)
    if (!(await Bun.file(absolute(file)).exists())) problems.push(`missing source file: ${file}`)
  for (const suite of unique(selected.map((mutant) => mutant.suite)))
    for (const file of suite.files)
      if (!(await Bun.file(path.join(repository, "packages", suite.package, file)).exists()))
        problems.push(`missing test file: ${suite.package}/${file}`)

  const pristine = new Map(
    targets
      .filter((file) => problems.every((problem) => !problem.includes(file)))
      .map((file) => [file, readFileSync(absolute(file))]),
  )
  const ids = selected.map((mutant) => mutant.id)
  for (const id of unique(ids))
    if (ids.filter((value) => value === id).length > 1) problems.push(`duplicate mutant id: ${id}`)
  for (const mutant of selected) {
    if (mutant.expect === "survived" && !mutant.note)
      problems.push(`${mutant.id}: expect "survived" requires a note explaining why it is undetectable`)
    if (mutant.edits.length === 0) problems.push(`${mutant.id}: no edits`)
    for (const edit of mutant.edits) {
      if (edit.find === edit.replace) problems.push(`${mutant.id}: find and replace are identical`)
      const data = pristine.get(edit.file)
      if (!data) continue
      const text = data.toString("utf8")
      const hits = occurrences(text, adapt(text, edit).find)
      if (hits !== 1)
        problems.push(
          `${mutant.id}: find matched ${hits} times in ${edit.file} (need exactly 1): ${edit.find.split("\n")[0]}`,
        )
    }
  }

  const startDirt = await dirt()
  if (startDirt.length > 0 && !Bun.env.MUTATION_ALLOW_DIRTY && !captureDirty)
    problems.push(
      `working tree is dirty (${startDirt.length} entries); commit first, set MUTATION_ALLOW_DIRTY=1 for unrelated dirt, or MUTATION_CAPTURE_DIRTY=1 for a durably captured target`,
    )
  // MUTATION_ALLOW_DIRTY never admits a dirty target; only durable capture does, after publishing its bytes.
  for (const line of startDirt)
    for (const file of targets)
      if (line.trimEnd().endsWith(file) && !captureDirty)
        problems.push(`mutation target has uncommitted changes and would be lost: ${file}`)

  if (problems.length > 0) {
    console.error("preflight failed:")
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(2)
  }

  if (captureDirty) durable.active = MutationCapture.create({ root: repository, gitdir, files: pristine })

  const head = await git(["rev-parse", "--short", "HEAD"])
  console.log("== mutation run ==")
  console.log(`HEAD      ${head.stdout.trim()}`)
  console.log(`runner    ${runner}`)
  console.log(`platform  ${process.platform}`)
  console.log(`mutants   ${selected.length} of ${manifest.length}${filter ? ` (filter "${filter}")` : ""}`)
  console.log(`sources   ${targets.join(", ")}`)
  console.log(
    `tree      ${startDirt.length === 0 ? "clean" : captureDirty ? "dirty (durably captured)" : "dirty (allowed)"}`,
  )
  if (durable.active) console.log(`capture   ${durable.active.directory}`)
  console.log("")

  // ---- baseline -----------------------------------------------------------------------------------------------

  // Every suite runs unmutated first; a kill against a red baseline proves nothing. Retrying an unmutated run
  // does not weaken the guard (proceeding still requires green), and an unstable baseline is reported. Mutant
  // runs are never retried: a flake there reads as a false kill either way.
  const attempts = 3
  const suites = unique(selected.map((mutant) => JSON.stringify(mutant.suite)))
  for (const key of suites) {
    const suite = JSON.parse(key) as Suite
    const go = () => run({ repository, runner, suite, timeout })
    let result = await go()
    let attempt = 1
    while (result.outcome !== "survived" && attempt < attempts) {
      console.log(
        `baseline  RED  ${result.pass} pass / ${result.fail} fail  ${label(suite)} - retrying (${attempt + 1} of ${attempts})`,
      )
      result = await go()
      attempt++
    }
    const unstable = result.outcome === "survived" && attempt > 1 ? `  (green on attempt ${attempt} - UNSTABLE)` : ""
    console.log(
      `baseline  ${result.outcome === "survived" ? "green" : "RED"}  ${result.pass} pass / ${result.fail} fail / ${result.skip} skip  ${label(suite)}${unstable}`,
    )
    if (result.outcome !== "survived") {
      console.error(
        `\n!! baseline is not green (${result.why || result.outcome}) - a kill measured against it proves nothing.`,
      )
      console.error(result.output.trim().split("\n").slice(-25).join("\n"))
      if (durable.active) {
        MutationCapture.close(durable.active)
        durable.active = undefined
      }
      process.exit(2)
    }
  }
  console.log("")

  // ---- run ----------------------------------------------------------------------------------------------------

  const restore = (mutant: Mutant) => {
    for (const entry of pending) {
      const mutated = written.get(entry[0])
      const current = readFileSync(absolute(entry[0]))
      // Somebody else wrote this file during the mutant: stop rather than overwrite their work.
      if (mutated ? !current.equals(mutated) : !current.equals(entry[1])) {
        console.error(`\n!! CONCURRENT EDIT detected in ${entry[0]} during mutant ${mutant.id}`)
        console.error("   NOT restoring, to avoid destroying that change; the run is incomplete.")
        console.error(`   Inspect with: git diff -- ${entry[0]}`)
        process.exit(2)
      }
      writeFileSync(absolute(entry[0]), entry[1])
      if (readFileSync(absolute(entry[0])).equals(entry[1])) continue
      console.error(`\n!! RESTORE FAILED for ${entry[0]} after mutant ${mutant.id}`)
      if (durable.active) console.error(`   durable capture retained at ${durable.active.directory}; rerun to recover`)
      if (!durable.active) console.error(`   recover with: git checkout -- ${entry[0]}`)
      process.exit(2)
    }
    if (durable.active) {
      MutationCapture.verify(durable.active)
      MutationCapture.disarm(durable.active)
    }
    pending.clear()
    written.clear()
  }

  const applyAndRun = async (drafts: Map<string, string>, mutant: Mutant) => {
    const data = new Map([...drafts].map((draft) => [draft[0], Buffer.from(draft[1], "utf8")]))
    if (durable.active) MutationCapture.arm(durable.active, mutant.id, data)
    for (const draft of data) {
      writeFileSync(absolute(draft[0]), draft[1])
      written.set(draft[0], draft[1])
    }
    if (abortAfterApply === mutant.id) {
      console.error(`\n!! deliberate verification abort after applying ${mutant.id}; durable capture left armed`)
      process.exit(86)
    }
    return await run({ repository, runner, suite: mutant.suite, timeout })
  }

  const results = []
  for (const mutant of selected) {
    const files = unique(mutant.edits.map((edit) => edit.file))
    for (const file of files)
      pending.set(file, durable.active ? MutationCapture.original(durable.active, file) : readFileSync(absolute(file)))
    const drafts = new Map(files.map((file) => [file, pending.get(file)!.toString("utf8")]))
    const misses: string[] = []
    for (const edit of mutant.edits) {
      const text = drafts.get(edit.file)!
      const anchored = adapt(text, edit)
      const hits = occurrences(text, anchored.find)
      if (hits !== 1) {
        misses.push(`${edit.file}: matched ${hits} times (need exactly 1)`)
        continue
      }
      // A function replacement, so `$&` and friends in a replacement are never interpreted.
      drafts.set(
        edit.file,
        text.replace(anchored.find, () => anchored.replace),
      )
    }
    const result =
      misses.length > 0
        ? { ...classify("", -1), outcome: "errored" as const, why: misses.join("; ") }
        : await applyAndRun(drafts, mutant)
    restore(mutant)
    results.push({
      id: mutant.id,
      expect: mutant.expect,
      outcome: result.outcome,
      why: result.why,
      pass: result.pass,
      fail: result.fail,
    })
    const mark = result.outcome === mutant.expect ? " " : "!"
    console.log(
      `${mark} ${result.outcome.toUpperCase().padEnd(8)} expect=${mutant.expect.padEnd(8)} ${mutant.id.padEnd(32)} ${result.pass} pass / ${result.fail} fail${result.why ? `  <- ${result.why}` : ""}`,
    )
  }

  // ---- verify and report --------------------------------------------------------------------------------------

  // Hard requirement: every mutated file is byte-identical to its authority again.
  const captureVerification = durable.active ? MutationCapture.verify(durable.active) : []
  const endDiff = durable.active ? undefined : await git(["diff", "--quiet", "--", ...targets])
  const restored = durable.active ? true : endDiff!.code === 0
  console.log("")
  console.log(
    `sources restored: ${restored ? (durable.active ? "yes (sha256 and bytes match the durable capture)" : "yes (git diff --quiet clean across every mutated file)") : "NO"}`,
  )
  if (!restored) {
    console.error((await git(["diff", "--stat", "--", ...targets])).stdout)
    process.exit(2)
  }
  if (durable.active) {
    for (const file of captureVerification) console.log(`capture   restored ${file.file} sha256=${file.sha256}`)
    MutationCapture.close(durable.active)
    durable.active = undefined
  }

  const drifted = (await dirt()).filter((line) => !startDirt.includes(line))
  if (drifted.length > 0) {
    console.log(`note: ${drifted.length} unrelated tree change(s) appeared during this run:`)
    for (const line of drifted) console.log(`  ${line}`)
  }

  const killed = results.filter((result) => result.outcome === "killed")
  const survived = results.filter((result) => result.outcome === "survived")
  const errored = results.filter((result) => result.outcome === "errored")
  const unexpected = results.filter((result) => result.outcome !== result.expect)
  console.log(`killed ${killed.length}  survived ${survived.length}  errored ${errored.length}  of ${results.length}`)
  for (const result of survived) {
    const mutant = manifest.find((item) => item.id === result.id)!
    console.log(`\nSURVIVOR ${result.id}${result.expect === "survived" ? " (expected)" : " (UNEXPECTED)"}`)
    console.log(`  ${mutant.description}`)
    if (mutant.note) console.log(`  note: ${mutant.note}`)
  }
  for (const result of errored) console.log(`\nERRORED  ${result.id}\n  ${result.why}`)
  if (unexpected.length > 0) {
    console.log(`\n${unexpected.length} outcome(s) disagree with the manifest:`)
    for (const result of unexpected)
      console.log(`  ${result.id}: expected ${result.expect}, observed ${result.outcome}`)
    process.exit(1)
  }
  console.log("\nall outcomes match the manifest")
}
