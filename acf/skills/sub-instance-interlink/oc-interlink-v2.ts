#!/usr/bin/env bun
// CP-ocp-073 C1-C5, CP-ocp-086, CP-ocp-088. Import-safe native-v2 client of one home's service (own home by default),
// isolated scratch lifecycle, viewers and bounded diagnosis; the frozen v1 CLI stays separate. One send/collect path
// serves every home: an Interlink-owned scratch home differs only in its connection (exact generation, retirement fence).
import { readFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { type Model, type Session, type Transport, ContractError, HttpError, NativeClient, admit, confirmAdmission, createSession, demand,
  model, record, sid, mid, undo } from "./v2/wire.ts"
import { type Collection, type Snapshot, type Facts, collectInterval, terminal, text,
  readSnapshot, refreshTail, loadFacts, refreshProof } from "./v2/collector.ts"
import { type ClientMark, ScratchParentUnavailable, TEST_MODE_ENV, assertOwnedLocation, assertTestPaths, authorityPath, prepareScratchParent, requireStateRoot, sameAuthorityPath, sameNativePath, samePath, stateRoot, validateClientMark } from "./v2/state.ts"
import { type Address, Target, endpoint, ownTarget } from "./v2/target.ts"
import { describeService, querySession, senderIdentity, senderMessage, sessionRoot, sessionReadFields, subtreeBusy } from "./v2/query.ts"
import { type Runtime, LifecycleError, connectScratch, handoffScratch, recoverScratch, retireScratch, serveScratch, serverRunner } from "./v2/lifecycle.ts"
import { type WatchEffects, ViewerUnavailable, WatchError, assertWatchArguments, focusManaged, repairWatch, watchManaged, watchPreflight } from "./v2/watch.ts"
import { inspectSession, rawRead, renderInspection, renderNativeProgress } from "./v2/diagnostics.ts"
import { driverRecipe, requireManagedHost, shellQuote as quote } from "./v2/source.ts"
import { requireWindows } from "./v2/windows.ts"
export * from "./v2/collector.ts"
export { NativeClient, confirmAdmission } from "./v2/wire.ts"
export { Target } from "./v2/target.ts"

const SPEED_KEY = "acf_speed" // CP-ocp-082 Part A: root-session metadata the Core acf.speed request hook reads; set at creation only.
// A home's viewer marks live in the control root's work.json (an owned scratch home keeps them in servers.json). Interlink
// keeps no work records (CP-ocp-088): entries an older client wrote are read only to map a deprecated --dependency.
export type Ledger = { schemaVersion: 2; targetKey: string; registrationFile: string; revision: number; work: unknown[]; clients?: ClientMark[] }
type Legacy = { kind: "work-turn" | "session-create"; sessionId: string; messageId?: string; directory: string; agent?: string; model?: Model; speed?: "fast" }
function legacy(ledger: Ledger, dependency: string): Legacy | undefined {
  const item = ledger.work.map((work) => record(work)).find((work) => work?.dependencyId === dependency)
  if (!item) return undefined
  demand(sid(item.sessionId) && ["work-turn", "session-create"].includes(String(item.kind)) && typeof item.directory === "string" &&
    isAbsolute(item.directory) && (item.kind === "session-create" || mid(item.messageId)) && (item.agent === undefined || typeof item.agent === "string") &&
    (item.speed === undefined || item.speed === "fast"), "malformed recorded dependency")
  return { ...item, ...(item.model === undefined ? {} : { model: model(item.model) }) } as Legacy
}
export function validateLedger(value: unknown): Ledger {
  const item = record(value)
  demand(item && item.schemaVersion === 2 && typeof item.targetKey === "string" && /^[a-f0-9]{64}$/.test(item.targetKey) &&
    typeof item.registrationFile === "string" && isAbsolute(item.registrationFile) && Number.isSafeInteger(item.revision) && (item.revision as number) >= 0 && Array.isArray(item.work), "malformed v2 client ledger")
  const ids = new Set<string>()
  // Viewer marks are bound to this exact target and unique; older work entries stay an opaque array.
  demand(item.clients === undefined || Array.isArray(item.clients), "malformed v2 client list")
  for (const raw of (item.clients as unknown[] | undefined) ?? []) {
    const mark = validateClientMark(raw)
    demand(mark.watch && mark.watch.targetKey === item.targetKey && sameNativePath(mark.watch.registrationFile, item.registrationFile as string) &&
      !ids.has(mark.dependencyId), "external client not bound to this target, or duplicate dependency")
    ids.add(mark.dependencyId)
  }
  // No prompt, registration password, environment or arbitrary response is admitted to this persistence schema.
  demand(Object.keys(item).every((key) => ["schemaVersion", "targetKey", "registrationFile", "revision", "work", "clients"].includes(key)), "unexpected ledger field")
  return item as Ledger
}
export async function readLedger(directory: string, address: Address): Promise<Ledger> {
  const root = stateRoot()
  demand(!address.home && await sameAuthorityPath(directory, join(root, "targets", address.targetKey)), "external viewer ledger outside exact public namespace")
  await requireStateRoot(root)
  return readBoundLedger(directory, address)
}
async function readBoundLedger(directory: string, address: Address): Promise<Ledger> {
  const file = join(directory, "work.json")
  await assertTestPaths([file])
  const path = await authorityPath(file)
  const bytes = await readFile(path, "utf8").catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw error
  })
  const ledger = bytes === undefined ? { schemaVersion: 2 as const, targetKey: address.targetKey,
    registrationFile: address.registrationFile, revision: 0, work: [] } : validateLedger(JSON.parse(bytes))
  demand(ledger.targetKey === address.targetKey && sameNativePath(ledger.registrationFile, address.registrationFile), "ledger target conflicts with native registration path")
  return ledger
}
export type Delivery = "steer" | "queue"
// Before any change: no staged undo; a queued task may not switch the agent/model of work it would wait behind.
async function sample(target: Target, info: Session, delivery: Delivery, selecting: boolean): Promise<boolean> {
  undo(info)
  const busy = !!(await target.client.active())[info.id]
  demand(!(busy && delivery === "queue" && selecting), "the target is busy, and a queued task cannot also switch its agent or model: the switch would apply to the work already running. Nothing was changed; use --steer, or send later")
  return busy
}
// Recovery IDs reach the error stream BEFORE the effect, so --json stdout stays one document.
function announce(target: Target, sessionID: string, extra: Record<string, unknown>, log: (line: string) => void = console.error): void {
  log(JSON.stringify({ interlink: "before-effect", serviceFile: target.address.registrationFile, sessionId: sessionID, ...extra }))
}
let lastMessageTimestamp = 0
let messageCounter = 0
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
// Same six-byte/counter + fourteen-base62 generator as schema/identifier.ts. Ordering is never inferred from these IDs.
export function generateID(kind: "message" | "session", timestamp = Date.now(), random: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length))): string {
  if (timestamp !== lastMessageTimestamp) { lastMessageTimestamp = timestamp; messageCounter = 0 }
  messageCounter++
  const current = BigInt(timestamp) * 0x1000n + BigInt(messageCounter)
  const encoded = kind === "session" ? ~current : current
  const bytes = Buffer.alloc(6)
  for (let index = 0; index < 6; index++) bytes[index] = Number((encoded >> BigInt(40 - 8 * index)) & 0xffn)
  const entropy = random(14)
  let suffix = ""
  for (const byte of entropy) suffix += BASE62[byte % 62]
  return `${kind === "session" ? "ses_" : "msg_"}${bytes.toString("hex")}${suffix}`
}
async function sameSessionDirectory(left: string, right: string): Promise<boolean> {
  if (sameNativePath(left, right)) return true
  // A saved session location can outlive its folder. Normalize only the proved ancestor, not a missing name's case.
  return process.platform === "win32" && isAbsolute(left) && isAbsolute(right) && samePath(left, right) &&
    await sameAuthorityPath(left, right).catch(() => false)
}
async function selectedProjectDirectory(path: string, allowMissing: boolean): Promise<string> {
  try { return realpathSync.native(path) } catch (error) {
    if (!allowMissing || record(error)?.code !== "ENOENT") throw error
    return authorityPath(path)
  }
}
async function selection(actual: Session, directory: string, expected: { agent?: string; model?: Model; speed?: "fast" } = {}): Promise<void> {
  demand(await sameSessionDirectory(actual.location.directory, directory), "session actual location differs; header cannot relocate it")
  if (expected.agent !== undefined) demand(actual.agent === expected.agent, "native agent selection was not applied")
  if (expected.model !== undefined) demand(actual.model && actual.model.providerID === expected.model.providerID &&
    actual.model.id === expected.model.id && (actual.model.variant ?? "default") === (expected.model.variant ?? "default"), "native model selection was not applied")
  if (expected.speed !== undefined) demand(actual.metadata?.[SPEED_KEY] === expected.speed, "native speed selection was not applied")
}
const view = (result: Collection) => ({ turnState: result.state, outcome: result.outcome, proof: result.proof,
  assistant: result.assistant, earlier: result.earlier, yieldId: result.yieldID, failure: result.failure, diagnostic: result.diagnostic,
  delegationOutcomes: result.delegationOutcomes, execution: result.execution, backgroundDirectiveIDs: result.backgroundDirectiveIDs })
