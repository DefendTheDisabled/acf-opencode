import type {
  JobInfo,
  JsonValue,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
  ShellInfo,
} from "@opencode/client/promise"
import { Option, Schema } from "effect"
import { createMemo, mapArray } from "solid-js"

// `started` is when the work began running: the latest call's run time, the child session's creation, or the shell's
// start.
type Subagent = {
  id: string
  type: "subagent"
  sessionID: string | undefined
  /** ACF: the parent call still waiting for this child. */
  partID?: string
  label: string
  agent?: string
  started: number
}

type Task = (Subagent & { sessionID: string }) | { id: string; type: "shell"; label: string; started: number }

type Script = { id: string; type: "script"; label: string; started: number }

// The turn's foreground work. A script blocks along with the shells it is running.
export type BlockingTask = {
  partID: string
  id?: string
  label?: string
  started: number
} & (
  | { type: "shell"; agent?: undefined }
  | { type: "execute"; agent?: undefined; commands: string[]; background: boolean }
  | { type: "subagent"; agent?: string }
)

const decodeString = Schema.decodeUnknownOption(Schema.String)
const decodeSubagentCall = Schema.decodeUnknownOption(
  Schema.Struct({ messageID: Schema.String, callID: Schema.String }),
)

// A script's calls stream through its execute call's metadata.
const decodeCall = Schema.decodeUnknownOption(
  Schema.Struct({
    tool: Schema.String,
    status: Schema.String,
    input: Schema.Struct({ command: Schema.String }),
  }),
)

// Tool input and metadata are open JSON, so a field of the wrong type reads as absent.
const text = (value: JsonValue | undefined) => Option.getOrUndefined(decodeString(value))

