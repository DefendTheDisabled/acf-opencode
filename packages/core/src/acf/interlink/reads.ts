export * as InterlinkReads from "./reads.js"

import { and, desc, eq, isNotNull, or, sql } from "drizzle-orm"
import { Cause, DateTime, Effect, Option, RcMap } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Database } from "../../database/database.js"
import { Job } from "../../job.js"
import type { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Model } from "../../model.js"
import { AbsolutePath } from "../../schema.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin/service.js"
import { Project } from "../../project.js"
import { AttachedReturn } from "../../session/attached-return.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable, SessionPartTable } from "../../session/sql.js"
import { SessionStore } from "../../session/store.js"
import { Tool } from "../../tool.js"
import { ProfileAgent } from "../profiles/agent.js"
import { ProfileIdentity } from "../profiles/identity.js"
import { InterlinkConfig } from "./config.js"
import { InterlinkIdentity } from "./identity.js"
import { InterlinkText } from "./text.js"
import {
  Table,
  Refused,
  OPEN,
  type ID,
  type SessionID,
  type Row,
  type TaskView,
  type Counted,
  type View,
  type NativeCall,
  type Interface,
  type Retrying,
} from "./contract.js"
import type { InterlinkBase } from "./base.js"
import type { InterlinkRows } from "./rows.js"

// Identity, discovery and status reads: the sender (P-1), targets in their own Location (P-2/P-3), native
// subagent work and calls, session lists, and the `session_status` data. One of the AcfInterlink service's parts
// (CP-ocp-103); service.ts composes them.

/**
 * CP-ocp-102 C-3 (ISC 548): whether one of this agent's model rules can change `interlink`'s whole-tool availability,
 * an in-memory read of the definition. The tool is direct (`codemode: false`), so only its own action matters. Where
 * no agent's rules can, reachability and the model-switch watch (plugin.ts) stay native and read nothing more.
 */
export const modelRuled = (definition: Agent.Info) =>
  definition.roleProfiles === true && ProfileAgent.needsModelRules(definition, InterlinkText.action)

/** D-21's answer, with the selected model it was judged on when a model rule concerning Interlink applied. */
export interface Reach {
  readonly reachable: boolean
  readonly model?: Model.Ref
}

const decided = (reachable: boolean, model?: Model.Ref): Reach =>
  model === undefined ? { reachable } : { reachable, model }

