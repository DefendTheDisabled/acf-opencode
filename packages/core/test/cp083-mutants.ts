// Explicitly invoked test instrument, never a normal bun:test input. Each source buffer is restored byte-for-byte.
import path from "path"
import fs from "node:fs/promises"

if (process.env.CP083_MUTATE !== "1") throw new Error("Invoke through the isolated CP-ocp-083 Invoke-Check.ps1 wrapper")
const core = path.resolve(import.meta.dir, "..")
const out = process.env.CP083_EVIDENCE!
const job = "src/session/subagent-job.ts"
const shell = "src/tool/plugin/shell.ts"
const patches = [
  {
    id: "owner",
    test: "T-4 attached command returns.*async=false",
    edits: [
      [
        "src/session/attached-return.ts",
        ": record.recovery.attach === true\n      ? record.recovery.sessionID\n      : undefined",
        ": undefined",
      ],
    ],
  },
  {
    id: "command-of",
    test: "T-5 exact command identity",
    edits: [
      [
        "src/session/subagent-completion.ts",
        'if (metadata?.status !== "running" || metadata.attach !== true || typeof metadata.notificationID !== "string") return',
        "if (true) return",
      ],
    ],
  },
  {
    id: "census",
    test: "T-7 Stop root",
    edits: [
      [job, "if (job.recovery.attach !== true || job.notificationID === undefined) continue", "if (true) continue"],
    ],
  },
  {
    id: "upstream-delivery",
    test: "T-7 Stop root",
    edits: [
      [
        shell,
        "attached &&\n                  Option.isSome(subagents)",
        "false &&\n                  Option.isSome(subagents)",
      ],
      [
        shell,
        "if (!attached) yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)",
        "yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)",
      ],
    ],
  },
  {
    id: "steered",
    test: "T-7 TUI resume:true distinguishes attached",
    edits: [[job, "record(item.payload.metadata)?.attach === true", "false"]],
  },
  {
    id: "fence",
    test: "T-7b old descendants",
    edits: [
      [
        job,
        "if ((yield* execution.isStopping(input.recovery.sessionID)) || (yield* fenced(input.recovery.sessionID))) return false",
        "if (false) return false",
      ],
    ],
  },
  {
    id: "own-closure",
    test: "T-7c.*own closure",
    edits: [
      [job, "if (fresh.length === 0 && round > 0) return", "if (fresh.length === 0) return"],
      [job, "const closing: Fiber.Fiber<void>[] = round === 0 ? [own] : []", "const closing: Fiber.Fiber<void>[] = []"],
    ],
  },
  {
    id: "handoff",
    test: "T-8b a job settled",
    edits: [[job, "const inline = yield* Deferred.await(input.handoff)", "const inline = false"]],
  },
  {
    id: "inline-ack",
    test: "T-8c Ctrl",
    edits: [[job, "if (inline) return yield* ack(current.notificationID)", "if (inline) {}"]],
  },
  {
    id: "recovery-admitted",
    test: "T-10 restart preserves first admission \\(ordinary\\)",
    edits: [
      [
        job,
        "if (yield* AttachedReturn.admitted(db, owner, id)) return yield* ack(id)",
        "// mutation: ignore first admission",
      ],
    ],
  },
  {
    id: "undelivered",
    test: "T-11 admission exhaustion",
    edits: [
      [
        job,
        'record.recovery.kind === "subagent" || record.recovery.attach === true ? [record.recovery] : []',
        'record.recovery.kind === "subagent" ? [record.recovery] : []',
      ],
    ],
  },
  {
    id: "schema",
    test: "T-1 registered hooks",
    edits: [[shell, "delete properties.attach", "// mutation: keep attach visible"]],
  },
  {
    id: "registration-cancel",
    test: "T-8d interruption",
    edits: [
      [
        shell,
        "Effect.onError(() => jobs.cancel(job.id, { generation: job.generation }).pipe(Effect.ignore)),",
        "Effect.tap(() => Effect.void),",
      ],
    ],
  },
  {
    id: "ctrlb-receipt",
    test: "T-8 Ctrl\\+B keeps.*attach=true",
    edits: [[shell, "attached ? result.info.notificationID : undefined", "undefined"]],
  },
] as const

const result: Array<{ id: string; code: number; red: boolean; restored: boolean }> = []
for (const patch of patches.filter((patch) => process.argv.length <= 2 || process.argv.slice(2).includes(patch.id))) {
  const files = new Map<string, Buffer>()
  for (const [relative] of patch.edits) {
    const file = path.join(core, relative)
    if (!files.has(file)) files.set(file, await fs.readFile(file))
  }
  await (async () => {
    for (const [relative, before, after] of patch.edits) {
      const file = path.join(core, relative)
      const source = (await fs.readFile(file, "utf8")).replaceAll("\r\n", "\n")
      if (!source.includes(before)) throw new Error(`Mutation anchor absent: ${patch.id}`)
      await fs.writeFile(file, source.replaceAll(before, after))
    }
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "--timeout=10000",
        "test/cp083-attached-command.test.ts",
        "--test-name-pattern",
        patch.test,
      ],
      {
        cwd: core,
        env: { ...process.env },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    await fs.writeFile(path.join(out, `${patch.id}.txt`), stdout + stderr)
    const red = code !== 0 && stderr.includes("(fail)") && !stderr.includes("0 pass\n 0 fail")
    result.push({ id: patch.id, code, red, restored: false })
  })().finally(async () => {
    for (const [file, bytes] of files) await fs.writeFile(file, bytes)
    for (const [file, bytes] of files)
      if (!(await fs.readFile(file)).equals(bytes)) throw new Error(`Source buffer not restored: ${file}`)
    if (result.at(-1)?.id === patch.id) result.at(-1)!.restored = true
  })
  console.log(JSON.stringify(result.at(-1)))
}
await fs.writeFile(path.join(out, "mutations.json"), JSON.stringify(result, null, 2))
if (result.some((row) => !row.red || !row.restored)) process.exitCode = 1