export function createSessionBackground(input: {
  sessionID: () => string | undefined
  messages: (id: string) => SessionMessageInfo[]
  sessions: () => SessionInfo[]
  status: (id: string) => "idle" | "running"
  shells: () => ShellInfo[]
  // Running background jobs in the session's tree.
  jobs?: () => readonly JobInfo[]
}) {
  // What each message adds to the history below. A message is read again only when it changes, so a history page that
  // lands, or a tool that updates, costs that page or that message and not the loaded transcript.
  const facts = mapArray(
    () => {
      const id = input.sessionID()

      return id ? input.messages(id) : []
    },
    (message) => createMemo(() => messageFacts(message)),
  )

  const history = createMemo(() => {
    // The latest call for each child names it; calls never decide whether it still runs.
    const calls = new Map<string, SubagentCall>()
    // A script moved to the background ends its execute call with the job's id; its first line names it.
    const scripts = new Map<string, string | undefined>()

    const assistant = facts().reduce<SessionMessageAssistant | undefined>((latest, read) => {
      const fact = read()

      if (!fact) return latest
      fact.scripts.forEach(([jobID, label]) => scripts.set(jobID, label))
      fact.calls.forEach(([sessionID, call]) => calls.set(sessionID, call))

      return fact.open ? fact.message : latest
    }, undefined)

    return {
      calls,
      scripts,
      messageID: assistant?.id,
      blocking:
        assistant?.content.flatMap((part): BlockingTask[] => {
          if (part.type !== "tool" || part.state.status !== "running") return []

          // ACF: a running subagent call can wait. Child liveness (or a returned running receipt) is a different fact.
          if (part.name === "subagent")
            return [
              {
                type: "subagent",
                partID: part.id,
                id: text(part.state.metadata.sessionID),
                label: text(part.state.input.description),
                agent: text(part.state.input.agent),
                started: part.time.ran ?? part.time.created,
              },
            ]

          // A script in the foreground blocks the turn, and so do the shells it is running.
          if (part.name === "execute")
            return [
              {
                type: "execute",
                partID: part.id,
                id: undefined,
                label: firstLine(text(part.state.input.code)),
                agent: undefined,
                started: part.time.ran ?? part.time.created,
                commands: executeShellCommands(part.state.metadata.toolCalls),
                // Only a script running as a job can move to the background.
                background: part.state.metadata.background === true,
              },
            ]

          if (part.name !== "shell") return []

          return [
            {
              type: "shell",
              partID: part.id,
              id: text(part.state.metadata.shellID),
              label: text(part.state.input.command),
              agent: undefined,
              started: part.time.ran ?? part.time.created,
            },
          ]
        }) ?? [],
    }
  })

  // A script that can't move still covers its shells, but isn't offered to move.
  const blocking = createMemo(() => history().blocking.filter((item) => item.type !== "execute" || item.background))

  // ACF: a blocking call supplies a provisional row before its child is known. Once known, session status and jobs
  // supply liveness, not call mode. A subagent job belongs to the child it runs.
  const subagents = createMemo(() => {
    const id = input.sessionID()

    if (!id) return []
    const current = history()
    const sessions = input.sessions()
    const parents = new Map(sessions.map((info) => [info.id, info.parentID]))

    const descends = (sessionID: string, ancestor: string) => {
      const seen = new Set<string>()
      let parentID = parents.get(sessionID)

      while (parentID && !seen.has(parentID)) {
        if (parentID === ancestor) return true
        seen.add(parentID)
        parentID = parents.get(parentID)
      }

      return false
    }

    const jobs = (input.jobs?.() ?? []).filter((job) => job.status === "running")
    const calls = current.blocking.filter((item) => item.type === "subagent")
    const exact = new Map(calls.flatMap((call) => (call.id ? [[call.id, call] as const] : [])))
    const children = oldestFirst(
      sessions.filter((info) => descends(info.id, id)),
      (info) => info.time.created,
    )

    // ACF: a newly listed direct child records its creating call before the tool publishes its session ID.
    // Use only that exact marker to suppress a duplicate, never a title or as the target of Open or Stop.
    const unnamed = new Map(calls.flatMap((call) => (call.id ? [] : [[call.partID, call] as const])))
    const tentative = new Map<string, (typeof calls)[number]>()
    if (unnamed.size > 0) {
      const marked = new Map<string, string | undefined>()

      for (const info of children) {
        if (info.parentID !== id || exact.has(info.id)) continue
        const marker = Option.getOrUndefined(decodeSubagentCall(info.metadata?.subagent_call))

        if (!marker || marker.messageID !== current.messageID || !unnamed.has(marker.callID)) continue
        // Matching markers on two direct children are ambiguous until the tool names one.
        marked.set(marker.callID, marked.has(marker.callID) ? undefined : info.id)
      }

      for (const [partID, childID] of marked) {
        const call = unnamed.get(partID)

        if (childID && call) tentative.set(childID, call)
      }
    }
    const matchedPartIDs = new Set<string>()
    const pendingRow = (call: (typeof calls)[number], sessionID?: string): Subagent => ({
      id: sessionID ?? call.partID,
      type: "subagent",
      sessionID,
      partID: call.partID,
      label: call.label ?? sessionID ?? call.partID,
      agent: call.agent,
      started: call.started,
    })

    // The latest call for a child names it; its own session or its tree's jobs decide whether it still runs. The
    // session list is most recently updated first, so its order would move a child each time its info is read again.
    const active = children.flatMap((info): Subagent[] => {
      if (
        input.status(info.id) !== "running" &&
        !jobs.some((job) => {
          const owner = job.kind === "subagent" ? job.childSessionID : job.sessionID
          return owner === info.id || descends(owner, info.id)
        })
      )
        return []

      const provisional = tentative.get(info.id)
      if (provisional) {
        matchedPartIDs.add(provisional.partID)
        return [pendingRow(provisional)]
      }

      const call = info.parentID === id ? exact.get(info.id) : undefined
      const latest = current.calls.get(info.id)

      return [
        {
          id: info.id,
          type: "subagent",
          sessionID: info.id,
          ...(call ? { partID: call.partID } : {}),
          label: call?.label ?? latest?.label ?? info.title ?? info.id,
          agent: call?.agent ?? latest?.agent,
          started: call?.started ?? latest?.started ?? info.time.created,
        },
      ]
    })

    const pending = calls.flatMap((call) => {
      if ((call.id && parents.get(call.id) === id) || matchedPartIDs.has(call.partID)) return []

      // A published ID can arrive before the session list. A loaded session outside the direct family is not a target.
      return [pendingRow(call, call.id && !parents.has(call.id) ? call.id : undefined)]
    })

    return [...pending, ...active.filter((item) => item.partID), ...active.filter((item) => !item.partID)]
  })

  // ACF: don't expose this session's blocking or pending calls as background work. Running descendants
  // are still counted when their own launch is not one of those calls.
  const tasks = createMemo((): Task[] => {
    const id = input.sessionID()

    if (!id) return []
    const current = history()

    // A shell whose call ended while it runs has a running job.
    const moved = new Set(
      (input.jobs?.() ?? []).flatMap((job) => (job.kind === "shell" && job.status === "running" ? [job.shellID] : [])),
    )

    const shells = oldestFirst(input.shells(), (shell) => shell.time.started).flatMap((shell) => {
      if (shell.status !== "running" || shell.metadata.sessionID !== id) return []

      if (
        current.blocking.some((item) =>
          item.type === "shell"
            ? item.id === shell.id || (!!item.label && shell.command === item.label)
            : // A script's shell names its execute call. A server that doesn't is matched by the calls the script lists.
              item.type === "execute" &&
              ((shell.metadata.callID === item.partID && !moved.has(shell.id)) ||
                (shell.time.started >= item.started && item.commands.includes(shell.command))),
        )
      )
        return []

      return [{ id: shell.id, type: "shell" as const, label: shell.command, started: shell.time.started }]
    })

    return [
      ...subagents().filter((item): item is Subagent & { sessionID: string } => !!item.sessionID && !item.partID),
      ...shells,
    ]
  })

  // The session's own scripts moved to the background, while their job runs. Every script runs as a job, so a
  // foreground one only counts once its execute call has ended with the job's id.
  const scripts = createMemo((): Script[] => {
    const id = input.sessionID()

    if (!id) return []
    const current = history()

    return oldestFirst(input.jobs?.() ?? [], (job) => job.time.started).flatMap((job) => {
      if (job.kind !== "codemode" || job.status !== "running" || job.sessionID !== id || !current.scripts.has(job.id))
        return []

      return [
        {
          id: job.id,
          type: "script" as const,
          label: current.scripts.get(job.id) ?? job.id,
          started: job.time.started,
        },
      ]
    })
  })

  return { blocking, subagents, tasks, scripts }
}

