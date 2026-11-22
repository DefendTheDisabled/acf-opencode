// CP-ocp-086: one home, one service; no cross-home search, routing, aliases or second registry.
import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { type Platform, Target, ownTarget } from "./target.ts"
import { type Fetcher, type NativeClient, type Session, ContractError, data, demand, mid, record, session, sid } from "./wire.ts"
import { samePath } from "./state.ts"
import { driverRecipe, linuxAttachRecipe, shellQuote } from "./source.ts"

// Native v2 sessions already carry selection; retain the model object rather than break existing JSON consumers.
export function sessionReadFields(info: Session) {
  const agent = typeof info.agent === "string" && info.agent ? info.agent : null
  return { agent, model: info.model ?? null, agentReason: agent ? null : "no-agent-in-session",
    modelReason: info.model ? null : "no-model-in-session" }
}
export async function sessionRoot(client: NativeClient, info: Session, chain: Session[] = []): Promise<Session> {
  const seen = new Set<string>()
  for (let current = info; seen.size < 32;) {
    demand(!seen.has(current.id), "native parent cycle")
    seen.add(current.id)
    chain.push(current)
    if (!current.parentID) return current
    current = await client.getSession(current.parentID)
  }
  throw new ContractError("native parent chain exceeds 32 session reads")
}
export async function subtreeBusy(client: Pick<NativeClient, "getSession">, sessionID: string,
  active: Record<string, unknown>, cache = new Map<string, Promise<Session>>()): Promise<number | null> {
  let count = 0
  for (const id of Object.keys(active)) {
    const seen = new Set<string>()
    let current: string | undefined = id, found = false
    try {
      for (; current && seen.size < 32;) {
        if (seen.has(current)) return null
        seen.add(current)
        if (current === sessionID) { found = true; current = undefined; break }
        if (!cache.has(current)) cache.set(current, client.getSession(current))
        current = (await cache.get(current)!).parentID
      }
      if (current) return null
      if (found) count++
    } catch { return null }
  }
  return count
}
export async function querySession(target: Target, sessionID: string, options: { busy?: boolean; message?: string; directory?: string } = {}) {
  demand(sid(sessionID) && (!options.message || mid(options.message)), "invalid session/message ID")
  const info = await target.client.getSession(sessionID)
  demand(!options.directory || samePath(info.location.directory, options.directory), "--directory differs from the native session location")
  const active = await target.client.active()
  const root = await sessionRoot(target.client, info)
  const result = { sessionId: sessionID, ...sessionReadFields(info), serviceFile: target.address.registrationFile, nativeID: target.address.nativeID,
    directory: info.location.directory, parentSessionId: info.parentID ?? null, rootSessionId: root.id,
    status: active[sessionID] ? "busy" : "idle", idleSince: null as number | null,
    messageState: "unknown" as "unknown" | "pending" | "delivered" | "acknowledged",
    acknowledgedBy: null as { id: string; type: "assistant" | "idle"; outcome?: string } | null }
  if (!options.busy) return result
  const subtree = await subtreeBusy(target.client, sessionID, active)
  Object.assign(result, { subtreeBusy: subtree })
  if (!active[sessionID]) {
    const latest = await target.client.messages(sessionID, { type: "idle", order: "desc", limit: 1 })
    demand(!latest.data.length || latest.data[0]?.type === "idle", "native idle filter returned another message type")
    result.idleSince = latest.data[0]?.time.created ?? null
  }
  if (!options.message) return result
  // Inbox precedes exact GET: promotion removes the former and creates the latter atomically.
  const pending = (await target.client.pending(sessionID)).find((row) => row.id === options.message)
  if (pending) {
    demand(pending.type === "user" || pending.type === "synthetic", "acknowledgment ID is not a user or synthetic input")
    return { ...result, messageState: "pending", pendingDelivery: pending.delivery }
  }
  const exact = await target.client.getMessage(sessionID, options.message)
  if (!exact) return result
  demand(exact.type === "user" || exact.type === "synthetic", "acknowledgment ID is not a delivered user or synthetic message")
  result.messageState = "delivered"
  const cursor = Buffer.from(JSON.stringify({ id: exact.id, order: "asc", direction: "next" })).toString("base64url")
  const following = await target.client.messages(sessionID, { cursor, limit: 200 })
  const witness = following.data.find((row) => row.type === "assistant" || row.type === "idle")
  if (witness?.type === "assistant" || witness?.type === "idle") {
    result.messageState = "acknowledged"
    result.acknowledgedBy = { id: witness.id, type: witness.type, ...(witness.type === "idle" ? { outcome: witness.outcome } : {}) }
  }
  // Stored order, not timestamps, request arrival, shell rows or delivery-mode echoes. 200 later passive rows end the scan.
  return { ...result, ...(!witness && following.data.length === 200 ? { witnessScanComplete: false } : {}) }
}
export async function describeService(target: Target, attach?: { sessionID: string; packageDir?: string }) {
  const [info, active, sessions] = await Promise.all([target.client.info(), target.client.active(),
    target.client.sessions({ limit: 200, order: "desc" }).catch(() => undefined)])
  const view = attach && (process.platform === "win32" ? {
    attachCommand: `${driverRecipe(target.launch)} watch --service-file ${shellQuote(target.address.registrationFile)}${target.address.home ?
      ` --instance ${shellQuote(target.address.instanceId)} --generation ${shellQuote(target.address.generation)}` : ""} --session ${shellQuote(attach.sessionID)} --terminal wt${attach.packageDir ?
      ` --package-dir ${shellQuote(attach.packageDir)}` : ""}`,
  } : process.platform === "linux" ? await (async () => {
    const root = await sessionRoot(target.client, await target.client.getSession(attach.sessionID))
    return { attachCommand: linuxAttachRecipe(root.location.directory, target.address.url, root.id, await target.viewerHints()), attachSessionId: root.id,
      attachRequirements: "Native, untracked view only. Use a separate isolated terminal, with this exact service's native authentication environment if required. Verify the source checkout and refresh status before attaching. Close your client before retiring the service; Interlink creates no viewer mark and cannot check that client for you." }
  })() : {})
  return { serviceFile: target.address.registrationFile, nativeID: target.address.nativeID, info, active,
    projects: sessions ? [...new Set(sessions.data.map((row) => row.location.directory))] : null,
    projectsComplete: !!sessions && sessions.data.length < 200,
    ...view,
    limits: "Projects are a bounded recent-session list, not a loaded-project inventory; activity is sampled." }
}
export class SenderIdentityError extends ContractError {}
const identityField = (value: unknown): value is string => typeof value === "string" && !!value && !/[\r\n«»]/.test(value)
export async function senderProject(directory: string): Promise<string> {
  const fallback = directory.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "default"
  const file = join(directory, ".state", "sams.db") // Existing SAMS metadata only; no initialization or writes.
  if (!existsSync(file)) return fallback
  try {
    const sqlite = await import("bun:sqlite")
    const db = new sqlite.Database(file, { readonly: true, create: false })
    try { return db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_name'").get()?.value || fallback }
    finally { db.close() }
  } catch { return fallback }
}
export async function senderIdentity(env: NodeJS.ProcessEnv = process.env, options: { probes?: Platform; fetcher?: Fetcher; signal?: AbortSignal } = {}): Promise<string | null> {
  const claimed = env.OPENCODE_SESSION_ID?.trim()
  const legacy = [env.ISC_SESSION?.trim(), env.ICM_SESSION_ID?.trim()]
  if (!claimed && legacy[0] && legacy[1] && legacy[0] !== legacy[1]) throw new SenderIdentityError("sender session conflict; nothing submitted")
  const known = claimed || legacy[0] || legacy[1]
  if (!known) return null
  if (!/^ses_[A-Za-z0-9]+$/.test(known)) throw new SenderIdentityError("invalid sender session; nothing submitted")
  let identity = `(unresolved sender ${known})`
  if (!claimed) return identity
  try {
    const timeout = AbortSignal.timeout(3_000)
    const target = await ownTarget(env, { ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout })
    const raw = record(data(await target.client.request("GET", `/api/session/${encodeURIComponent(claimed)}`)))
    if (raw?.id !== claimed) throw new SenderIdentityError("sender session mismatch; nothing submitted")
    const info = session(raw, claimed)
    if (!isAbsolute(info.location.directory)) return identity
    const project = await senderProject(info.location.directory)
    const rows = await target.client.messages(claimed, { limit: 50, order: "desc" }).catch(() => undefined)
    const assistant = rows?.data.find((row) => row.type === "assistant"), agent = info.agent ?? assistant?.agent
    if (!identityField(project) || !identityField(agent)) return identity
    identity = `${agent}@${project}:${claimed}`
    if (identityField(assistant?.model.id)) identity = `${agent}:${assistant.model.id.split("/").at(-1)}@${project}:${claimed}`
  } catch (error) { if (error instanceof SenderIdentityError) throw error }
  return identity
}
export function senderMessage(value: string, identity: string | null, label = ""): string {
  const display = label.replace(/[\r\n]+/g, " ").replaceAll("«", "‹").replaceAll("»", "›")
  return `«interlink message from ${identity ?? "(no session)"}»\n${display ? `Label (free text): ${display}\n` : ""}\n${value}`
}
