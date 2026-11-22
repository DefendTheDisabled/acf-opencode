// CP-ocp-115: read actual fixture facts, not a second copy of K's state machine.
import { Database } from "bun:sqlite"
import path from "node:path"
import { type Home, request, until } from "./home"
import { beneath, canonical, object } from "./manifest"
import { fixtureAgent, fixtureModel, type Intent, type Side, type Tool, type scriptedModel } from "./model"

type Model = ReturnType<typeof scriptedModel>
type Call = {
  readonly session: string
  readonly message: string
  readonly call: string
  readonly output: string
  readonly metadata: unknown
}
type ToolTerminal =
  | (Call & { readonly state: "completed" })
  | (Omit<Call, "metadata"> & { readonly state: "error" })
type Item = {
  readonly id: string
  readonly delivery: string
  readonly peer_service: string
  readonly peer_session: string | null
  readonly task_state: string | null
  readonly return_id: string | null
}

export function requireFact(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

// Only an already-created home's canonical named file. No broad search, writes, or open connection between probes.
async function rows<T>(home: Home, sql: string, ...args: (string | number)[]) {
  requireFact(beneath(home.roots.home, home.roots.database), "Fixture database path escaped its home")
  const database = new Database(await canonical(home.roots.database, "file"), {
    readonly: true,
    create: false,
    strict: true,
  })
  try {
    const statement = database.query<T, (string | number)[]>(sql)
    try {
      return statement.all(...args)
    } finally {
      statement.finalize()
    }
  } finally {
    database.close(true)
  }
}

function post(home: Home, endpoint: `/${string}`, payload?: unknown, directory?: string) {
  return request(
    home,
    endpoint,
    {
      method: "POST",
      ...(payload === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
      signal: AbortSignal.timeout(30_000),
    },
    directory,
  ).then((response) => {
    if (!response.ok) throw new Error(`Fixture native request ${response.status} at ${endpoint}`)
    return response
  })
}

export async function startedInProject(home: Home, existing: string, started: string) {
  const locations = await rows<{ id: string; project_id: string; directory: string }>(
    home,
    "SELECT id, project_id, directory FROM session_v2 WHERE id IN (?, ?)",
    existing,
    started,
  )
  requireFact(
    locations.length === 2 &&
      locations[0].project_id === locations[1].project_id &&
      locations.every(
        ({ directory }) => path.isAbsolute(directory) && path.relative(home.roots.project, directory) === "",
      ),
    "Receiver's persistent native sessions do not share the exact prepared project",
  )
}

export async function firstTurn(home: Home, started: string, title: string, reply: string) {
  await until(
    async () => {
      const row = (await rows<{ title: string }>(home, "SELECT title FROM session_v2 WHERE id = ?", started))[0]
      return row?.title === title ? row : undefined
    },
    4_000,
    "persisted title of the started fixture session",
  )
  const assistants = await rows<{ data: string }>(
    home,
    "SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq",
    started,
  )
  requireFact(successfulReply(assistants[0], reply), "The new session did not persist its successful first native reply")
}

function successfulReply(row: { data: string } | undefined, reply: string) {
  const message = row && object(JSON.parse(row.data))
  return (
    message &&
    message.error === undefined &&
    Array.isArray(message.content) &&
    message.content.map(object).some((part) => part.type === "text" && part.text === reply)
  )
}

export async function nativeNotice(
  home: Home,
  recipient: string,
  task: string,
  cue: string | ((text: string) => boolean),
  reply?: string,
) {
  const records = await rows<{ seq: number; time: number; text: string | null }>(
    home,
    `SELECT seq, time_created AS time, json_extract(data, '$.text') AS text FROM session_message
     WHERE session_id = ? AND type = 'synthetic'
       AND json_extract(data, '$.metadata.acf.interlink.kind') = 'notice'
       AND json_extract(data, '$.metadata.acf.interlink.task') = ?`,
    recipient,
    task,
  )
  const exact = records.filter(({ text }) => text !== null && (typeof cue === "string" ? text.includes(cue) : cue(text)))
  requireFact(exact.length === 1, "The sweep's active notice does not tie to the exact session and task")
  const { seq, time } = exact[0]
  if (reply !== undefined) {
    const [assistant] = await rows<{ data: string }>(
      home,
      `SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq > ? ORDER BY seq LIMIT 1`,
      recipient,
      seq,
    )
    requireFact(successfulReply(assistant, reply), "The sender did not persist its successful notice reply")
  }
  return { seq, time }
}

export async function session(home: Home, label: string, mode: "normal" | "project-off" = "normal") {
  const directory = mode === "normal" ? home.roots.project : home.offProject
  requireFact(directory, "Project configuration control wasn't prepared for this home")
  const response = object(
    await (
      await post(
        home,
        "/api/session",
        {
          title: label,
          location: { directory },
          agent: fixtureAgent,
          model: fixtureModel,
        },
        directory,
      )
    ).json(),
  )
  const info = object(response.data)
  requireFact(typeof info.id === "string" && /^ses_[A-Za-z0-9_-]+$/.test(info.id), "Native session ID missing")
  return info.id
}

export function prompt(home: Home, session: string, text: string, directory?: string) {
  // One admission attempt. Never use a new message ID to compensate for an ambiguous request.
  return post(home, `/api/session/${session}/prompt`, { text, resume: true }, directory)
}

export function idle(home: Home, session: string, directory?: string) {
  return post(home, `/api/experimental/session/${session}/wait`, undefined, directory).then(() => undefined)
}

export function seen(model: Model, label: string, within = 20_000) {
  return until(async () => model.observations().find((encoded) => encoded.label === label), within, label)
}

export function response(
  model: Model,
  side: Side,
  label: string,
  text: string,
  options?: Pick<Intent, "hold" | "expectRemoteField" | "expectInterlink">,
) {
  model.enqueue(side, { label, cue: { role: "user", text }, reply: { text: "Fixture reply" }, ...options })
}

export async function tool(
  home: Home,
  side: Side,
  session: string,
  model: Model,
  label: string,
  name: Tool,
  args: unknown,
  remoteField?: boolean,
  cancelOutcome?: { readonly task: string; readonly text: string },
): Promise<Call> {
  armTool(model, side, label, { role: "user", text: label }, { tool: name, args }, { remoteField, cancelOutcome })
  await prompt(home, session, label)
  const result = await settleTool(home, session, model, label, name)
  requireFact(result.state === "completed", "Scripted invocation did not complete as the real tool")
  return result
}

export function armTool(
  model: Model,
  side: Side,
  label: string,
  cue: Intent["cue"],
  reply: Extract<Intent["reply"], { readonly tool: Tool }>,
  options?: { remoteField?: boolean; cancelOutcome?: { readonly task: string; readonly text: string } },
) {
  model.enqueue(
    side,
    {
      label,
      cue,
      reply,
      expectRemoteField: options?.remoteField,
    },
    {
      label: `${label}-Complete`,
      cue: options?.cancelOutcome
        ? { role: "cancel-outcome", after: label, ...options.cancelOutcome }
        : { role: "tool", after: label },
      reply: { text: "Fixture completed" },
    },
  )
}

/** A planned refusal is terminal evidence too, but never supplies success metadata. */
export async function settleTool(home: Home, session: string, model: Model, label: string, name: Tool): Promise<ToolTerminal> {
  const started = await seen(model, label)
  await seen(model, `${label}-Complete`)
  await idle(home, session)
  const call = `FixtureCall${started.call}`
  // Fresh messages store their content inline. Native history prefers split parts on a migrated message.
  const matches = await rows<{ message_id: string; data: string }>(
    home,
    `SELECT message_id, data FROM session_part WHERE session_id = ? AND type = 'tool' AND call_id = ?
     UNION ALL
     SELECT m.id, p.value FROM session_message m JOIN json_each(m.data, '$.content') p
     WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(p.value, '$.type') = 'tool'
       AND json_extract(p.value, '$.id') = ?
       AND NOT EXISTS (SELECT 1 FROM session_part s WHERE s.message_id = m.id)`,
    session,
    call,
    session,
    call,
  )
  requireFact(matches.length === 1, "No unique persisted native tool part for the scripted call")
  const part = object(JSON.parse(matches[0].data))
  const state = object(part.state)
  requireFact(part.name === name, "Persisted native tool is not the named invocation")
  const identity = { session, call, message: matches[0].message_id }
  const terminal = toolOutput(state)
  return { ...identity, ...terminal }
}

export function toolOutput(state: Record<string, unknown>) {
  if (state.status === "error") {
    const message = object(state.error).message
    requireFact(typeof message === "string" && message.length > 0, "No persisted native tool refusal text")
    return { state: "error" as const, output: message }
  }
  requireFact(
    state.status === "completed" && Array.isArray(state.content),
    "Scripted invocation did not complete as the real tool",
  )
  const output = state.content
    .map(object)
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
  requireFact(output !== "", "No persisted native tool output text")
  return { state: "completed" as const, output, metadata: state.metadata }
}

export function launchMetadata(raw: unknown, expected: { id: string; peer_service: string }) {
  requireFact(raw, "No persisted CP-ocp-113 tool-success metadata")
  const { kind, id, task, service, delivery, ...other } = object(raw)
  requireFact(
    kind === "task" &&
      id === expected.id &&
      task === id &&
      service === expected.peer_service &&
      typeof delivery === "string" &&
      ["owed", "uncertain", "accepted", "refused", "withdrawn", "expired", "ended"].includes(delivery) &&
      !Object.hasOwn(other, "recipient"),
    "Persisted remote launch metadata does not match the actual task and peer service",
  )
  // A later durable outbox state corroborates identity; these values are from the completed tool part itself.
  return { kind, id, task, service, delivery }
}

export async function item(home: Home, call: Call, kind: "task" | "message" | "start") {
  return until(
    async () => {
      const found = await rows<Item>(
        home,
        `SELECT id, delivery, peer_service, peer_session, task_state, return_id
      FROM _acf_interlink_out WHERE local_session = ? AND local_message = ? AND local_call = ? AND kind = ?`,
        call.session,
        call.message,
        call.call,
        kind,
      )
      requireFact(found.length < 2, "The native call produced more than one outbox record")
      const row = found[0]
      if (row && ["refused", "withdrawn", "ended", "expired"].includes(row.delivery))
        throw new Error("Remote item reached a non-accepting final state")
      return row?.delivery === "accepted" ? row : undefined
    },
    35_000,
    `accepted ${kind} outbox item`,
  )
}

export async function cancellation(caller: Home, receiver: Home, call: Call, task: Item, sourceService: string) {
  // K keys cancel on (task, notice_key), not on the tool call triple used for task/message/start.
  return until(
    async () => {
      const sent = (
        await rows<{ id: string; delivery: string }>(
          caller,
          `SELECT id, delivery FROM _acf_interlink_out
       WHERE kind = 'cancel' AND notice_key = 'cancel' AND task = ? AND local_session = ? AND peer_service = ?`,
          task.id,
          call.session,
          task.peer_service,
        )
      )[0]
      if (sent?.delivery !== "accepted") return
      const accepted = (
        await rows<{ decision: string }>(
          receiver,
          "SELECT decision FROM _acf_interlink_in WHERE id = ? AND peer_service = ? AND kind = 'cancel'",
          sent.id,
          sourceService,
        )
      )[0]
      const target = (
        await rows<{ state: string | null; read_seq: number | null }>(
          receiver,
          "SELECT state, read_seq FROM _acf_interlink WHERE id = ? AND peer_service = ?",
          task.id,
          sourceService,
        )
      )[0]
      requireFact(
        accepted?.decision === "accepted" && target?.state === "cancelled" && target.read_seq === null,
        "Cancel was not accepted by the right receiver with the target still unread",
      )
      return sent
    },
    35_000,
    "accepted cancellation tied to the exact task",
  )
}

export async function received(
  home: Home,
  id: string,
  from: { service: string; session: string },
  options: { expected?: string; created?: boolean; unread?: boolean } = {},
) {
  return until(
    async () => {
      const proof = (
        await rows<{
          sender_session: string | null
          peer_session: string
          recipient_session: string
          created: number
          admitted: string
          decision: string
          read_seq: number | null
          channel: string | null
          attested: string | null
        }>(
          home,
          `SELECT r.sender_session, r.peer_session, r.recipient_session, r.created, r.admitted, r.read_seq, i.decision,
              json_extract(m.data, '$.metadata.acf.origin.channel') AS channel,
              json_extract(m.data, '$.metadata.acf.origin.attested.service') AS attested
       FROM _acf_interlink r JOIN _acf_interlink_in i ON i.id = r.id AND i.peer_service = r.peer_service
       LEFT JOIN session_message m ON m.id = r.id AND m.session_id = r.recipient_session
       WHERE r.id = ? AND r.peer_service = ?`,
          id,
          from.service,
        )
      )[0]
      if (!proof) return
      requireFact(
        proof.sender_session === null &&
          proof.peer_session === from.session &&
          proof.decision === "accepted" &&
          (options.expected === undefined || proof.recipient_session === options.expected) &&
          proof.created === Number(options.created ?? false),
        "Receipt or durable peer attribution differs from the expected home/session",
      )
      if (options.unread) requireFact(proof.read_seq === null, "Queued cancel fixture was read before cancellation")
      else if (proof.channel !== "interlink-peer" || proof.attested !== from.service || proof.admitted !== "read")
        return
      return proof
    },
    30_000,
    "durable peer receipt and native input",
  )
}

export async function terminalTask(home: Home, task: Item, want: "returned" | "cancelled") {
  return until(
    async () => {
      const result = (
        await rows<{ task_state: string | null; return_id: string | null }>(
          home,
          "SELECT task_state, return_id FROM _acf_interlink_out WHERE id = ?",
          task.id,
        )
      )[0]
      if (result?.task_state !== want) return
      return result
    },
    30_000,
    `native terminal task ${want}`,
  )
}

export async function sameService(home: Home, call: Call, holder: string) {
  const matches = await rows<{ id: string; sender_session: string; recipient_session: string; admitted: string }>(
    home,
    `SELECT id, sender_session, recipient_session, admitted FROM _acf_interlink
     WHERE sender_session = ? AND sender_message = ? AND sender_call = ? AND kind = 'message'`,
    call.session,
    call.message,
    call.call,
  )
  requireFact(
    matches.length === 1 && matches[0].recipient_session === holder && matches[0].admitted === "read",
    "Same-service send did not create the expected native read row",
  )
  const peerTable = await rows<{ name: string }>(
    home,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = '_acf_interlink_out'",
  )
  requireFact(peerTable.length === 0, "Never-enrolled control unexpectedly has a peer outbox")
  return matches[0].id
}
