// Mutation check for the launcher's safety rules (CP-ocp-118 §9.2): each mutant breaks one rule in a copy of
// launcher.ts, and the named test must then fail. Run from acf/launcher: bun test/mutants.ts [mutant id prefix]
// Writes the copies under ACF_LAUNCHER_TEST_ROOT (or the system temporary folder) and removes them afterwards.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"

type Mutant = { id: string; test: string; find: string; replace: string }

const mutants: Mutant[] = [
  { id: "M01 fallback start without the plan", test: "T-MIG-2", find: "const blocked = bootable(L, state, pending.from)", replace: "const blocked = undefined as string | undefined" },
  { id: "M02 clear pending on a matching ledger without the binding checks", test: "T-ENV-2/3", find: "const blocked = bootable(L, state, state.current)", replace: "const blocked = plan(L, state, slotMigrations(L, state.current!.slot)).kind === \"boot\" ? undefined : \"x\"" },
  { id: "M03 clear pending before the fallback is ready", test: "T-START-3", find: "  const back = await startService(L, cfg, pending.from.slot)", replace: "  delete state.pending\n  saveState(L, state)\n  const back = await startService(L, cfg, pending.from.slot)" },
  { id: "M04 read the selection before the admission lock", test: "T-ADMIT-1", find: '  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")\n  await hook("run-admitted")\n  const state = loadState(L)', replace: '  const state = loadState(L)\n  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")\n  await hook("run-admitted")' },
  { id: "M05 spawn after releasing the admission lock", test: "T-ADMIT-1", find: '  await hook("run-spawning")', replace: '  unlock(admission)\n  await hook("run-spawning")' },
  { id: "M06 stop without identifying again after the wait", test: "T-ID-1", find: "  const now = await identify(L)\n  if (now.kind === \"held\") abandon", replace: "  const now = first\n  if (now.kind === \"held\") abandon" },
  { id: "M07 start without checking for a new registration", test: "T-ID-2", find: "  const before = await identify(L)\n  if (before.kind === \"stale\") await removeStale(L, before)\n  else if (before.kind !== \"none\")\n    return { ok: false, held: true, reason: before.kind === \"held\" ? before.reason : `a service is already registered (process ${before.reg.pid}); nothing was started` }\n  if (fs.existsSync(L.registration)) return { ok: false, held: true, reason: \"a registration appeared before start; nothing was started\" }\n", replace: "" },
  { id: "M08 acf service stop without identification", test: "T-STOP-5", find: "    if (found.kind === \"held\") refuse(`not stopped: ${found.reason}`)", replace: "    if (found.kind === \"held\") return (await command(opencode(L, cfg.bun, state.current!.slot, [\"service\", \"stop\"]), layoutEnv(L), timing.stop)).code" },
  { id: "M09 plan a boot from the recorded list instead of the slot", test: "T-SLOT-1", find: "  return slotMigrations(L, build.slot)\n}", replace: "  return build.migrations\n}" },
  { id: "M10 write current before readiness", test: "T-START-3", find: "  pending.phase = \"starting\"\n  saveState(L, state)\n  await hook(\"switch-starting\")", replace: "  pending.phase = \"starting\"\n  state.current = target\n  saveState(L, state)\n  await hook(\"switch-starting\")" },
  { id: "M11 ready on any 200", test: "T-READY-2", find: "      if (Date.now() - quietSince >= timing.quiet) return { ok: true, slow }", replace: "      return { ok: true, slow }" },
  { id: "M12 commit at the limit without a fresh answer", test: "T-READY-3", find: "      if (last?.status === 200 && last.pid === found.reg.pid) return { ok: true, slow: true }", replace: "      return { ok: true, slow: true }" },
  { id: "M13 skip the saved-settings recheck before start", test: "T-ENV-2/3", find: "      bindingCheck(L, { dbMayBeAbsent: state.fresh_db })\n      const recheck", replace: "      const recheck" },
  { id: "M14 drop previous before the dirty-slot check", test: "T-GIT-2", find: "  const resolved = resolveRef(cfg.clone, ref)\n  const dir = slotDir(L, slot)", replace: "  if (state.previous?.slot === slot) {\n    delete state.previous\n    saveState(L, state)\n  }\n  const resolved = resolveRef(cfg.clone, ref)\n  const dir = slotDir(L, slot)" },
  { id: "M15 allow a migrating boot without --migrate", test: "T-MIG-1", find: "    if (verb !== \"apply\" || !options.migrate)", replace: "    if (verb !== \"apply\")" },
  { id: "M16 a generic rollback refusal", test: "T-MIG-1", find: "  if (!record) return undefined", replace: "  return undefined" },
  { id: "M17 the private start inherits the environment", test: "T-ENV-1", find: "  const env: Record<string, string> = {}\n  for (const name of keep)", replace: "  const env: Record<string, string> = { ...baseEnv }\n  for (const name of keep)" },
  { id: "M18 the private start reads project config", test: "T-ENV-1", find: "    OPENCODE_DISABLE_PROJECT_CONFIG: \"1\",\n", replace: "" },
]

const source = path.resolve(import.meta.dir, "..", "launcher.ts")
const text = fs.readFileSync(source, "utf8")
const root = fs.mkdtempSync(path.join(process.env.ACF_LAUNCHER_TEST_ROOT ?? os.tmpdir(), "acf-launcher-mutants-"))
const only = process.argv[2]
const results: string[] = []
let survived = 0
for (const mutant of mutants.filter((item) => !only || item.id.startsWith(only))) {
  const count = text.split(mutant.find).length - 1
  if (count !== 1) {
    results.push(`${mutant.id}: NOT APPLIED (found ${count} times)`)
    survived++
    continue
  }
  const file = path.join(root, `${mutant.id.slice(0, 3)}.ts`)
  fs.writeFileSync(file, text.replace(mutant.find, mutant.replace))
  const child = Bun.spawnSync({
    cmd: [process.execPath, "test", "test/launcher.test.ts", "-t", mutant.test],
    cwd: path.resolve(import.meta.dir, ".."),
    env: { ...process.env, ACF_LAUNCHER_SOURCE: file },
    stdout: "pipe",
    stderr: "pipe",
  })
  const output = child.stdout.toString() + child.stderr.toString()
  const ran = /(\d+) pass/.exec(output)?.[1] ?? "0"
  const failed = /(\d+) fail/.exec(output)?.[1] ?? "0"
  const killed = child.exitCode !== 0 && Number(failed) > 0
  if (!killed) survived++
  results.push(`${mutant.id}: ${killed ? "killed" : "SURVIVED"} by ${mutant.test} (${failed} fail, ${ran} pass)`)
  console.log(results.at(-1))
}
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${results.length - survived} of ${results.length} mutants killed`)
process.exit(survived ? 1 : 0)
