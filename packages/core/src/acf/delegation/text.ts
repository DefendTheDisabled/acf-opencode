export * as DelegationText from "./text.js"

// ACF delegation governance (CP-ocp-055 §7): the model-visible text of the adapted `subagent` tool.
// v1 source: task.txt (CP-agd-018 wording), registry.ts describeTask (CP-ocp-034), task.ts refusals.

// With experimental.subagent_attached_return (CP-ocp-066 C-1): notes 2 and 3 as v1 shipped them, then the maintainer's Async
// Task Protocol (v1 tool/task-protocol.ts) reworded in v2's vocabulary only (DD-3), before the catalog.
const NOTE_2 =
  "2. Once you have delegated work to an agent, do not duplicate that work yourself unless otherwise warranted. Continue with non-overlapping tasks, or wait for the result. If the subagent tool returns a running receipt, the result will be automatically delivered when ready."
const NOTE_3 =
  "3. When the agent is done, it will return a single message back to you for each answer it completes. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result. The output includes a sessionID you can reuse later to continue the same subagent session."

/** The status line the protocol promises (CP-ocp-066 C-1). Under allow, the delegation plugin adds it request-only
 * to each primary request; under refuse (the ACF default, CP-ocp-108) the runner stores it once per attachment epoch. */
export const STATUS = "[attached async subagents: 0]"

export const protocol = [
  "**Async Subagent Protocol**",
  "",
  "Usage:",
  "",
  "`async: true` starts the agent asynchronously; the subagent tool produces a running receipt without waiting for the agent's A2A return. When `async` is omitted, the subagent tool waits for the A2A return.",
  "",
  "A prompt sent with a running subagent's `sessionID` joins that subagent's conversation as a supplemental prompt. It is registered and queued for admission immediately. Once admitted, the model incorporates it at the next history reload; if the turn has already ended, it starts a new one.",
  "",
  "Because async subagent results and errors are delivered automatically, sleeping, polling for progress, or requesting status is unnecessary.",
  "",
  "Continue with non-overlapping tasks, or yield/wait for the result.",
  "",
  "Returning to Caller:",
  "",
  "A called-agent cannot A2A-return to its caller-agent while any async subagent attached to that subagent invocation remains outstanding.",
  "While attached async subagents remain, a turn-end response is a yield and does not return to caller.",
  "",
  `After a subagent invocation has had attached async subagents and none remain attached, the system will report to the subagent invocation's agent \`${STATUS}\`. When no attached subagents remain, a called-agent's next turn-end response is relayed as the A2A-return to its caller-agent.`,
  "",
  "The A2A-return must be a complete, self-contained answer to the caller's task, based on the task, relevant results and context, and the agent(s) reasoning.",
].join("\n")

/** Running receipts by the kind the tool records (CP-ocp-066 C-1; v1 ASYNC_STARTED, ASYNC_UPDATED, TASK_UPDATED). */
export const receipt = {
  started: "The subagent is running asynchronously. Follow the Async Subagent Protocol.",
  released: "The call was released while running and now runs asynchronously. Follow the Async Subagent Protocol.",
  "joined-async":
    "Supplemental prompt registered for the running async subagent and queued for admission. Follow the Async Subagent Protocol.",
  "joined-sync":
    "Supplemental prompt registered for the running subagent and queued for admission. The subagent session remains addressable by sessionID.",
} as const

/** A running receipt in the subagent tool's result envelope, which carries the sessionID (v1 `<task id state>`). */
export const running = (sessionID: string, text: string) =>
  `<subagent sessionID="${sessionID}" state="running">\n${text}\n</subagent>`

export type ToolResult = { readonly output?: unknown; readonly content?: unknown; readonly metadata?: unknown }

/**
 * A running result rewritten as ACF's receipt for the kind the tool recorded in its metadata; any other result
 * unchanged. The structured output keeps its sessionID and running status; the model reads the enveloped receipt.
 */
