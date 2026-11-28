// Mutation check for the launcher's safety rules (CP-ocp-118 §9.2): each mutant breaks one rule in a copy of
// launcher.ts, and the named test must then fail. Each named test first runs on the unchanged launcher and must pass,
// so a test that matches nothing or fails anyway cannot count as a kill.
// Run from acf/launcher: bun test/mutants.ts [mutant id prefix]
// Writes the copies under ACF_LAUNCHER_TEST_ROOT (or the system temporary folder) and removes them afterwards.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"

type Mutant = { id: string; test: string; find: string; replace: string; posix?: boolean; windows?: boolean }

const mutants: Mutant[] = [
  { id: "M01 fallback start without the boot guard", test: "T-MIG-2", find: "  const guard = bootGuard(L, state, pending.from)\n", replace: "  const guard = () => slotMigrations(L, pending.from!.slot) as MigrationSet | string\n" },
  { id: "M02 clear pending on a matching ledger without the binding checks", test: "T-ENV-2/3", find: "  const blocked = bootable(L, state, state.current)\n  if (blocked === undefined) {", replace: "  const blocked = plan(L, state, slotMigrations(L, state.current!.slot)).kind === \"boot\" ? undefined : \"x\"\n  if (blocked === undefined) {" },
  { id: "M03 clear pending before the fallback is ready", test: "T-START-3", find: "  pending.fallback = true\n  pending.phase = \"starting\"\n  saveState(L, state)\n", replace: "  delete state.pending\n  saveState(L, state)\n" },
  { id: "M04 read the selection before the admission lock", test: "T-ADMIT-1", find: '  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")\n  await hook("run-admitted")\n  const cfg = loadConfig(L)\n  const state = loadState(L)', replace: '  const cfg = loadConfig(L)\n  const state = loadState(L)\n  const admission = await lock(L, "admission", "ACF is switching builds; this window opens when it is done (Ctrl+C to leave).")\n  await hook("run-admitted")' },
  { id: "M05 spawn after releasing the admission lock", test: "T-ADMIT-1", find: '  await hook("run-spawning")', replace: '  unlock(admission)\n  await hook("run-spawning")' },
  { id: "M06 stop without identifying again after the wait", test: "T-ID-1", find: "    const now = await identifyClean(L)\n    if (now.kind === \"held\") abandon", replace: "    const now = first\n    if (now.kind === \"held\") abandon" },
  {
    id: "M07 start without checking for a registration or a running service",
    test: "T-ID-2",
    find: "  const before = await identifyClean(L)\n  if (before.kind !== \"none\")\n    return {\n      ok: false,\n      held: true,\n      spawned: false,\n      reason: before.kind === \"held\" ? before.reason : `a service is already registered (process ${before.reg.pid}); nothing was started`,\n    }\n  // The last checks, immediately before the spawn.\n  const expect = guard()\n  if (typeof expect === \"string\") return { ok: false, spawned: false, reason: expect }\n  if (fs.existsSync(L.registration)) return { ok: false, held: true, spawned: false, reason: \"a registration appeared before start; nothing was started\" }\n",
    replace: "  const expect = guard()\n  if (typeof expect === \"string\") return { ok: false, spawned: false, reason: expect }\n",
  },
  { id: "M08 acf service stop without identification", test: "T-STOP-5", find: "    if (found.kind === \"held\") refuse(`not stopped: ${found.reason}`)", replace: "    if (found.kind === \"held\") return (await command(opencode(L, cfg.bun, state.current!.slot, [\"service\", \"stop\"]), layoutEnv(L), timing.stop)).code" },
  { id: "M09 plan a boot from the recorded list instead of the slot", test: "T-SLOT-1", find: "  return slotMigrations(L, build.slot)\n}", replace: "  return build.migrations\n}" },
  { id: "M10 write current before readiness", test: "T-START-3", find: "    pending.phase = \"starting\"\n    saveState(L, state)\n    await hook(\"switch-starting\")", replace: "    pending.phase = \"starting\"\n    state.current = target\n    saveState(L, state)\n    await hook(\"switch-starting\")" },
  { id: "M11 ready on the first good answer", test: "T-READY-2", find: "      quietSince ??= Date.now()\n      if (Date.now() - quietSince >= timing.quiet) {", replace: "      quietSince ??= Date.now()\n      if (true) {" },
  { id: "M12 commit at the limit without a fresh answer", test: "T-READY-3", find: "      if (last?.status === 200 && last.pid === found.reg.pid) {", replace: "      if (true) {" },
  { id: "M13 no boot guard immediately before the start", test: "T-ENV-2/3", find: "  const expect = guard()\n", replace: "  const expect = slotMigrations(L, slot) as MigrationSet | string\n" },
  { id: "M14 drop previous before the dirty-slot check", test: "T-GIT-2", find: "  const resolved = resolveRef(cfg.clone, ref)\n  const dir = slotDir(L, slot)", replace: "  if (state.previous?.slot === slot) {\n    delete state.previous\n    saveState(L, state)\n  }\n  const resolved = resolveRef(cfg.clone, ref)\n  const dir = slotDir(L, slot)" },
  { id: "M15 allow a migrating boot without --migrate", test: "T-MIG-1", find: "    if (verb !== \"apply\" || !options.migrate)", replace: "    if (verb !== \"apply\")" },
  { id: "M16 a generic rollback refusal", test: "T-MIG-1", find: "  if (!record) return undefined", replace: "  return undefined" },
  { id: "M17 the private start inherits the environment", test: "T-ENV-1", find: "  const env: Record<string, string> = {}\n  for (const name of keep)", replace: "  const env: Record<string, string> = { ...baseEnv }\n  for (const name of keep)" },
  { id: "M18 the private start reads project config", test: "T-ENV-1", find: "    OPENCODE_DISABLE_PROJECT_CONFIG: \"1\",\n", replace: "" },
  { id: "M19 remove a stale registration without reading it again", test: "T-STALE-1", find: "  await hook(\"stale-remove\")\n  if (readRegistration(L) !== found.text || alive(found.reg.pid)) return false\n", replace: "  await hook(\"stale-remove\")\n" },
  { id: "M20 resume an interrupted install without the boot checks", test: "T-INSTALL-6", find: "(await settle(L, found)).ok && readyCheck(L, state, to, found) === undefined) {", replace: "(await settle(L, found)).ok) {" },
  { id: "M21 recover while a stop or start command may still run", test: "T-HELPER-1", find: "  if (helpers.length)\n    return leave(", replace: "  if (false)\n    return leave(" },
  { id: "M22 retry the recorded build, not one prepared since", test: "T-FIX-1", find: "  const target = state.next && state.next.slot === pending.to.slot && state.slots[state.next.slot] === \"ready\" ? state.next : pending.to\n", replace: "  const target = pending.to\n" },
  { id: "M23 no check of the test database's migrations", test: "T-SMOKE-2", find: "      else if (!sameIds(ledger.ids, migrations))", replace: "      else if (false)" },
  { id: "M25 no check of the database after the start", test: "T-START-4", find: "const sameIds = (ids: string[], set: MigrationSet) => ", replace: "const sameIds = (ids: string[], set: MigrationSet) => true || " },
  { id: "M26 identify a 200 that names no process", test: "T-READY-4", find: "    if (answer?.status === 200 && answer.pid === found.reg.pid) {", replace: "    if (answer?.status === 200) {" },
  { id: "M27 clear a fallback record without the boot checks", test: "T-FALLBACK-1", find: "        const problem = readyCheck(L, state, pending.from!, found)\n", replace: "        const problem = undefined as string | undefined\n" },
  { id: "M30 a held rollback gets a replacement build", test: "T-HELD-2", find: "    if (held.verb !== \"apply\") refuse(", replace: "    if (false) refuse(" },
  { id: "M31 acf service stop during a switch ignores a running start command", test: "T-HELPER-1", find: "      if (helpers.length || listing.unknown.length)\n        refuse(`not stopped:", replace: "      if (false)\n        refuse(`not stopped:" },
  { id: "M35 the ordinary fallback clears without the last check", test: "T-FALLBACK-2", find: "  const problem = readyCheck(L, state, pending.from, back.found)\n", replace: "  const problem = undefined as string | undefined\n" },
  { id: "M36 cleanup stops whatever service of the slot is registered", test: "T-READY-5", find: "    if (!sameService(now.reg, owner.reg))\n", replace: "    if (false)\n" },
  { id: "M37 a first start's database is recorded only at commit", test: "T-INSTALL-7", find: "    noteDb(L, state)\n    await hook(\"switch-ready\")", replace: "    await hook(\"switch-ready\")" },
  { id: "M38 an unreadable process does not hold a switch", test: "T-UNKNOWN-1", find: "      if (listing.unknown.length) abandon(", replace: "      if (false) abandon(" },
  { id: "M39 the switch checks the launcher's own Bun, not the configured one", test: "T-BUN-1", posix: true, find: "  const runs = bunVersion(cfg.bun)\n  if (target.bun && !bunFits(target.bun, runs))", replace: "  const runs = Bun.version\n  if (target.bun && !bunFits(target.bun, runs))" },
  { id: "M40 the test start owns a service that does not name its process", test: "T-SMOKE-3", find: "    owned = answer !== undefined && answer.pid === reg.pid && [200, 500, 503].includes(answer.status)", replace: "    owned = answer !== undefined && [200, 500, 503].includes(answer.status)" },
  { id: "M41 fallback recovery adopts a service other than the one it started", test: "T-FALLBACK-3", find: "(!pending.owner || sameService(found.reg, pending.owner))", replace: "true" },
  { id: "M42 a dispatched first install creates its database again without --fresh", test: "T-INSTALL-8", find: "      if (dispatched && !fresh)\n", replace: "      if (false)\n" },
  { id: "M43 --fresh refuses the interrupted install's own database", test: "T-INSTALL-9", find: "state?.fresh_db !== true && !resuming)", replace: "state?.fresh_db !== true)" },
  { id: "M44 a resumed install drops its record before its checks", test: "T-INSTALL-10", find: "    // The record stays until this attempt's own switch replaces it or commits, so a refusal below leaves the same\n", replace: "    delete state.pending\n    saveState(L, state)\n" },
  { id: "M45 acf-update stop reports not running while a command of the home runs", test: "T-STOP-6", find: "      if (open.length)\n        refuse(`not confirmed:", replace: "      if (false)\n        refuse(`not confirmed:" },
  { id: "M46 acf-update stop reports not running without checking for a service again", test: "T-STOP-7", find: "      if (again.kind !== \"none\")", replace: "      if (false)" },
  { id: "M47 every process gets slot a's skills, whatever build it runs", test: "T-REG-1", find: "  const dir = slotSkills(L, slot)\n", replace: "  const dir = slotSkills(L, \"a\")\n" },
  { id: "M48 acf runs the build without its skills", test: "T-REG-1", find: "    env: layoutEnv(L, current.slot),", replace: "    env: layoutEnv(L)," },
  { id: "M49 the skills entry is written into the user's config file", test: "T-REG-2", find: "  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base?.doc, skills }) }", replace: "  fs.mkdirSync(L.config, { recursive: true })\n  fs.writeFileSync(path.join(L.config, \"opencode.jsonc\"), JSON.stringify({ ...base?.doc, skills }))\n  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base?.doc, skills }) }" },
  { id: "M50 the user's own inline document is dropped", test: "T-REG-5", find: "  const base = user ? userContent() : undefined", replace: "  const base = undefined as { doc: Record<string, unknown>; text: string } | undefined" },
  { id: "M51 a document with references is accepted", test: "T-REG-10", find: "  if (opener.test(text) || opener.test(JSON.stringify(doc)))", replace: "  if (false)" },
  { id: "M55 a reference in the text as written is not checked", test: "T-REG-10", find: "  if (opener.test(text) || opener.test(JSON.stringify(doc)))", replace: "  if (opener.test(JSON.stringify(doc)))" },
  { id: "M52 the test start's stop gets the skills document", test: "T-REG-7", find: "  const start = await command(startCommand, { ...env, ...skillsEnv(L, slot, false) }, timing.smoke, project)\n", replace: "  Object.assign(env, skillsEnv(L, slot, false))\n  const start = await command(startCommand, env, timing.smoke, project)\n" },
  { id: "M53 with nothing to add, the user's document is rewritten", test: "T-REG-10", find: "  if (!bundled) return base ? { OPENCODE_CONFIG_CONTENT: base.text } : {}", replace: "  if (!bundled) return base ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(base.doc) } : {}" },
  { id: "M54 a home path OpenCode would read as a reference is accepted", test: "T-REG-11", posix: true, find: "  if (opener.test(home))", replace: "  if (false)" },
  { id: "M61 status gives the old resume hint for an interrupted install", test: "T-INSTALL-4", find: "        ? `  To resume it, run install again from your clone:${installAgain(L, p.to.ref)}`", replace: "        ? \"  acf-update install again resumes it.\"" },
  { id: "M62 apply's refusal after an interrupted install names no command", test: "T-INSTALL-4", find: "to resume it, run install again from your clone:${installAgain(L, pending.to.ref)}`)", replace: "run acf-update install again`)" },
  { id: "M63 the resume command leaves out the home", test: "T-INSTALL-4", find: "  const home = same(L.home, path.join(os.homedir(), \"acf-oc-home\")) ? undefined : L.home", replace: "  const home = undefined as string | undefined" },
  { id: "M64 a Bun mismatch gives the old install hint", test: "T-BUN-1", posix: true, find: "Nothing was changed. Install such a Bun, then run install again with it, from your clone:${installAgain(L, state.current?.ref ?? target.ref)}`)", replace: "Install such a Bun and run acf-update install again from the clone; nothing was changed.`)" },
  { id: "M69 a home reached through a link is refused again", test: "T-INSTALL-11", find: "  if (!same(home, requested)) say(`${requested} leads to ${home}; the launcher uses ${home} as the home.`)", replace: "  if (!same(home, requested)) refuse(`${requested} is reached through a link or junction (${home}); choose a real folder with --home`)" },
  { id: "M70 install switches builds inside an OpenCode shell", test: "T-INSTALL-12", find: "  const refreshOnly = (state?: State) => !!state?.current && !state.pending", replace: "  const refreshOnly = (state?: State) => true" },
  { id: "M71 a home inside the clone is allowed", test: "T-INSTALL-12", find: "    if (inside(home, clone) || same(home, clone)) refuse(", replace: "    if (false) refuse(" },
  { id: "M72 a vanished caller folder is replaced by another", test: "T-RUN-1/2", find: "  if (!fs.statSync(caller, { throwIfNoEntry: false })?.isDirectory()) refuse(", replace: "  if (false) refuse(" },
  { id: "M67 an exact Bun version is required again", test: "T-BUN-2", find: "runs !== undefined && Bun.semver.satisfies(runs, `^${declared}`)", replace: "runs === declared" },
  { id: "M68 any Bun is accepted", test: "T-BUN-2", find: "runs !== undefined && Bun.semver.satisfies(runs, `^${declared}`)", replace: "true" },
  { id: "M78 a folder of the user's where slot a goes is found only after the launcher's files are written", test: "T-INSTALL-13", find: "  if (!resumed && !slotFree && !ownSlot(L, clone, \"a\", state))\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M79 a home whose database is under data/opencode is installed on a new, empty one", test: "T-INSTALL-14", find: "  if (!hasDb && !fresh && !state && present(guideDb))\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M73 acf starts a build on a Bun outside its range", test: "T-BUN-1", posix: true, find: "  if (current.bun && !bunFits(current.bun, runs))\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M74 little free disk refuses prepare again", test: "T-DISK-1", find: "  if (room !== undefined && room < (typical + cache) * 1024 ** 3)\n    say(", replace: "  if (room !== undefined && room < (typical + cache) * 1024 ** 3)\n    refuse(" },
  { id: "M75 the launcher home's own copy may run install", test: "T-INSTALL-4", find: "  if (fs.existsSync(path.join(path.dirname(source), \"launcher.json\"))) refuse(fromClone)\n", replace: "" },
  { id: "M76 a launcher-files refresh is refused in an OpenCode shell", test: "T-INSTALL-12", find: "  const refreshOnly = (state?: State) => !!state?.current && !state.pending", replace: "  const refreshOnly = (state?: State) => false" },
  { id: "M77 apply and rollback run inside an OpenCode shell", test: "T-SHELL-1", find: "  if (inShell())\n    refuse(`run ${verb", replace: "  if (false)\n    refuse(`run ${verb" },
  { id: "M65 acf-rollback goes by the database, not the recorded migration", test: "T-MIG-4", find: "    const line = migrationLine(state, target!)\n    if (line) refuse(line)", replace: "    const line = undefined\n    if (line) refuse(line)" },
  { id: "M66 prepare does not read the database first", test: "T-MIG-4", find: '  } else if (outcome.kind === "refuse") refuse(`${outcome.reason}; nothing was changed`)', replace: "  }" },
  { id: "M56 acf runs from packages/cli again", test: "T-CWD-1", find: "    cmd: cliCommand(L, cfg.bun, current.slot, args),", replace: "    cmd: opencode(L, cfg.bun, current.slot, args)," },
  { id: "M57 the CLI's preloads are not named", test: "T-CWD-2", find: "  const preloads = cliPreloads(L, slot).flatMap((file) => [\"--preload\", file])", replace: "  const preloads = (cliPreloads(L, slot), [] as string[])" },
  { id: "M58 bunfig is not pinned", test: "T-CWD-1", find: "  return [bun, `--config=${path.join(L.launcher, \"bunfig.toml\")}`, ...preloads, ", replace: "  return [bun, ...preloads, " },
  { id: "M59 other packages/cli bunfig settings are not checked", test: "T-CWD-3", find: "  if (other.length)\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M60 the test folder is made before the build is checked", test: "T-CWD-3", find: "  const startCommand = cliCommand(L, cfg.bun, slot, [\"service\", \"start\"])\n  fs.mkdirSync(L.tmp, { recursive: true })\n", replace: "  fs.mkdirSync(L.tmp, { recursive: true })\n  fs.mkdtempSync(path.join(L.tmp, \"smoke-\"))\n  const startCommand = cliCommand(L, cfg.bun, slot, [\"service\", \"start\"])\n" },
  { id: "M80 install takes a folder with a .git entry as its slot", test: "T-INSTALL-13", find: "  const slotFree = !slotStat || (slotStat.isDirectory() && !slotStat.isSymbolicLink() && fs.readdirSync(slotA).length === 0)", replace: "  const slotFree = !slotStat || (slotStat.isDirectory() && (fs.existsSync(path.join(slotA, \".git\")) || fs.readdirSync(slotA).length === 0))" },
  { id: "M81 prepare takes a checkout that is not a slot of this home", test: "T-INSTALL-13", find: "  if (exists && !ownSlot(L, cfg.clone, slot, state))\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M82 prepare says both ways when the current build would migrate the database", test: "T-MIG-4", find: "        : back.kind !== \"boot\"\n", replace: "        : false\n" },
  { id: "M83 a ref starting with @ is printed bare", test: "T-HINT-1", windows: true, find: "/^[\\w./\\\\]/.test(value) && ", replace: "" },
  { id: "M84 status glues the reason to its phase", test: "T-HINT-2", find: "    say(`An interrupted ${p.verb} was recorded (phase ${p.phase}).`)\n    if (p.reason) say(`  Why: ${p.reason}`)", replace: "    say(`An interrupted ${p.verb} was recorded (phase ${p.phase}${p.reason ? `: ${p.reason}` : \"\"}).`)" },
  { id: "M85 the command is stored in the reason", test: "T-HINT-2", find: "install did not complete (${reason}).`, ` Once", replace: "install did not complete (${reason}).` + ` Once" },
  { id: "M86 ownSlot ignores the home's record of the slot", test: "T-INSTALL-13", find: "  if (state?.slots[slot] === undefined) return false\n", replace: "" },
  { id: "M87 prepare ignores the recorded migration", test: "T-MIG-4", find: "          : recorded\n", replace: "          : false\n" },
  { id: "M88 the disk note comes only below the slot's own size", test: "T-DISK-1", find: "  if (room !== undefined && room < (typical + cache) * 1024 ** 3)\n    say(", replace: "  if (room !== undefined && room < typical * 1024 ** 3)\n    say(" },
  { id: "M89 a release named <release> is printed as the placeholder", test: "T-HINT-1", find: "${ref === undefined ? \"<release>\" : arg(ref)}", replace: "${ref === undefined || ref === \"<release>\" ? \"<release>\" : arg(ref)}" },
  { id: "M90 an interrupted install continues from another clone", test: "T-INSTALL-4", find: "  if (recorded !== undefined && !same(recorded, clone))\n    refuse(", replace: "  if (false)\n    refuse(" },
  { id: "M91 ownSlot does not check the worktree record names the slot back", test: "T-INSTALL-13", find: "    return same(path.resolve(folder, back), file)\n", replace: "    return true\n" },
  { id: "M92 the worktree record's link is read from the slot, not its own folder", test: "T-SLOT-2", find: "    return same(path.resolve(folder, back), file)\n", replace: "    return same(path.resolve(path.dirname(file), back), file)\n" },
  { id: "M93 a ready resume commits a slot that is not the worktree the install made", test: "T-INSTALL-4", find: "      if (!ownSlot(L, cfg.clone, to.slot, state))\n        refuse(`held: slot", replace: "      if (false)\n        refuse(`held: slot" },
  { id: "M94 the clone check sends an interrupted switch to install", test: "T-INSTALL-4", find: "  const recorded = state && !state.current ? readJson<Config>(L.configFile)?.clone : undefined\n", replace: "  const recorded = state ? readJson<Config>(L.configFile)?.clone : undefined\n" },
  { id: "M95 install skips the Linux lsof check", test: "T-LSOF-1", posix: true, find: "usage: INSTALL_USAGE })\n  listenerToolCheck()\n", replace: "usage: INSTALL_USAGE })\n" },
  { id: "M96 a missing lsof is not noticed", test: "T-LSOF-1", posix: true, find: "  if (!Bun.which(\"lsof\", { PATH: baseEnv.PATH ?? \"\" }))\n", replace: "  if (false)\n" },
  { id: "M97 a switch accepts a saved hostname off this computer", test: "T-HOST-1", find: "  loopbackSettingCheck(L)\n  if (verb !== \"install\") pairNote", replace: "  if (verb !== \"install\") pairNote" },
  { id: "M98 install checks the saved hostname only after writing", test: "T-HOST-1", find: "  loopbackSettingCheck(L)\n  const settings = readJson", replace: "  const settings = readJson" },
  { id: "M99 acf upgrade reaches OpenCode's stock updater", test: "T-UPGRADE-1", find: "  if (named === \"upgrade\" || named === \"update\")\n", replace: "  if (false)\n" },
  { id: "M102 acf update, the upgrade command's other name, reaches OpenCode's stock updater", test: "T-UPGRADE-1", find: "named === \"upgrade\" || named === \"update\"", replace: "named === \"upgrade\"" },
  { id: "M103 an option's value is read as the command", test: "T-UPGRADE-1", find: "    if (valued) index++\n", replace: "    if (false) index++\n" },
  { id: "M104 the first argument not starting with a dash is the command, whatever option it belongs to", test: "T-UPGRADE-1", find: "  const named = openCodeCommand(args)\n", replace: "  const named = args.find((arg) => !arg.startsWith(\"-\"))\n" },
  { id: "M105 the short -s option's value is read as the command", test: "T-UPGRADE-1", find: "const VALUED_SHORT = [\"s\"]", replace: "const VALUED_SHORT: string[] = []" },
  { id: "M100 a failed test stop's own message is dropped", test: "T-SMOKE-STOP-1", find: "if (stopped.code !== 0) stopSaid =", replace: "if (false) stopSaid =" },
  { id: "M101 the PATH advice gives only the line for new terminals", test: "T-HOST-1", find: "In this terminal, now:", replace: "For example:" },
]

