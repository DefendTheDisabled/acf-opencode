export * as InterlinkWindow from "./window.js"

import { Clock, Effect, Option } from "effect"
import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { SessionErrors } from "../../session/error.js"
import { Session } from "../../session.js"
import { InterlinkConfig } from "./config.js"
import { AcfInterlink } from "./service.js"

/** B5's home-global read. No Location middleware, cold activation, permission ask, write or new service. */
export const read = Effect.fn("InterlinkWindow.read")(function* (sessionID: Session.ID) {
  const open = yield* gate(sessionID)
  const root = open.root
  const empty: AcfInterlinkView.Info = { root: root.id, counts: {}, tasks: [] }
  if (!open.on) return empty
  const interlink = open.interlink
  const get = open.get

  // `view`'s default 20 is a session_status display limit, not a limit on which partners the window/count can show.
  const view = yield* interlink.view(root.id, { limit: Number.MAX_SAFE_INTEGER })
  const tasks = [...view.held.items, ...view.sent.items]
  const ids = [...new Set(tasks.flatMap((task) => [task.recipient, ...(task.caller ? [task.caller] : [])]))].filter(
    (id) => id !== root.id,
  )
  const peers = new Map(
    yield* Effect.forEach(ids, (id) => Effect.map(get(id), (value) => [id, value] as const), {
      concurrency: "unbounded",
    }),
  )
  const identities = new Map(
    yield* Effect.forEach(
      [...new Set(tasks.filter((task) => task.recipient !== root.id).map((task) => task.recipient))].flatMap(
        (id) => peers.get(id) ?? [],
      ),
      (value) => Effect.map(interlink.stored(value), (identity) => [value.id, identity] as const),
      { concurrency: "unbounded" },
    ),
  )
  const counts = Object.fromEntries([
    [root.id, { open: view.held.total }],
    ...(yield* Effect.forEach(ids, (id) =>
      Effect.map(interlink.view(id, { limit: 0 }), (value) => [id, { open: value.held.total }] as const),
    )),
  ])
  const now = yield* Clock.currentTimeMillis
  // ACF: CP-ocp-113 (CP 2.16): tasks with other services in their own list, only when there are any, so a home with
  // none keeps today's response exactly. Their other party is never in `counts` and never looked up here.
  const peerTasks = yield* interlink.remoteView(root.id)
  return {
    root: root.id,
    counts,
    tasks: tasks.map((task): AcfInterlinkView.Task => {
      const incoming = task.recipient === root.id
      const other = incoming ? (task.caller ?? task.callerIdentity?.sessionID) : task.recipient
      const identity = incoming ? task.callerIdentity : identities.get(task.recipient)
      const peer = other ? peers.get(other) : undefined
      return {
        id: task.id,
        state: "open",
        admitted: task.admitted,
        holder: task.recipient,
        ...(task.caller ? { sender: task.caller } : {}),
        ...(other
          ? {
              other: {
                sessionID: other,
                ...(peer ? { projectID: peer.projectID } : identity ? { projectID: identity.projectID } : {}),
                ...(identity ? { identity } : {}),
              },
            }
          : {}),
        created: task.created,
        age: Math.max(0, now - task.created),
      }
    }),
    ...(peerTasks.length === 0
      ? {}
      : { peerTasks: peerTasks.map((task) => ({ ...task, age: Math.max(0, now - task.created) })) }),
  } satisfies AcfInterlinkView.Info
}, Effect.scoped)

/**
 * B5's contact map behind the same root normalization and passive gate as `read`: every existing top-level session
 * the family root exchanged an admitted Interlink task, message or return with, including its display fields.
 * Window-only; one journal statement with native primary-key joins, never a Location or service read per contact.
 */
export const contacts = Effect.fn("InterlinkWindow.contacts")(function* (sessionID: Session.ID) {
  const open = yield* gate(sessionID, true)
  const root = open.root.id
  if (!open.on) return { root, contacts: [] } satisfies AcfInterlinkView.Contacts
  return {
    root,
    contacts: yield* open.interlink.contacts(root, { model: open.model }),
  } satisfies AcfInterlinkView.Contacts
}, Effect.scoped)

/**
 * The window's root normalization and passive gate. `on` is false when Interlink is disabled, the root's Location is
 * not built or booting, or its configuration turns Interlink off there. Runs in the caller's scope, which holds the
 * Location borrow until the read ends.
 */
const gate = Effect.fnUntraced(function* (sessionID: Session.ID, model = false) {
  const sessions = yield* Session.Service
  const get = (id: Session.ID) =>
    sessions.get(id).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
  const session = yield* get(sessionID)
  if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
  const seen = new Set<Session.ID>()
  const ancestor = (value: Session.Info): Effect.Effect<Session.Info> =>
    Effect.gen(function* () {
      if (!value.parentID || seen.has(value.parentID)) return value
      seen.add(value.id)
      const parent = yield* get(value.parentID)
      return parent ? yield* ancestor(parent) : value
    })
  const root = yield* ancestor(session)
  const interlink = yield* AcfInterlink.Service
  if (!interlink.enabled) return { root, interlink, get, on: false, model: false }
  const locations = yield* LocationServiceMap.Service
  // The native passive-borrow operation never constructs a cold Location. It may await an already-started boot.
  // A removed directory can fail an already-booting graph. Like a cold graph it supplies no readable setting here;
  // borrowing must not turn this metadata read into project activation. Cancellation is not caught.
  const context = yield* locations
    .contextEffectOption(LocationServiceMap.canonical(root.location))
    .pipe(Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(Option.none())))
  if (Option.isNone(context)) return { root, interlink, get, on: false, model: false }
  const flags = yield* Effect.gen(function* () {
    const config = yield* Config.Service
    const entries = yield* config.entries()
    // ACF: CP-ocp-117. Role features follow what the configuration declares; the native Agent generation publishes
    // that on every agent, so read it there, in this root's already-borrowed Location.
    // The unchanged open-task read does not request this display projection; OFF keeps the c72 wire shape/query.
    return {
      on: InterlinkConfig.read(entries).on,
      model: model ? (yield* (yield* Agent.Service).list()).some((agent) => agent.roleProfiles === true) : false,
    }
  }).pipe(Effect.provideContext(context.value))
  return { root, interlink, get, ...flags }
})