export const make = (base: InterlinkBase.Part, rowPart: InterlinkRows.Part) =>
  Effect.gen(function* () {
    const database = base.database
    const db = base.db
    const store = base.store
    const execution = base.execution
    const instances = base.instances
    const projectService = base.projectService
    const jobs = base.jobs
    const locations = base.locations
    const state = base.state
    const row = rowPart.row
    const measure = rowPart.measure
    const measured = rowPart.measured
    /**
     * Whether the session's Location is built or booting, read without loading it: the same probe the global Instance
     * binding uses (`effect/app-node-builder.ts:16`), taken from the map this service holds, so it does not depend on
     * where the node is built. The Location-scoped binding has no `live` (`location-services.ts:87-92`).
     */
    const loaded = (session: SessionSchema.Info) =>
      RcMap.has(locations.rcMap, LocationServiceMap.canonical(session.location))

    /** CP-102 P-2 with the services it reads; a session or agent gone meanwhile keeps the stored facts. */
    const readIdentity = (session: SessionSchema.Info) =>
      ProfileIdentity.read(session.id).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(SessionStore.Service, store),
        Effect.catchTags({
          "Session.NotFoundError": () => Effect.succeed(InterlinkIdentity.stored(session)),
          "Session.AgentNotFoundError": () => Effect.succeed(InterlinkIdentity.stored(session)),
        }),
      )

    /** In a Location's context: whether its configuration turns Interlink on there (2.1, InterlinkConfig). */
    const onHere = Effect.serviceOption(Config.Service).pipe(
      Effect.flatMap((config) => (Option.isSome(config) ? config.value.entries() : Effect.succeed([]))),
      Effect.map((entries) => InterlinkConfig.read(entries).on),
    )

    /**
     * The session's own Location, loaded and with its plugins activated, its agent there (if it still resolves) and
     * whether Interlink is on there (2.1). A Location without configuration services reads as off.
     */
    const located = <A, E, R>(
      session: SessionSchema.Info,
      body: (agent: Agent.Info | undefined, on: boolean) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const on = yield* onHere
        return yield* body((yield* (yield* Agent.Service).select(session.agent)).info, on)
      }).pipe(
        instances.provide(session),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(session.id) })),
        ),
      )

    const identify: Interface["identify"] = Effect.fn("AcfInterlink.identify")(function* (session) {
      return yield* located(session, (agent, on) =>
        agent === undefined
          ? Effect.succeed({ identity: InterlinkIdentity.stored(session), missing: true, on })
          : // P-2 in the target's own settled Location (CP-102 `read`).
            Effect.map(readIdentity(session), (identity) => ({ identity, missing: false, on })),
      )
    })

    /** D-21's exact whole-tool check: whether `interlink` is wholly available under these rules. */
    const shows = (rules: Permission.Ruleset) =>
      Effect.gen(function* () {
        const snapshot = yield* (yield* Tool.Service).snapshot(rules)
        return snapshot.definitions.some((definition) => definition.name === InterlinkText.name)
      })

    /**
     * The rules `interlink`'s whole-tool availability is judged under for `model`: CP-102's central rule function
     * (`ProfileAgent.permissions`: native prefix, that model's rules, then the session's), the one the selected-model
     * tool snapshot and the call-time check both use; with no model, the native rules.
     */
    const turnRules = (definition: Agent.Info, model: Model.Ref | undefined, session?: Permission.Ruleset) =>
      model === undefined
        ? Permission.merge(definition.permissions, session ?? [])
        : ProfileAgent.permissions(definition, model, session)

    /**
     * An existing recipient's selected model, as P-2 reads it (`ProfileIdentity.read`): the session's model, else the
     * agent's native selection from the Location's own model catalog, which this activated scope must provide. A
     * selection, never a served model.
     */
    const selectedOf = Effect.fnUntraced(function* (session: SessionSchema.Info, definition: Agent.Info) {
      if (session.model !== undefined) return session.model
      const selected = yield* (yield* Agent.Service).select(session.agent)
      if (selected.profile) return selected.profile.model
      return yield* ProfileIdentity.selected(definition, yield* Model.Service)
    })

    /**
     * D-21 for an existing recipient, in its own (already loaded) Location. Once one of its agent's model rules
     * concerns Interlink (C-3), the answer is whole-tool availability under its selected model's rules, and `model`
     * names that model, so a close can say which model cannot use Interlink (OE-01, ISC 551 C3).
     */
    const reach = Effect.fn("AcfInterlink.reach")(function* (session: SessionSchema.Info) {
      return yield* located(session, (agent) =>
        Effect.gen(function* () {
          if (agent === undefined) return decided(false)
          if (!modelRuled(agent))
            return decided(yield* shows(Permission.merge(agent.permissions, session.permissions ?? [])))
          const model = yield* selectedOf(session, agent)
          return decided(yield* shows(turnRules(agent, model, session.permissions)), model)
        }),
      )
    })

    const reachable: Interface["reachable"] = Effect.fn("AcfInterlink.reachable")(function* (session) {
      return (yield* reach(session)).reachable
    })

    /**
     * The selected model a close names (ISC 551 C3), when the holder's agent has a model rule concerning Interlink;
     * undefined otherwise, so the native notice stays byte-identical. For a close another read already decided.
     */
    const ruledModel = Effect.fn("AcfInterlink.ruledModel")(function* (session: SessionSchema.Info) {
      // A known close needs no model name in an off/unruled Location. Inspect only its existing native context
      // before located can await activation or select an agent; never build a Location merely to decorate a notice.
      const context = yield* locations.contextEffectOption(LocationServiceMap.canonical(session.location))
      if (Option.isNone(context)) return undefined
      const ruled = yield* Effect.gen(function* () {
        if (!(yield* onHere)) return false
        return (yield* (yield* Agent.Service).list()).some(modelRuled)
      }).pipe(Effect.provideContext(context.value))
      if (!ruled) return undefined
      return yield* located(session, (agent) =>
        agent !== undefined && modelRuled(agent) ? selectedOf(session, agent) : Effect.succeed(undefined),
      )
    }, Effect.scoped)

    /**
     * The stored ID, except a successful declared pointer in its already loaded target scope. Missing, disabled and
     * unavailable IDs stay raw. Only an unset ID uses the native project default; never authorize an empty resource.
     */
    const agentOf: Interface["agentOf"] = Effect.fn("AcfInterlink.agentOf")(function* (session) {
      const id = session.agent
      if (id !== undefined) {
        if (id === "") return undefined
        const context = yield* locations
          .contextEffectOption(LocationServiceMap.canonical(session.location))
          .pipe(Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(Option.none())))
        if (Option.isNone(context)) return id
        return yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          if (!plugins.contextInventory?.().complete) return id
          const agent = yield* (yield* Agent.Service).get(id)
          return agent?.id ?? id
        }).pipe(Effect.provideContext(context.value))
      }
      return yield* located(session, (agent) => Effect.succeed(agent?.id)).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          return error instanceof ProfileAgent.ConfigurationError
            ? Effect.fail(new Refused({ message: error.message }))
            : Effect.failCause(cause)
        }),
      )
    }, Effect.scoped)

    /**
     * 2.1: whether a Location's configuration turns Interlink on, read without waiting on its plugins: the
     * configuration's in-memory entries (`config.ts:602-604`) in that Location's services. A Location that is not
     * loaded is built first. It is advisory, as OpenCode's own configuration switches are (maintainer, 2026-11-09): a send
     * already under way when the switch changes may finish.
     */
    const switchOf = Effect.fn("AcfInterlink.switchOf")(function* (where: Location.Ref, label: string) {
      return yield* onHere.pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical(where))),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(label) })),
        ),
      )
    })

    /** 2.1: whether Interlink is on in the session's own Location (loaded if it is not; its plugins are not awaited). */
    const on: Interface["on"] = Effect.fn("AcfInterlink.on")(function* (session) {
      return yield* switchOf(session.location, session.id)
    })

    const projectOf = (projectID: string) =>
      projectService.list({ archived: true }).pipe(Effect.map((list) => list.find((item) => item.id === projectID)))

    // P-1 (CP-102 `forCall`) at tool execute entry, before any ask or wait: the issuing assistant header, frozen. Labels
    // use the agent ID (C-6), so no Location is provided here for the agent's display name.
    const sender: Interface["sender"] = Effect.fn("AcfInterlink.sender")(function* (context) {
      return yield* ProfileIdentity.forCall(context).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(SessionStore.Service, store),
        Effect.catchTags({
          "Session.NotFoundError": () =>
            Effect.fail(new Refused({ message: InterlinkText.refusal.unknown(context.sessionID) })),
          "ProfileIdentity.EvidenceError": (error) =>
            Effect.fail(new Refused({ message: InterlinkText.refusal.evidence(error.message) })),
        }),
      )
    })

    const field = (value: unknown, key: string) => {
      if (typeof value !== "object" || value === null) return undefined
      const found = (value as Record<string, unknown>)[key]
      return typeof found === "string" ? found : undefined
    }

    const firstLine = (text: string | undefined) => text?.split("\n", 1)[0]?.slice(0, 200)

    type ToolPart = Extract<SessionMessage.Assistant["content"][number], { readonly type: "tool" }>

    /** One stored message's tool parts, read through the store so inline content and `session_part` rows agree. */
    const toolParts = Effect.fnUntraced(function* (messageID: SessionMessage.ID) {
      const found = yield* store.messageWithRefs(messageID)
      if (found === undefined || found.message.type !== "assistant") return undefined
      return {
        sessionID: found.sessionID,
        parts: found.message.content.filter((part): part is ToolPart => part.type === "tool"),
      }
    })

    /**
     * The running `subagent` calls of the session's current assistant message. A stored running part has its input
     * but no metadata (progress is ephemeral, `session-event.ts:556`), so a call names its child only by its input's
     * `sessionID` (a reused child); a new child names its creating call by its `subagent_call` marker
     * (`subagent.ts:211`). Keyed by both. One indexed read of the latest assistant row, then that message.
     */
    const runningCalls = Effect.fnUntraced(function* (sessionID: SessionID) {
      const calls = new Map<string, { callID: string; first?: string }>()
      const latest = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (latest === undefined) return calls
      const read = yield* toolParts(latest.id)
      for (const part of read?.parts ?? []) {
        if (part.name !== "subagent" || part.state.status !== "running") continue
        const first = firstLine(field(part.state.input, "prompt"))
        const call = { callID: part.id, ...(first === undefined ? {} : { first }) }
        calls.set(`call:${part.id}`, call)
        const child = field(part.state.input, "sessionID")
        if (child !== undefined) calls.set(`session:${child}`, call)
      }
      return calls
    })

    /** The child's creating call, from its durable `subagent_call` marker. */
    const creatingCall = (child: SessionSchema.Info | undefined) => {
      const metadata = child?.metadata as Record<string, unknown> | undefined
      return field(metadata?.subagent_call, "callID")
    }

    /**
     * CP-ocp-111 §2.4: a running `subagent` part is a synchronous call in progress (a background call's part completes
     * at once with its receipt), including one that joined a running generation. It names its child by its input's
     * `sessionID` or, for a new child, by the child's creating call.
     */
    const waiting: Interface["waiting"] = Effect.fnUntraced(function* (parent, sender) {
      const calls = yield* runningCalls(parent)
      if (calls.size === 0) return undefined
      const created = creatingCall(sender)
      if (calls.has(`session:${sender.id}`) || (created !== undefined && calls.has(`call:${created}`))) return "you"
      return "other"
    })

    /** CP-ocp-111 §2.3, the send bound (a sample; the wake rule is the protection). */
    const parentOpen: Interface["parentOpen"] = Effect.fnUntraced(function* (parent, sender) {
      const run = yield* jobs.get(parent)
      if (run?.type !== "subagent" || run.status !== "running") return false
      if ((yield* state.ordering.stopped(parent)) || (yield* execution.isStopping(parent))) return false
      if ((yield* jobs.get(sender))?.status !== "running") return false
      const background = (yield* jobs.runningBackground).some(
        (item) => item.kind === "subagent" && item.childSessionID === sender,
      )
      return !background || (yield* AttachedReturn.enabled(store, instances, parent))
    })

    const native: Interface["native"] = Effect.fn("AcfInterlink.native")(function* (sessionID, id) {
      // Candidate assistant rows of this session whose content holds a `subagent` part with that call or
      // notification ID, in either storage shape (`session_part` rows replace inline content), as
      // `SessionHistory.staleTools` filters (`history.ts:302–329`). This reads that session's assistant rows; it runs
      // only for an explicit `task` lookup. Rows JSON1 cannot read stay candidates and the decoder decides.
      const matches = (value: ReturnType<typeof sql>) => sql`(json_extract(${value}, '$.type') = 'tool'
        and json_extract(${value}, '$.name') = 'subagent'
        and (json_extract(${value}, '$.id') = ${id} or json_extract(${value}, '$.state.metadata.notificationID') = ${id}))`
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "assistant"),
            sql`case when exists (
              select 1 from ${SessionPartTable} where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
            ) then exists (
              select 1 from ${SessionPartTable}
              where ${SessionPartTable.message_id} = ${SessionMessageTable.id}
                and case when json_valid(${SessionPartTable.data}) then ${matches(sql`${SessionPartTable.data}`)} else 1 end
            ) else case when json_valid(${SessionMessageTable.data}) then exists (
              select 1 from json_each(${SessionMessageTable.data}, '$.content') as part
              where ${matches(sql`part.value`)}
            ) else 1 end end`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(20)
        .all()
        .pipe(Effect.orDie)
      const decoded = yield* SessionHistory.decodeMessageRowsWithRefs(db, rows).pipe(
        Effect.orElseSucceed(() => [] as SessionMessage.MediaInfo[]),
      )
      const found = decoded
        .flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === "subagent" ? [{ messageID: message.id, part }] : [],
              )
            : [],
        )
        .find(
          (item) =>
            item.part.id === id ||
            (item.part.state.status !== "streaming" && field(item.part.state.metadata, "notificationID") === id),
        )
      if (found === undefined) return undefined
      const part = found.part
      const input = part.state.status === "streaming" ? undefined : part.state.input
      const metadata = part.state.status === "streaming" ? undefined : part.state.metadata
      const prompt = field(input, "prompt")
      const description = field(input, "description")
      const agent = field(input, "agent")
      // A running foreground call has no metadata yet; a call that created its child is named by the child's marker.
      const child =
        field(metadata, "sessionID") ??
        field(input, "sessionID") ??
        (yield* store.childOf(sessionID, { messageID: found.messageID, callID: part.id }))
      const notificationID = field(metadata, "notificationID")
      return {
        callID: part.id,
        messageID: found.messageID,
        status: field(metadata, "status") ?? part.state.status,
        ...(prompt === undefined ? {} : { prompt }),
        ...(description === undefined ? {} : { description }),
        ...(agent === undefined ? {} : { agent }),
        ...(child === undefined ? {} : { childID: child }),
        ...(notificationID === undefined ? {} : { notificationID }),
        // `subagent.ts:239–242`: only a call without `sessionID` creates a child and prefixes the harness line.
        created: field(input, "sessionID") === undefined,
      } satisfies NativeCall
    })
    const work: Interface["work"] = Effect.fn("AcfInterlink.work")(function* (sessionID) {
      const calls = yield* runningCalls(sessionID)
      const running = yield* Effect.forEach(
        (yield* jobs.live).filter(
          (job) =>
            job.status === "running" && job.recovery.kind === "subagent" && job.recovery.parentSessionID === sessionID,
        ),
        (job) =>
          Effect.gen(function* () {
            const recovery = job.recovery as Extract<Job.Recovery, { kind: "subagent" }>
            const info = yield* jobs.get(job.id)
            const child = yield* store.get(recovery.childSessionID)
            const creating = creatingCall(child)
            const call =
              calls.get(`session:${recovery.childSessionID}`) ??
              (creating === undefined ? undefined : calls.get(`call:${creating}`))
            return {
              sessionID: recovery.childSessionID,
              agent: recovery.agent,
              description: recovery.description,
              ...(info === undefined ? {} : { started: info.started_at }),
              ...(child === undefined ? {} : { activity: DateTime.toEpochMillis(child.time.updated) }),
              ...(call === undefined ? {} : call),
              ...(info?.notificationID === undefined ? {} : { notificationID: info.notificationID }),
            }
          }),
      )
      const owed = (yield* AttachedReturn.owed(jobs, db, sessionID)).map((record) => ({
        kind: record.recovery.kind,
        label:
          record.recovery.kind === "subagent"
            ? `${record.recovery.agent} ${record.recovery.childSessionID}: ${record.recovery.description}`
            : record.recovery.kind === "shell"
              ? record.recovery.command
              : record.id,
      }))
      return { running, owed }
    })

    const runningSessions: Interface["running"] = Effect.fn("AcfInterlink.running")(function* () {
      const ids = yield* execution.active
      const found = yield* Effect.forEach([...ids], (id) => store.get(id))
      return found.filter((session) => session !== undefined)
    })

    const children: Interface["children"] = Effect.fn("AcfInterlink.children")(function* (sessionID, limit) {
      const active = yield* execution.active
      const running = (yield* runningSessions()).filter((session) => session.parentID === sessionID).length
      const rows = yield* store.list({ parentID: sessionID, limit: limit + running, order: "desc" })
      return rows.filter((session) => !active.has(session.id)).slice(0, limit)
    })

    const roots: Interface["roots"] = (input) =>
      store.list(
        input.project === undefined
          ? { parentID: null, limit: input.limit, order: "desc" }
          : { parentID: null, limit: input.limit, order: "desc", project: Project.ID.make(input.project) },
      )

    const catalog: Interface["catalog"] = Effect.fn("AcfInterlink.catalog")(function* (where, agentID, profile, raw) {
      return yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const agents = yield* Agent.Service
        const agent = yield* agents.get(agentID)
        const modelService = yield* Model.Service
        const models = yield* modelService.available()
        const available = new Set(models.map((model) => `${model.providerID}/${model.id}`))
        const on = yield* onHere
        if (agent === undefined) return { agent, on, reachable: false, available }
        // Native D-21 from the agent's view wherever no model rule concerns Interlink (C-3): the same input as before.
        const native = modelRuled(agent) ? undefined : yield* shows(agent.permissions)
        /** An unprofiled agent's raw model as `start` would use it: parsed, and served by this Location. */
        const rawModel = (input: string) =>
          Effect.try({ try: () => Model.Ref.parse(input), catch: () => undefined }).pipe(
            Effect.map((model) => (available.has(`${model.providerID}/${model.id}`) ? model : undefined)),
            Effect.orElseSucceed(() => undefined),
          )
        /**
         * C-3 (ISC 548): D-21 under exactly the model `start` creates the session with: a profiled agent's preflighted
         * selection; an unprofiled agent's raw model; with no raw model, the native selection the new session's first
         * turn resolves as P-2 does. A new session has no session rules. When that model cannot be known (a failed
         * preflight; a raw model that does not parse or is not served here), no substitute is judged (ISC 551 C4): it
         * answers true, not judged, so the precise refusal that already follows (the preflight problem or
         * `unavailableModel`) keeps its place and timing.
         */
        const reachableOn = (profiled: boolean, selection: Model.Ref | undefined) =>
          native !== undefined
            ? Effect.succeed(native)
            : Effect.gen(function* () {
                const model = profiled
                  ? selection
                  : raw !== undefined
                    ? yield* rawModel(raw)
                    : yield* ProfileIdentity.selected(agent, modelService)
                if (model === undefined && (profiled || raw !== undefined)) return true
                // The definition itself, not the view `get` renders on the agent's declared model. An incompatible
                // role-profile generation shows every agent a deny-all view, so nothing is reachable there, as before.
                const definition = yield* agents
                  .resolve(agentID, { unfiltered: true })
                  .pipe(
                    Effect.catchCause((cause) =>
                      Cause.squash(cause) instanceof ProfileAgent.ConfigurationError
                        ? Effect.succeed(undefined)
                        : Effect.failCause(cause),
                    ),
                  )
                return definition === undefined ? false : yield* shows(turnRules(definition, model))
              })
        // CP-102 P-3 in this (current, activated) Location: passive first, then the profile preflight when it applies.
        // The passive read never preflights, so its only failure is the agent vanishing meanwhile: unverified.
        const read: ProfileIdentity.Catalog = yield* ProfileIdentity.catalog(agentID).pipe(
          Effect.catch(() => Effect.succeed({ state: "unavailable", reason: "catalog-unavailable" } as const)),
        )
        const profiles = read.state === "ready" ? read.profiles : []
        if (profiles.length === 0 || (profile !== undefined && !profiles.some((item) => item.alias === profile)))
          return { agent, on, read, reachable: yield* reachableOn(profiles.length > 0, undefined), available }
        const preflight = yield* ProfileIdentity.catalog(agentID, {
          activate: true,
          ...(profile === undefined ? {} : { profile }),
        }).pipe(
          Effect.map((value) => ({ selection: value.state === "ready" ? value.selection : undefined })),
          Effect.catch((error) => Effect.succeed({ problem: preflightProblem(error) })),
        )
        const selection = "selection" in preflight ? preflight.selection : undefined
        return { agent, on, read, reachable: yield* reachableOn(true, selection), available, ...preflight }
      }).pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical(where))),
        Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
          Effect.fail(new Refused({ message: InterlinkText.refusal.unavailable(where.directory) })),
        ),
      )
    })

    const preflightProblem = (error: unknown) =>
      typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
        ? error.message
        : "the model could not be checked"

    const preflight: Interface["preflight"] = (directory) =>
      projectService
        .resolve(AbsolutePath.make(directory), { persist: false })
        .pipe(Effect.map((resolved) => resolved.id as string))

    const view = (row: Row): TaskView => ({
      id: row.id,
      state: row.state ?? OPEN,
      ...(row.reason === null ? {} : { reason: row.reason }),
      ...(row.sender_session === null ? {} : { caller: row.sender_session }),
      ...(row.sender_identity === null ? {} : { callerIdentity: row.sender_identity }),
      recipient: row.recipient_session,
      admitted: row.admitted,
      created: row.time_created,
      ...(row.time_closed === null ? {} : { closed: row.time_closed }),
      ...(row.payload?.description === undefined ? {} : { description: row.payload.description }),
      followups: row.followups,
    })

    const counted = Effect.fnUntraced(function* (where: ReturnType<typeof and>, limit: number) {
      if (!state.ready) return { items: [], total: 0 } satisfies Counted
      const items = yield* db
        .select()
        .from(Table)
        .where(where)
        .orderBy(desc(Table.time_created))
        .limit(limit)
        .all()
        .pipe(Effect.orDie)
      const totals = yield* db
        .select({ total: sql<number>`count(*)`, oldest: sql<number | null>`min(${Table.time_created})` })
        .from(Table)
        .where(where)
        .get()
        .pipe(Effect.orDie)
      return {
        items: items.map(view),
        total: totals?.total ?? 0,
        ...(totals?.oldest === null || totals?.oldest === undefined ? {} : { oldest: totals.oldest }),
      } satisfies Counted
    })

    const open = Effect.fn("AcfInterlink.view")(function* (
      sessionID: SessionID,
      options?: { readonly limit?: number },
    ) {
      const limit = options?.limit ?? 20
      return {
        sessionID,
        held: yield* counted(
          and(eq(Table.recipient_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")),
          limit,
        ),
        sent: yield* counted(
          and(eq(Table.sender_session, sessionID), eq(Table.state, OPEN), eq(Table.kind, "task")),
          limit,
        ),
      } satisfies View
    })

    const finished: Interface["finished"] = (sessionID, limit) =>
      state.ready
        ? db
            .select()
            .from(Table)
            .where(
              and(
                eq(Table.kind, "task"),
                isNotNull(Table.time_closed),
                or(eq(Table.recipient_session, sessionID), eq(Table.sender_session, sessionID)),
              ),
            )
            .orderBy(desc(Table.time_closed))
            .limit(limit)
            .all()
            .pipe(
              Effect.orDie,
              Effect.map((rows) => rows.map(view)),
            )
        : Effect.succeed([])

    const measurements: Interface["measurements"] = Effect.fn("AcfInterlink.measurements")(function* () {
      if (!state.ready) return []
      const rows = yield* db
        .select({
          id: Table.id,
          state: Table.state,
          reason: Table.reason,
          followups: Table.followups,
          ends: Table.ends,
          models: Table.models,
          created: Table.time_created,
          closed: Table.time_closed,
          recipient: Table.recipient_session,
          enqueued_seq: Table.enqueued_seq,
          read_seq: Table.read_seq,
        })
        .from(Table)
        .where(eq(Table.kind, "task"))
        .all()
        .pipe(Effect.orDie)
      const open = new Map<SessionID, (typeof rows)[number][]>()
      for (const item of rows) {
        if (item.state !== OPEN) continue
        const list = open.get(item.recipient)
        if (list === undefined) open.set(item.recipient, [item])
        else list.push(item)
      }
      const current = new Map<ID, ReturnType<typeof measure>>()
      for (const [recipient, tasks] of open)
        for (const [id, value] of yield* measured(recipient, tasks)) current.set(id, value)
      return rows.map((item) => ({
        state: item.state ?? OPEN,
        reason: item.reason,
        followups: item.followups,
        created: item.created,
        closed: item.closed,
        ...(current.get(item.id) ?? { ends: item.ends, models: item.models }),
      }))
    })

    /**
     * §2.7 "Exact text": the sender's body, byte-exact, from the first retained source of: the payload while unread,
     * the recipient's transcript message with that ID, the sender's own tool-call input. The first two hold the
     * harness label as their first line (`inputPayload`), which is not the sender's text and is cut.
     */
    const text: Interface["text"] = Effect.fnUntraced(function* (id: ID) {
      const current = yield* row(id)
      if (current === undefined) return undefined
      const body = (delivered: string) => delivered.slice(delivered.indexOf("\n") + 1)
      if (current.payload !== null) return body(current.payload.text)
      const stored = yield* store.message(id)
      if (stored !== undefined && stored.sessionID === current.recipient_session) {
        const message = stored.message
        if (message.type === "synthetic" || message.type === "user") return body(message.text)
      }
      if (current.sender_message === null || current.sender_call === null) return undefined
      const read = yield* toolParts(current.sender_message)
      if (read === undefined || read.sessionID !== current.sender_session) return undefined
      const part = read.parts.find((item) => item.id === current.sender_call && item.name === InterlinkText.name)
      if (part === undefined || part.state.status === "streaming") return undefined
      return field(part.state.input, "prompt")
    })

    // ---- §2.7 a recipient's provider trouble (ISC 517) -----------------------------------------------------------

    /** One stored `SessionError.Error`'s shown fields, by JSON path into the row's data. */
    const errorAt = (path: string) => ({
      type: sql<string | null>`json_extract(${SessionMessageTable.data}, ${`${path}.type`})`,
      message: sql<string | null>`json_extract(${SessionMessageTable.data}, ${`${path}.message`})`,
      status: sql<number | null>`json_extract(${SessionMessageTable.data}, ${`${path}.status`})`,
    })

    const errorOf = (found: { type: string | null; message: string | null; status: number | null }) =>
      found.type === null || found.message === null
        ? undefined
        : {
            type: found.type,
            message: found.message,
            ...(typeof found.status === "number" ? { status: found.status } : {}),
          }

    /**
     * The latest assistant row's `retry`, which native sets before each retry wait and clears when the turn moves on
     * or ends (`message-updater.ts:59-66, 425-433`). Read only while the session runs: an idle one is not waiting.
     */
    const retrying: Interface["retrying"] = Effect.fnUntraced(function* (sessionID) {
      if (!(yield* execution.isActive(sessionID))) return undefined
      const found = yield* db
        .select({
          attempt: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.retry.attempt')`,
          at: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.retry.at')`,
          ...errorAt("$.retry.error"),
        })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      const error = found === undefined ? undefined : errorOf(found)
      if (found === undefined || typeof found.attempt !== "number" || typeof found.at !== "number" || !error)
        return undefined
      return { attempt: found.attempt, at: found.at, error } satisfies Retrying
    })

    /** The error on the session's latest idle marker, when that turn's outcome was `failed` (`message-updater.ts:69-82`). */
    const failure: Interface["failure"] = Effect.fnUntraced(function* (sessionID) {
      const found = yield* db
        .select({
          outcome: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.outcome')`,
          ...errorAt("$.error"),
        })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "idle")))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      if (found?.outcome !== "failed") return undefined
      return errorOf(found) ?? { type: "unknown", message: "no error was recorded" }
    })

    return {
      retrying,
      failure,
      loaded,
      readIdentity,
      located,
      on,
      identify,
      reach,
      reachable,
      agentOf,
      ruledModel,
      projectOf,
      sender,
      field,
      firstLine,
      toolParts,
      runningCalls,
      creatingCall,
      waiting,
      parentOpen,
      native,
      work,
      runningSessions,
      children,
      roots,
      catalog,
      preflightProblem,
      preflight,
      view,
      counted,
      open,
      finished,
      measurements,
      text,
    }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