type SubagentCall = { label: string | undefined; agent: string | undefined; started: number }

// One message's part in the history: the subagents it called, the scripts it moved to the background, and whether it
// is still open. Later parts of a message come later in each list, as later messages do in the transcript.
function messageFacts(message: SessionMessageInfo) {
  if (message.type !== "assistant") return

  return {
    message,
    open: message.time.completed === undefined,
    scripts: message.content.flatMap((part): [string, string | undefined][] => {
      if (part.type !== "tool" || part.name !== "execute" || part.state.status !== "completed") return []
      const jobID = text(part.state.metadata?.jobID)

      return jobID ? [[jobID, firstLine(text(part.state.input.code))]] : []
    }),
    calls: message.content.flatMap((part): [string, SubagentCall][] => {
      if (part.type !== "tool" || part.name !== "subagent" || part.state.status === "streaming") return []
      const sessionID = text(part.state.metadata?.sessionID)

      if (!sessionID) return []

      return [
        [
          sessionID,
          {
            label: text(part.state.input.description),
            agent: text(part.state.input.agent),
            started: part.time.ran ?? part.time.created,
          },
        ],
      ]
    }),
  }
}

// A row keeps its place for as long as it is listed: work is ordered by when it was created, which never changes, and
// then by id, so two rows never trade places.
function oldestFirst<T extends { id: string }>(items: readonly T[], created: (item: T) => number) {
  return items.toSorted((a, b) => created(a) - created(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function firstLine(code: string | undefined) {
  return code
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
}

// The commands of the shells a running script has started and not finished.
function executeShellCommands(calls: JsonValue | undefined) {
  if (!Array.isArray(calls)) return []

  return calls.flatMap((call) =>
    Option.match(decodeCall(call), {
      onNone: () => [],
      onSome: (item) => (item.tool === "shell" && item.status === "running" ? [item.input.command] : []),
    }),
  )
}

// Applies the job.updated events that arrived while the list request was in flight on top of its response, which may
// predate them.
export function mergeJobList<T extends Pick<JobInfo, "id"> & { status: string }>(
  listed: readonly T[],
  updates: ReadonlyMap<string, T>,
) {
  const jobs = new Map(listed.map((job) => [job.id, job]))

  updates.forEach((info, id) => (info.status === "running" ? jobs.set(id, info) : jobs.delete(id)))

  return jobs
}