const dirOf = path.resolve(import.meta.dir, "..")
const source = path.resolve(dirOf, "launcher.ts")
// Line endings as Git stores them, whatever the checkout turned them into.
const text = fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n")
const root = fs.mkdtempSync(path.join(process.env.ACF_LAUNCHER_TEST_ROOT ?? os.tmpdir(), "acf-launcher-mutants-"))
const only = process.argv[2]

function runTest(name: string, file?: string) {
  const env: Record<string, string | undefined> = { ...process.env }
  if (file) env.ACF_LAUNCHER_SOURCE = file
  else delete env.ACF_LAUNCHER_SOURCE
  const child = Bun.spawnSync({ cmd: [process.execPath, "test", "test/launcher.test.ts", "-t", name], cwd: dirOf, env, stdout: "pipe", stderr: "pipe" })
  const output = child.stdout.toString() + child.stderr.toString()
  return { code: child.exitCode, pass: Number(/(\d+) pass/.exec(output)?.[1] ?? 0), fail: Number(/(\d+) fail/.exec(output)?.[1] ?? 0) }
}

const results: string[] = []
const baseline = new Map<string, boolean>()
let survived = 0
for (const mutant of mutants.filter((item) => !only || item.id.startsWith(only))) {
  if (mutant.posix && process.platform === "win32") {
    console.log(`${mutant.id}: not run on Windows (its test runs on Linux)`)
    continue
  }
  if (mutant.windows && process.platform !== "win32") {
    console.log(`${mutant.id}: not run on Linux (its case is Windows-only)`)
    continue
  }
  const count = text.split(mutant.find).length - 1
  if (count !== 1) {
    results.push(`${mutant.id}: NOT APPLIED (found ${count} times)`)
    console.log(results.at(-1))
    survived++
    continue
  }
  if (!baseline.has(mutant.test)) {
    const base = runTest(mutant.test)
    baseline.set(mutant.test, base.code === 0 && base.pass > 0 && base.fail === 0)
    console.log(`baseline ${mutant.test}: ${base.pass} pass, ${base.fail} fail`)
  }
  if (!baseline.get(mutant.test)) {
    results.push(`${mutant.id}: NO BASELINE (${mutant.test} does not pass on the unchanged launcher)`)
    console.log(results.at(-1))
    survived++
    continue
  }
  const file = path.join(root, `${mutant.id.slice(0, 3)}.ts`)
  fs.writeFileSync(file, text.replace(mutant.find, mutant.replace))
  const result = runTest(mutant.test, file)
  const killed = result.code !== 0 && result.fail > 0
  if (!killed) survived++
  results.push(`${mutant.id}: ${killed ? "killed" : "SURVIVED"} by ${mutant.test} (${result.fail} fail, ${result.pass} pass)`)
  console.log(results.at(-1))
}
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${results.length - survived} of ${results.length} mutants killed`)
process.exit(survived ? 1 : 0)