export function withReceipt<A extends ToolResult>(result: A): A {
  const metadata = isRecord(result.metadata) ? result.metadata : undefined
  if (metadata?.status !== "running" || typeof metadata.sessionID !== "string") return result
  const kind = metadata.receipt
  const text =
    typeof kind === "string" && Object.hasOwn(receipt, kind) ? receipt[kind as keyof typeof receipt] : receipt.started
  return {
    ...result,
    output: isRecord(result.output) ? { ...result.output, output: text } : result.output,
    content: running(metadata.sessionID, text),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const description = [
  "Launch a new agent to handle complex, multistep tasks autonomously.",
  "",
  "When using the subagent tool, you must specify an agent parameter to select which agent type to use.",
  "",
  "When NOT to use the subagent tool:",
  "- If you want to read a specific file path, use the read or glob tool instead of the subagent tool, to find the match more quickly",
  '- If you are searching for a specific class definition like "class Foo", use the grep tool instead, to find the match more quickly',
  "- If you are searching for code within a specific file or set of 2-3 files, use the read tool instead of the subagent tool, to find the match more quickly",
  "- If no available agent is a good fit for the task, use other tools directly",
  "",
  "",
  "Usage notes:",
  "1. Launch multiple agents concurrently whenever possible, to maximize performance; to do that, use a single message with multiple tool uses",
  "2. Once you have delegated work to an agent, do not duplicate that work yourself unless otherwise warranted. Continue with non-overlapping tasks, or wait for the result. If the subagent tool returns a running result, the result will be automatically delivered when ready.",
  "3. When the agent is done, its final response is returned to you. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result. The output includes a sessionID you can reuse later to continue the same subagent session.",
  "4. Each agent invocation starts with a fresh context unless you provide sessionID to resume the same session (which continues with its previous messages and tool outputs). When starting fresh, your prompt should contain a highly detailed task description for the agent to perform autonomously and you should specify exactly what information the agent should return back to you in its A2A return.",
  "5. Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, web fetches, etc.), since it is not aware of the user's intent. Tell it how to verify its work if possible (e.g., relevant test commands).",
  "6. If the agent description mentions that it should be used proactively, then you should try your best to use it without the user having to ask for it first. Use your judgement.",
  "7. Use async only for independent work that can run while you continue elsewhere.",
].join("\n")

export const fallbackDescription = "This subagent should only be called when explicitly requested."

export interface CatalogEntry {
  readonly id: string
  readonly description?: string
  readonly profiles?: ReadonlyArray<{ readonly alias: string; readonly modelID: string }>
  readonly modelID?: string
}

/** The description; with the attached-return switch, v1's notes 2 and 3 and the protocol (CP-ocp-066 C-1). */
export function describe(attached: boolean) {
  if (!attached) return description
  const notes = description.split("\n").map((line) => (line.startsWith("2. ") ? NOTE_2 : line.startsWith("3. ") ? NOTE_3 : line))
  return [...notes, "", protocol].join("\n")
}

/** The description followed by the catalog of targets the caller may use, sorted by agent ID. */
export function withCatalog(entries: ReadonlyArray<CatalogEntry>, attached = false) {
  if (entries.length === 0) return describe(attached)
  return [
    describe(attached),
    "",
    "Available agent types and the tools they have access to:",
    "Set `model_profile` only for a target whose entry below includes `model_profile aliases:`; omit it for all other targets.",
    ...entries.map((entry) =>
      [
        `- ${entry.id}: ${entry.description ?? fallbackDescription}`,
        entry.profiles?.length
          ? `  model_profile aliases: ${entry.profiles
              .map((profile, index) => {
                const alias = `${profile.alias}${index === 0 ? " (default)" : ""}`
                return profile.alias === profile.modelID ? alias : `${alias} → ${profile.modelID}`
              })
              .join(", ")}`
          : `  model: ${entry.modelID ?? "the caller's model"}`,
      ].join("\n"),
    ),
  ].join("\n")
}

export const field = {
  agent:
    "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead. For a target that lists `model_profile aliases:`, pass a listed alias through `model_profile` instead.",
  model:
    'NEVER set this unless the user explicitly asks for a particular model or variant. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first. Refused for a target whose entry lists `model_profile aliases:`; use `model_profile` for those targets.',
  sessionID:
    "Continue a previous subagent session. If sessionID names a session this caller owns, a running subagent takes your prompt as a supplemental prompt in the same conversation, and a finished one resumes in a new turn. A sessionID that is not your own direct child is rejected.",
  async:
    "Start the agent asynchronously; the subagent tool produces a running receipt without waiting for the agent's A2A return.",
  model_profile:
    "Optional target-owned model profile alias. Use an exact alias listed under `model_profile aliases` for the selected `agent`; matching is case-sensitive and aliases are not trimmed or normalized. For a new subagent, omit this field to use that target's first/default alias; omit it for a target with no listed aliases. For a resumed subagent (`sessionID`), omit this field to continue as it is: on its current profile as currently configured. Name an alias, including its current one, to run it on that profile from this turn on; this is refused while it is running, and for an alias on a different provider.",
} as const

const list = (aliases: ReadonlyArray<string>) => aliases.join(", ")

export const refusal = {
  background:
    "`background` is not accepted. Use `async: true` for asynchronous execution; omit it or use `async: false` for synchronous execution.",
  // With no listed aliases (the target's list was removed under a running recorded child), the remedy is omitted.
  rawModel: (agent: string, aliases: ReadonlyArray<string>) =>
    `Target "${agent}" uses model profiles; the model parameter is not accepted for it.${aliases.length === 0 ? "" : ` Use model_profile with one of: ${list(aliases)}.`}`,
  unprofiled: (agent: string) => `Target "${agent}" has no model profiles; omit model_profile for it.`,
  // v1 task.ts profileAliases: the caller's text is JSON-quoted and the first (default) alias is marked.
  invalidAlias: (alias: string, agent: string, aliases: ReadonlyArray<string>) =>
    `Invalid model_profile ${JSON.stringify(alias)} for target "${agent}". Valid aliases: ${list(aliases.map((item, index) => (index === 0 ? `${item} (default)` : item)))}.`,
  unavailable: (agent: string, alias: string) =>
    `Target "${agent}" model profile "${alias}" is unavailable. Ask an operator to verify its model and variant configuration, or select another listed alias.`,
  running: (sessionID: string) =>
    `Subagent "${sessionID}" is still running, so its model profile cannot change now. Omit model_profile to add this prompt to its current turn, or name it again after the subagent finishes.`,
  drift: (agent: string, alias: string) =>
    `Cannot resume subagent for target "${agent}": the Session model no longer matches profile alias "${alias}". Name model_profile to select a profile again, or start a new subagent.`,
  removed: (agent: string, alias: string, aliases: ReadonlyArray<string>) =>
    `Cannot resume subagent for target "${agent}": its profile alias "${alias}" is no longer listed. Name one of: ${list(aliases)}, or start a new subagent.`,
  removedNoProvider: (agent: string, alias: string) =>
    `Cannot resume subagent for target "${agent}": its profile alias "${alias}" is no longer listed, and no listed alias uses this subagent's provider. Start a new subagent.`,
  providerNamed: (agent: string, alias: string) =>
    `Cannot resume subagent for target "${agent}" with model_profile "${alias}": it uses a different provider from this subagent's current model. Start a new subagent for that profile.`,
  providerOmitted: (agent: string, alias: string) =>
    `Cannot resume subagent for target "${agent}": its profile alias "${alias}" now uses a different provider from this subagent's current model. Name another alias on the same provider, or start a new subagent.`,
  unrecorded: (agent: string, aliases: ReadonlyArray<string>) =>
    `Cannot resume subagent for target "${agent}": its model profile is not recorded. Name one of: ${list(aliases)}, or start a new subagent.`,
  invalidRecord: (agent: string) =>
    `Cannot resume subagent for target "${agent}": its stored model profile is invalid. Start a new subagent.`,
  target: (sessionID: string, agent: string) =>
    `Cannot resume session: "${sessionID}" belongs to a different target agent. Start a new subagent for "${agent}".`,
  budgetZero: (agent: string) =>
    `Caller "${agent}" has task_budget set to 0 (nested delegation explicitly disabled). Omit task_budget for unlimited, or set it > 0 to cap fan-out per turn.`,
  budgetExhausted: (used: number, budget: number) =>
    `Task budget exhausted (${used}/${budget} delegations this turn). Return control to your caller now. To continue delegating, the caller can resume you — your task_budget resets each turn you're re-prompted.`,
  turn: "Cannot enforce task_budget: the current subagent call is not linked to a user prompt or subagent result in the caller session.",
} as const