export class RecordedWorkError extends Error {
  constructor(readonly receipt: Record<string, unknown>) {
    super("operation interrupted after its session/message IDs were chosen; inspect the attached receipt; never resend under a new ID")
  }
}
type Wait = { waitMs?: number; clock?: () => number; sleep?: (ms: number) => Promise<void> }
type Cache = { snapshot?: Snapshot; facts?: Facts; result: Collection }
const unseen = (): Collection => ({ state: "unknown", diagnostic: "collection has not observed terminal proof" })
// One native observation of the exact input: admission (inbox before message), then its stored-order interval.
async function observe(transport: Transport, sessionID: string, messageID: string, cache: Cache): Promise<boolean> {
  const admission = await confirmAdmission(transport, sessionID, messageID)
  if (admission.state !== "accepted") { cache.result = { state: "unknown", diagnostic: admission.diagnostic }; return false }
  if (admission.via === "inbox") { cache.result = { state: "active", diagnostic: "durably admitted, still pending delivery" }; return true }
  cache.snapshot = cache.snapshot ? await refreshTail(transport, cache.snapshot) : undefined
  if (!cache.snapshot) { cache.facts = undefined; cache.snapshot = await readSnapshot(transport, sessionID, messageID) }
  cache.facts = await loadFacts(transport, cache.snapshot, cache.facts)
  cache.result = collectInterval(cache.snapshot, cache.facts)
  return true
}
// Bounded loop: positive identity/location/contract changes end it; unknown I/O, probes and lock contention retry.
async function until<T>(options: Wait, transport: Transport, sessionID: () => string | undefined, step: () => Promise<T | undefined>, failed: (error: unknown) => void): Promise<T | undefined> {
  const clock = options.clock ?? (() => performance.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const deadline = clock() + Math.max(0, options.waitMs ?? 0)
  for (;;) {
    try { const done = await step(); if (done !== undefined) return done } catch (error) {
      failed(error)
      if (error instanceof ContractError || (error instanceof HttpError && error.status !== undefined &&
        ![408, 429].includes(error.status) && error.status < 500)) return undefined
    }
    const remaining = deadline - clock()
    if (remaining <= 0) return undefined
    const before = clock(), id = sessionID()
    if (id) await transport.wait(id, Math.max(1, remaining)).catch(() => undefined)
    const delay = Math.min(Math.max(0, deadline - clock()), Math.max(0, 2_000 - (clock() - before)))
    if (delay > 0) await sleep(delay) // Includes transient/LockConflict paths; no immediate failure or inactive-root spin.
  }
}
// CP-ocp-086/088 home client: no work records. The home's rows are the record; receipts carry the service file and exact
// IDs for every later read, plus the exact generation of an Interlink-owned scratch home (its recipes need it).
export function homeReceipt(target: Target, sessionID: string, messageID?: string): Record<string, unknown> {
  const owned = target.address.home ? { instanceId: target.address.instanceId, generation: target.address.generation } : undefined
  const head = driverRecipe(target.launch), at = `--service-file ${quote(target.address.registrationFile)}${owned
    ? ` --instance ${quote(owned.instanceId)} --generation ${quote(owned.generation)}` : ""} --session ${quote(sessionID)}`
  return { serviceFile: target.address.registrationFile, nativeID: target.address.nativeID, ...owned,
    ...(target.launch ? { driver: target.address.driver, checkoutRoot: target.address.checkoutRoot } : {}), sessionId: sessionID, ...(messageID ? { messageId: messageID,
    collectCommand: `${head} collect ${at} --message ${quote(messageID)} --json`, checkCommand: `${head} busy ${at} --message ${quote(messageID)} --json` } : {}) }
}
const UNKNOWN = "Admission unknown: nothing read shows whether the message landed. Run checkCommand; if it shows neither pending nor delivered, resend the SAME text with --message-id M, never under a new ID. A same-ID resend re-admits a message its user cancelled or undid."
export async function createHome(target: Target, options: { agent?: string; model?: Model; speed?: "fast"; sessionID?: string } = {}): Promise<Session> {
  if (target.address.home) await assertOwnedLocation(target.address.home, target.directory)
  const sessionID = options.sessionID ?? generateID("session")
  announce(target, sessionID, { creating: true, directory: target.directory, agent: options.agent, model: options.model, speed: options.speed })
  const made = await createSession(target.client, { id: sessionID, location: { directory: target.directory }, ...(options.agent ? { agent: options.agent } : {}),
    ...(options.model ? { model: options.model } : {}), ...(options.speed ? { metadata: { [SPEED_KEY]: options.speed } } : {}) })
  demand(made, `session creation unknown: no answer and no session ${sessionID}; read it with info --session ${sessionID} before creating another`)
  await selection(made, target.directory, options) // No prompt is posted before the created session's selection reads back.
  return made
}
export async function sendHome(target: Target, sessionID: string, value: string, options: { agent?: string; model?: Model;
  messageID?: string; delivery: Delivery; claimedSender?: string | null }): Promise<Record<string, unknown>> {
  const info = await target.client.getSession(sessionID)
  await selection(info, target.directory)
  if (target.address.home) await assertOwnedLocation(target.address.home, info.location.directory)
  const selecting = options.agent !== undefined || options.model !== undefined
  const busy = await sample(target, info, options.delivery, selecting)
  const request = { id: options.messageID ?? generateID("message"), text: value, delivery: options.delivery,
    claimedSender: options.claimedSender ?? null } // Body and optional header claim frozen once.
  demand(mid(request.id), "invalid --message-id")
  if (options.agent !== undefined) await target.client.request("POST", `/api/session/${encodeURIComponent(sessionID)}/agent`, { body: { agent: options.agent } })
  if (options.model !== undefined) await target.client.request("POST", `/api/session/${encodeURIComponent(sessionID)}/model`, { body: { model: options.model } })
  if (selecting) await selection(await target.client.getSession(sessionID), target.directory, options)
  announce(target, sessionID, { messageId: request.id, delivery: request.delivery })
  const result = await admit(target.client, sessionID, request).catch((error: unknown) => { // An answer that stops the send keeps S and M.
    throw new RecordedWorkError({ ...homeReceipt(target, sessionID, request.id), delivery: request.delivery, targetBusy: busy, admission: "unknown",
      cause: error instanceof Error ? error.message : "admission failed", next: UNKNOWN }) })
  return { ...homeReceipt(target, sessionID, request.id), delivery: request.delivery, targetBusy: busy, ...result, ...(result.admission === "unknown" ? { next: UNKNOWN } : {}) }
}
export async function collectHome(target: Target, sessionID: string, messageID: string, options: Wait = {}): Promise<Record<string, unknown>> {
  const cache: Cache = { result: unseen() }, stop: { cause?: string } = {}
  const done = await until(options, target.client, () => sessionID, async () => {
    // CP-ocp-088 §3 #8: a replaced or retiring scratch generation ends collection HERE, outside the reads that count a
    // failed read as "not yet seen" (a no-op on a home, whose successor serves the same rows).
    await target.checkRegistration()
    await observe(target.client, sessionID, messageID, cache)
    if (!terminal(cache.result)) return undefined
    if (await refreshProof(target.client, cache.snapshot!, cache.facts!, cache.result.proof!)) return cache.result
    cache.snapshot = undefined; cache.facts = undefined
    cache.result = { state: "unknown", diagnostic: "mutable proof drifted; recollection required" }
    return undefined
  }, (error) => {
    stop.cause = error instanceof ContractError ? error.message : undefined
    cache.result = { state: "unknown", diagnostic: stop.cause ?? "collection reads unavailable; collect again" }
  })
  // ...and at the exit: a zero-wait or last step can swallow the drift inside its reads and leave no next step to see it.
  if (!done && !stop.cause) await target.checkRegistration().catch((error: unknown) => {
    stop.cause = error instanceof Error ? error.message : "scratch generation unavailable"
    cache.result = { state: "unknown", diagnostic: stop.cause }
  })
  return { ...homeReceipt(target, sessionID, messageID), ...view(done ?? cache.result), ...(done ? {} : { warning: stop.cause
    ? `collection stopped: ${stop.cause}` : "wait ended without terminal proof: collect again; never resend under a new ID" }) }
}
// CP-int-013 §3.3. Native acceptance and sampled activity are separate; never automatically retry an interrupt.
type InterruptSample = { status: "busy" | "idle"; subtreeBusy: number; active: boolean }
export type InterruptReceipt = { session: string | null; route: null; address: Record<string, unknown> | null; before: InterruptSample | null;
  after: InterruptSample | null; native: unknown; outcome: "refused" | "unknown" | "not-running" | "stopped" | "active"; reason: string | null }
const interruptReceipt = (session?: string): InterruptReceipt => ({ session: session ?? null, route: null, address: null, before: null,
  after: null, native: null, outcome: "refused", reason: null })
export async function interruptHome(target: Target, sessionID: string): Promise<InterruptReceipt> {
  const result = interruptReceipt(sessionID), address = target.address
  result.address = { serviceFile: address.registrationFile, nativeID: address.nativeID, url: address.url,
    instanceId: address.instanceId, generation: address.generation, directory: target.directory }
  const sample = async (): Promise<InterruptSample> => {
    const active = await target.client.active(), count = await subtreeBusy(target.client, sessionID, active)
    demand(count !== null, "session subtree activity is unreadable")
    return { status: active[sessionID] ? "busy" : "idle", subtreeBusy: count, active: !!active[sessionID] || count > 0 }
  }
  try {
    demand(sid(sessionID), "--session required for interrupt")
    result.before = await sample()
    await target.checkRegistration()
  } catch (error) { result.reason = error instanceof Error ? error.message : "before-state unavailable"; return result }
  result.outcome = "unknown" // Every failure from the POST onward can follow an effect.
  try {
    result.native = await target.client.request("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, { query: { resume: "true" } })
    demand(typeof record(result.native)?.interrupted === "boolean", "malformed interrupt success response")
    await target.client.wait(sessionID, 3_000).catch(() => undefined) // One bounded native settlement wait, not polling.
    result.after = await sample()
    result.outcome = result.after.active ? "active" : result.before.active ? "stopped" : "not-running"
  } catch (error) { result.reason = error instanceof Error ? error.message : "interrupt not yet confirmed" }
  return result
}
export function parseArgs(args: string[]): { command: string; flags: Record<string, string>; positional: string[]; lists: Record<string, string[]> } {
  const flags: Record<string, string> = {}
  const lists: Record<string, string[]> = { accept: [], "accept-active": [], "accept-incomplete": [] }
  const positional: string[] = []
  const booleans = new Set(["json", "sync", "async", "headless", "watch", "text-only", "force", "fast", "steer", "queue"])
  for (let index = 1; index < args.length; index++) {
    const value = args[index]!
    if (!value.startsWith("--")) { positional.push(value); continue }
    const key = value.slice(2)
    if (Object.hasOwn(lists, key)) {
      demand(args[index + 1] && !args[index + 1]!.startsWith("--"), `--${key} requires a value`)
      lists[key]!.push(args[++index]!); continue
    }
    demand(!Object.hasOwn(flags, key), "duplicate CLI flag")
    if (booleans.has(key)) { flags[key] = "true"; continue }
    demand(args[index + 1] && !args[index + 1]!.startsWith("--"), `--${key} requires a value`)
    flags[key] = args[++index]!
  }
  return { command: args[0] ?? "help", flags, positional, lists }
}
export function parseModel(value: string): Model {
  const slash = value.indexOf("/")
  const variant = value.indexOf("#", slash + 1)
  demand(slash > 0 && slash < value.length - 1 && !value.slice(0, slash).includes("#") &&
    (variant < 0 || (variant > slash + 1 && variant < value.length - 1 && !value.slice(variant + 1).includes("#"))), "model must be provider/id[#variant]")
  return model({ providerID: value.slice(0, slash), id: value.slice(slash + 1, variant < 0 ? undefined : variant),
    ...(variant < 0 ? {} : { variant: value.slice(variant + 1) }) })
}
// v1 DD-F5 window resolution, with contradictions refused before any effect: explicit --watch/--headless win;
// else OPENCODE_INTERLINK_HEADLESS; else a sync task watches and an async task stays headless. Watch commands always watch.
export function wantsWatch(command: string, flags: Record<string, string>, env: NodeJS.ProcessEnv = process.env): boolean {
  demand(flags["claude-account"] === undefined, "--claude-account is deferred; no pin/account operation is supported")
  demand(!(flags.watch && flags.headless) && !(flags.sync && flags.async), "--watch/--headless or --sync/--async conflict; nothing started")
  demand(!flags.watch || ["serve", "task"].includes(command), "--watch applies only to serve or task")
  if (["watch", "launch-instance"].includes(command)) { demand(!flags.headless, `${command} always opens a tracked window`); return true }
  if (command !== "task") return flags.watch === "true"
  return flags.headless ? false : flags.watch ? true : !["", "0", "false"].includes(env.OPENCODE_INTERLINK_HEADLESS ?? "") ? false : flags.async !== "true"
}
// CP-ocp-082 Part A: Fast is chosen when a conversation is created and never rewritten by this client, so --fast is REFUSED (not ignored)
// wherever the command would address an existing session. Nothing has been submitted when this throws.
export function wantsFast(command: string, flags: Record<string, string>, composed: boolean): boolean {
  if (flags.fast === undefined) return false
  demand((command === "create" || command === "task" || composed) && !flags.session,
    "--fast applies only where a session is created (create, task, serve --watch or launch-instance, without --session); nothing submitted")
  return true
}
const HELP = "oc-interlink-v2: a client of one v2 home's service. By default it uses your own home (your session must be running there); --service-file F names another home. " +
  "Sessions are addressed by ID: send --session S \"text\" (a message, taken in at S's next step); task --session S \"text\" (new work, waits until S is idle); task --directory D \"text\" (a new root session). " +
  "collect --session S --message M [--wait N]; busy --session S [--message M]; where --session S; status [--session S]; info/read/inspect --session S; watch --session S (opens S's root); focus --session S (existing root watch only, no watch fallback). " +
  "interrupt --session S [--service-file F] [--json] serves the user's console only; agents do not run it. OpenCode's stable interrupt route stops the turn and its running subagents in one step, never a server/window. Its receipt route is always null on v2. Unknown means inspect, not automatic retry. " +
  "--steer/--queue override delivery. --message-id M resends the SAME text under the same ID. --directory on a session command only checks it. IDs go to stderr before any effect. " +
  "A synchronous task uses a viewer when available, otherwise continues headless. A requested viewer needs Windows Terminal (--terminal wt) and a scratch parent selection (see scratch-parent). On Linux, status --session S prints a native attach command for your isolated terminal, not a managed window. " +
  "read: --last 1..200 | --cursor C | --since N, --text-only, --wait S. inspect: --scan-messages 1..200. " +
  "--fast applies only where a session is created. Owned scratch homes (Windows and Linux): scratch-parent prints the selected parent and prepares the work-folder default (an override is checked only). Then serve/task --home H --db absoluteDB --port auto|28920..28959; --package-dir, if passed, must name this driver's containing source tree. Existing commands take exact --instance/--generation. Linux retirement is graceful only. " +
  "repair-dependency --ledger L --dependency D cleans a viewer after its runner and client exit. retire-instance/recover-instance/handoff require --home. Interlink never starts, restarts or stops an unowned home's service; lifecycle is confined to marked owned scratch homes."
async function runMain(args: string[], injected?: Runtime, watchEffects?: WatchEffects): Promise<number | void> {
  demand((!injected && !watchEffects) || process.env[TEST_MODE_ENV] === "1", "injected CLI lifecycle/watch effects are test-only")
  const parsed = parseArgs(args)
  const flags = parsed.flags
  const watching = wantsWatch(parsed.command, flags)
  const implicitViewer = parsed.command === "task" && flags.watch === undefined && flags.terminal === undefined
  if (["help", "-h", "--help"].includes(parsed.command)) { console.log(HELP); return }
  if (parsed.command === "scratch-parent") {
    demand(!parsed.positional.length && !Object.keys(flags).length && !Object.values(parsed.lists).some((values) => values.length),
      "scratch-parent takes no arguments")
    requireManagedHost()
    console.log(JSON.stringify(await prepareScratchParent(), null, 2)); return
  }
  const composed = parsed.command === "launch-instance" || (parsed.command === "serve" && watching)
  const lifecycle = !composed && ["serve", "server-runner", "stop", "retire-instance", "recover-instance", "handoff"].includes(parsed.command)
  demand(lifecycle || composed || ["instance-address", "status", "agents", "sessions", "info", "read", "inspect", "where", "busy", "create", "send", "task", "collect", "watch", "focus", "repair-dependency", "interrupt"].includes(parsed.command), "unknown v2 command; no legacy fallback")
  demand(!((lifecycle || composed) && flags["service-file"]), "external-service lifecycle always refused; owner/reason/force confer no authority")
  const allowed = new Set(["service-file", "instance", "generation", "directory", "port", "session", "dependency", "agent", "model", "from", "sync", "async", "headless", "watch", "terminal", "json", "wait", "cursor", "last", "since", "text-only", "scan-messages", "parent", "package-dir", "home", "db", "owner", "reason", "ledger", "fast", "message", "message-id", "steer", "queue"])
  demand(Object.keys(flags).every((key) => allowed.has(key)), "unsupported v2 flag; nothing submitted")
  const fast = wantsFast(parsed.command, flags, composed) // Before any lifecycle, window, ledger or HTTP effect.
  demand(!(flags["service-file"] && (flags.port || flags.home)), "choose service-file or owned home/diagnostic port, never both")
  demand(lifecycle || (!flags.owner && !flags.reason && Object.values(parsed.lists).every((values) => values.length === 0)), "lifecycle authority/acceptance is not a messaging flag")
  const wait = Number(flags.wait ?? 300)
  demand(Number.isFinite(wait) && wait >= 0 && wait * 1_000 <= 2_147_483_647, "--wait must be bounded nonnegative seconds")
  if (flags.port && !(flags.home && flags.port === "auto")) demand(/^\d+$/.test(flags.port) && Number(flags.port) >= 1 && Number(flags.port) <= 65_535, "invalid diagnostic port")
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))
  if (["focus", "repair-dependency"].includes(parsed.command)) requireWindows()
  if (lifecycle || composed || flags.home) requireManagedHost()
  const watchArguments = { home: flags.home, directory: flags.directory, database: flags.db,
    "service registration": flags["service-file"], "source directory": flags["package-dir"] }
  if (watching && !implicitViewer) assertWatchArguments(watchArguments)
  if (parsed.command === "repair-dependency") { // Exact recorded ledger: works after server death/successor; never a server action.
    demand(flags.ledger && isAbsolute(flags.ledger) && flags.dependency && Object.keys(flags).every((key) => ["ledger", "dependency", "json"].includes(key)),
      "repair-dependency takes only the exact --ledger/--dependency from a watch receipt")
    print(await repairWatch(flags.ledger, flags.dependency, watchEffects)); return
  }
  if (lifecycle) {
    demand(flags.home, "lifecycle requires explicit marked --home; unmanaged/external stop is forbidden")
    if (parsed.command === "serve") {
      demand(flags.db && !flags.instance && !flags.generation, "fresh serve requires --db; expected handles are for existing-generation operations")
      print(await serveScratch({ home: flags.home, database: flags.db, packageDir: flags["package-dir"], directory: flags.directory && resolve(flags.directory),
        port: !flags.port || flags.port === "auto" ? "auto" : Number(flags.port), effects: injected })); return
    }
    demand(flags.instance && flags.generation, "exact --instance/--generation required for lifecycle operation")
    if (parsed.command === "server-runner") { await serverRunner(flags.home, flags.instance, flags.generation, injected); return }
    if (parsed.command === "recover-instance") { print(await recoverScratch({ home: flags.home, instanceId: flags.instance, generation: flags.generation, effects: injected })); return }
    const directory = realpathSync.native(flags.directory || flags.home)
    if (parsed.command === "handoff") {
      demand(flags.owner && !flags.reason, "handoff requires owner only")
      print(await handoffScratch({ home: flags.home, directory, instanceId: flags.instance, generation: flags.generation, owner: flags.owner, effects: injected })); return
    }
    print(await retireScratch({ home: flags.home, directory, instanceId: flags.instance, generation: flags.generation,
      owner: flags.owner, reason: flags.reason, effects: injected,
      accepted: { dependencies: parsed.lists.accept!, active: parsed.lists["accept-active"]!, incomplete: parsed.lists["accept-incomplete"]! } })); return
  }
  // Client operations, one path for every home (CP-ocp-086/088). An Interlink-owned scratch home, chosen by the RESOLVED
  // binding, adds only its exact generation and retirement fence, both carried by its Target.
  const storedProject = !watching && (flags.session || (parsed.command === "collect" && flags.dependency)) &&
    ["info", "read", "inspect", "where", "busy", "collect", "send", "interrupt", "task"].includes(parsed.command) &&
    !(parsed.command === "task" && flags.home && !flags.instance && !flags.generation)
  const directory = flags.directory ? await selectedProjectDirectory(flags.directory, !!storedProject) : undefined
  demand(directory || !(composed || ["create", "sessions", "agents"].includes(parsed.command) || (parsed.command === "task" && !flags.session)),
    "--directory names the project for a new session or a project listing")
  demand(!(flags.steer && flags.queue), "--steer and --queue conflict; nothing sent")
  demand(!(flags.steer || flags.queue || flags["message-id"]) || ["send", "task"].includes(parsed.command), "--steer/--queue/--message-id apply only to send and task")
  demand(!flags["message-id"] || flags.session, "--message-id resends to an existing --session")
  demand(!flags.message || ["busy", "collect"].includes(parsed.command), "--message applies only to busy and collect")
  demand(!flags.home || !flags.port || parsed.command === "task" || composed, "port selection applies only to serve or fresh self-start task, not an existing home operation")
  if (["send", "task"].includes(parsed.command)) demand(parsed.positional.join(" "), "message text required before self-start/admission")
  if (["send", "watch", "focus", "info", "read", "inspect", "where", "busy", "interrupt"].includes(parsed.command)) demand(flags.session, `--session required for ${parsed.command}`)
  if (parsed.command === "interrupt") demand(!parsed.positional.length && Object.keys(flags).every((key) =>
    ["session", "service-file", "json", "directory", "home", "instance", "generation", "port"].includes(key)), "interrupt takes only session and target selectors, plus --json")
  const requested = { agent: flags.agent, ...(flags.model ? { model: parseModel(flags.model) } : {}) }
  const creation = { ...requested, ...(fast ? { speed: "fast" as const } : {}) } // Speed is a creation property: a send never sees it.
  const write = ["create", "send", "task", "collect", "watch", "interrupt"].includes(parsed.command) || composed
  demand(!(flags.port && !flags.home && write), "an unmanaged --port is diagnostics-only")
  // Window flags, build and declared terminal are all checked BEFORE any service, session, ledger or window effect.
  const terminal = flags.terminal ?? (process.env.OPENCODE_INTERLINK_TERMINAL || "wt")
  const plan = watching ? await watchPreflight({ packageDir: flags["package-dir"], terminal, effects: watchEffects }).catch((error: unknown) => {
    if (!implicitViewer || !(error instanceof ViewerUnavailable || (!flags.home && error instanceof ScratchParentUnavailable))) throw error
    console.warn(error instanceof ScratchParentUnavailable ?
      `Interlink: this task will continue headless. ${error.message}` :
      "Interlink: no managed viewer is available; this task will continue headless.")
    return undefined
  }) : undefined
  if (plan) assertWatchArguments({ ...(implicitViewer ? watchArguments : {}), "resolved directory": directory })
  const fresh = flags.home && (parsed.command === "task" || composed) && !flags.instance && !flags.generation
  demand(!composed || fresh, `${parsed.command} starts or exactly reuses an owned scratch service; use watch for an existing generation`)
  const service = fresh ? await (async () => {
    demand(flags.db, "self-start requires explicit --db")
    return serveScratch({ home: flags.home!, database: flags.db, packageDir: flags["package-dir"], directory: flags.directory && resolve(flags.directory),
      port: !flags.port || flags.port === "auto" ? "auto" : Number(flags.port), effects: injected })
  })() : undefined
  const run = async (): Promise<number | void> => {
    const handles = parsed.command === "instance-address" ? {} :
      { instanceId: flags.instance ?? service?.instanceId as string | undefined, generation: flags.generation ?? service?.generation as string | undefined }
    // --home (owned scratch), --service-file (any home), --port (diagnostics), otherwise the caller's own home. Never ensure.
    const base = flags.home ? await connectScratch(flags.home, directory ?? realpathSync.native(flags.home), handles, injected) :
      flags["service-file"] ? await Target.connect(flags["service-file"], directory ?? "", { ...handles, probes: injected?.probes, fetcher: injected?.fetcher }) :
      flags.port ? undefined : await ownTarget(process.env, { probes: injected?.probes, fetcher: injected?.fetcher })
    const owned = !!base?.address.home
    // A scratch home named explicitly keeps its exact-generation rule; the own-home default proved it by the running caller.
    if (owned && (flags.home || flags["service-file"]) && parsed.command !== "instance-address")
      demand(service || (flags.instance && flags.generation), "an Interlink-owned scratch home needs the exact --instance and --generation from its serve receipt or instance-address")
    if (base && !owned && (flags.instance || flags.generation)) console.error("note: --instance/--generation are not needed for a home's service and were ignored")
    const client = base?.client ?? new NativeClient(endpoint(`http://127.0.0.1:${flags.port}`).origin,
      process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD, directory ?? "")
    const info = flags.session ? await client.getSession(flags.session) : undefined // The server finds the session's project.
    demand(!info || !directory || await sameSessionDirectory(info.location.directory, directory), "--directory differs from the session's stored project; Interlink never moves a session")
    const place = info?.location.directory ?? directory ?? ""
    const target = base && place ? base.at(place) : base
    const reader = target?.client ?? client
    const observation = () => {
      if (!["instance-address", "status", "agents", "sessions", "info", "read", "inspect", "where", "busy"].includes(parsed.command) || reader.noLoad === undefined) return {}
      if (reader.noLoad === false) console.error(JSON.stringify({ noLoad: false,
        warning: "Legacy host: a marked observation was not acknowledged and may have loaded its project. No read was retried." }))
      return { noLoad: reader.noLoad }
    }
    const output = (value: unknown) => {
      const item = record(value)
      const reply = item?.assistant as Parameters<typeof text>[0]
      const evidence = observation()
      console.log(flags.json === "true" || !reply ? JSON.stringify(item ? { ...(service ? { service } : {}), ...item, ...evidence } : value, null, 2) :
        `${text(reply)}\n\n${JSON.stringify({ ...(service ? { service } : {}), ...item, ...evidence, assistant: undefined, ownReplyMessageId: reply.id }, null, 2)}`)
    }
    if (parsed.command === "instance-address") { demand(target, "instance-address needs a selected home"); output(target.address); return }
    if (parsed.command === "status") { output(target ? await describeService(target, flags.session ? { sessionID: flags.session, packageDir: flags["package-dir"] } : undefined) :
      { info: await client.info(), active: await client.active(), generationVerified: false }); return }
    if (parsed.command === "agents") { output(await reader.agents()); return }
    if (parsed.command === "sessions") {
      const page = await reader.sessions({ directory, limit: 200, ...(flags.cursor ? { cursor: flags.cursor } : { order: "desc" }), parentID: flags.parent })
      const active = page.data.length ? await reader.active(3000).catch(() => null) : null
      output({ ...page, data: page.data.map((info) => ({ ...info, ...sessionReadFields(info),
        activity: { state: active === null ? "unknown" : active[info.id] ? "running" : "idle",
          reason: active === null ? "status-unavailable" : "home-wide-running-set", scope: { endpoint: reader.url } } })) }); return
    }
    if (parsed.command === "where" || parsed.command === "busy") { demand(target, `${parsed.command} needs a selected home`)
      output(await querySession(target, flags.session!, { busy: parsed.command === "busy", message: flags.message })); return }
    if (parsed.command === "interrupt") {
      demand(target, "interrupt needs a selected home, never a diagnostic port")
      const receipt = await interruptHome(target, flags.session!)
      output(receipt); return ["refused", "unknown"].includes(receipt.outcome) ? 1 : undefined
    }
    if (info && ["info", "read", "inspect"].includes(parsed.command)) {
      if (parsed.command === "inspect") { // C5: bounded, evidence-qualified quiet-session classification; never collection/release authority.
        const result = await inspectSession(reader, { sessionID: info.id, directory: place, scanLimit: Number(flags["scan-messages"] ?? 50) })
        const evidence = observation()
        console.log(flags.json === "true" ? JSON.stringify({ ...result, ...evidence }, null, 2) : renderInspection(result)); return
      }
      if (parsed.command === "info") { output(info); return }
      const last = Number(flags.last ?? 50)
      demand(Number.isInteger(last) && last >= 1 && last <= 200, "raw read --last is 1..200; use --cursor or --since paging")
      const view = await rawRead(reader, info.id, { last, cursor: flags.cursor, ...(flags.since === undefined ? {} : { since: Number(flags.since) }),
        ...(flags.wait === undefined ? {} : { waitMs: wait * 1_000 }) })
      if (view.timedOut) console.error(`Timeout after ${wait}s waiting for a native idle close: a collection timeout, not a stall determination. Do not re-send; run inspect with these exact handles, then wait, watch or escalate.`)
      const evidence = observation()
      console.log(flags.json === "true" ? JSON.stringify({ label: "RAW NATIVE PROGRESS — not collection/release or quiet-session classification", info, ...view, ...evidence }, null, 2) :
        `${renderNativeProgress(view.rows, flags["text-only"] === "true")}\n${JSON.stringify({ order: view.order, cursor: view.cursor, nextSince: view.nextSince })}`)
      return
    }
    demand(target, "a v2 home is required: run inside your own v2 home, or name one with --service-file (owned scratch: --home)")
    if (parsed.command === "focus") {
      const root = await sessionRoot(target.client, info!)
      output({ ...await focusManaged(target.at(root.location.directory), root.id, { effects: watchEffects?.focus }), requestedSessionId: info!.id }); return
    }
    const delivery: Delivery = flags.steer ? "steer" : flags.queue ? "queue" : parsed.command === "task" ? "queue" : "steer" // A message steers; new work queues.
    demand(!["send", "task"].includes(parsed.command) || parsed.positional.join(" ").trim(), "message text required")
    const claimedSender = ["send", "task"].includes(parsed.command)
      ? await senderIdentity(process.env, { probes: injected?.probes, fetcher: injected?.fetcher }) : null
    const body = ["send", "task"].includes(parsed.command) ? senderMessage(parsed.positional.join(" "), claimedSender, flags.from) : ""
    const watch = async (sessionID: string) => { // The TUI shows permission asks only on a root view: a child's viewer opens its root.
      const root = await sessionRoot(target.client, await target.client.getSession(sessionID))
      const opened = await watchManaged(target.at(root.location.directory), { sessionID: root.id, packageDir: flags["package-dir"], terminal, plan, effects: watchEffects })
      return root.id === sessionID ? opened : { ...opened, requestedSessionId: sessionID, note: "opened the root session so the child's permission asks are visible" }
    }
    // CP-ocp-088: one create/send/collect path for every home; an owned scratch home differs only in its Target.
    const made = (session: Session) => ({ ...homeReceipt(target, session.id), directory: session.location.directory, ...(creation.speed ? { speed: creation.speed } : {}) })
    if (parsed.command === "watch" || composed) { // A composed serve --watch or launch-instance creates its session; neither posts a prompt.
      const created = composed && !flags.session ? await createHome(target, creation) : undefined
      const opened = await watch(created?.id ?? info!.id).catch((error: unknown) => {
        if (!created || error instanceof WatchError) throw error // A WatchError receipt already names the session.
        throw new RecordedWorkError({ ...made(created), warning: `session created; watch failed (${error instanceof Error ? error.message : "unknown"}); open it with watch --session` })
      })
      output({ ...(created ? { session: made(created) } : {}), watch: opened }); return
    }
    if (parsed.command === "create") { output(made(await createHome(target, creation))); return }
    if (parsed.command === "collect") {
      const ledger = flags.dependency ? await (async () => {
        const root = stateRoot(), directory = await target.ledgerDirectory(root)
        // The deprecated read is not a viewer-ledger fallback: the live Target above has already matched
        // the exact owned home, generation and public control namespace before it yields this directory.
        return target.address.home ? readBoundLedger(directory, target.address) : readLedger(directory, target.address)
      })().catch(() => undefined) : undefined
      const old = ledger && legacy(ledger, flags.dependency!)
      demand(!flags.dependency || old, "--dependency handles are retired: collect with --session S --message M from the send receipt")
      demand(!old || ((!flags.session || flags.session === old.sessionId) && (!directory || await sameSessionDirectory(directory, old.directory))), "--session/--directory disagree with the recorded dependency")
      if (old) console.error("note: --dependency is deprecated; use --session/--message")
      if (old?.kind === "session-create") { await selection(await target.client.getSession(old.sessionId), old.directory, old) // Read-only: no prompt, no record.
        output({ ...homeReceipt(target, old.sessionId), directory: old.directory, ...(old.speed ? { speed: old.speed } : {}), warning: "exact creation recovered; no prompt sent" }); return }
      const sessionID = old?.sessionId ?? flags.session, messageID = old?.messageId ?? flags.message
      demand(sessionID && messageID, "collect needs --session S --message M from the send receipt")
      output(await collectHome(target, sessionID, messageID, { waitMs: flags.wait === undefined ? 0 : wait * 1_000 })); return
    }
    if (parsed.command === "send" || parsed.command === "task") {
      if (plan && info) {
        const root = await sessionRoot(target.client, info)
        assertWatchArguments({ "stored root directory": root.location.directory, "service registration": target.address.registrationFile })
      }
      const created = parsed.command === "task" && !flags.session ? await createHome(target, creation) : undefined
      const sessionID = created?.id ?? info!.id, at = created ? target.at(created.location.directory) : target
      const done: { sent?: Record<string, unknown>; viewer?: Record<string, unknown> } = {}
      try {
        const viewer = done.viewer = plan ? await watch(sessionID).catch((error: unknown) => {
          if (!(error instanceof WatchError)) throw error // Preflight/target/argument refusals do not become a headless task.
          return { unavailable: error.message, receipt: error.receipt } // Preserve the daily post-preflight ACK-unknown receipt; open no substitute window.
        }) : undefined
        const sent = done.sent = await sendHome(at, sessionID, body, { ...requested, messageID: flags["message-id"], delivery, claimedSender })
        const sync = sent.admission === "accepted" && flags.async !== "true" && (parsed.command === "task" || flags.sync === "true")
        output({ ...sent, ...(sync ? await collectHome(at, sessionID, String(sent.messageId), { waitMs: wait * 1_000 }) : {}),
          ...(viewer ? { watch: viewer } : {}), ...(created && creation.speed ? { speed: creation.speed } : {}) })
        return sent.admission === "unknown" ? 1 : undefined
      } catch (error) {
        const watched = done.viewer ? { watch: done.viewer } : {} // A viewer is its own effect: its handle rides every later error.
        const posted = error instanceof RecordedWorkError ? error.receipt : done.sent // Once M was posted, recovery names M.
        const cause = error instanceof Error ? error.message : "unknown"
        if (!created) throw posted || done.viewer ? new RecordedWorkError(posted ? { ...posted, ...watched } : { ...homeReceipt(target, sessionID), ...watched, warning: `${cause}; the message was not sent` }) : error
        throw new RecordedWorkError(posted ? { ...posted, ...watched, warning: "session created and its task posted: check or collect this exact message; never send the task again under a new ID" }
          : { ...homeReceipt(target, created.id), ...watched, ...(error instanceof WatchError ? { watch: error.receipt } : {}),
            warning: `session created; its task was not posted (${cause}): send it to this session, never create another` })
      }
    }
    throw new Error("unknown v2 command; no legacy fallback")
  }
  return await run().catch((error: unknown) => {
    if (!service) throw error
    if (error instanceof RecordedWorkError) throw new RecordedWorkError({ ...error.receipt, service })
    throw new LifecycleError({ ...service, service, ...(error instanceof WatchError ? { watch: error.receipt } : {}), warning: "Owned service created/reused before follow-on failure; retain this exact service receipt. Inspect any SID/MID in this receipt before retrying; never create or resend under a new ID." })
  })
}
export async function main(args = process.argv.slice(2), injected?: Runtime, watchEffects?: WatchEffects): Promise<number | void> {
  try { return await runMain(args, injected, watchEffects) } catch (error) {
    if (args[0] !== "interrupt") throw error
    let session: string | undefined
    try { session = parseArgs(args).flags.session } catch {}
    console.log(JSON.stringify({ ...interruptReceipt(session), reason: error instanceof Error ? error.message : "interrupt refused" }, null, 2))
    return 1
  }
}
// A result whose admission is unknown prints its receipt (one JSON document) and exits 1: never read as success.
// With --json, a failure also prints its one JSON document on stdout; stderr keeps the human line or receipt.
if (import.meta.main) void main().then((code) => { if (code) process.exitCode = code }, (error: unknown) => {
  const message = error instanceof Error ? error.message : "v2 operation failed"
  const held = error instanceof RecordedWorkError || error instanceof LifecycleError || error instanceof WatchError ? error.receipt : undefined
  console.error(held ? JSON.stringify({ error: message, ...held }, null, 2) : `Error: ${message}`)
  if (process.argv.includes("--json")) console.log(JSON.stringify({ error: message, ...(held ?? {}) }, null, 2))
  process.exitCode = 1
})
