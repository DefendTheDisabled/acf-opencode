export * as V1History from "./v1-history.js"

import { Schema } from "effect"
import { Model } from "@opencode/schema/model"
import { V1Migration } from "../../src/database/v1-migration.js"
import { SessionMessage } from "../../src/session/message.js"
import { SessionSchema } from "../../src/session/schema.js"
import { Project } from "../../src/project.js"

export const primary = Schema.decodeUnknownSync(Model.Ref)({ providerID: "anthropic", id: "primary", variant: "max" })
export const fallback = Schema.decodeUnknownSync(Model.Ref)({ providerID: "anthropic", id: "fallback", variant: "max" })
export const session = (
  overrides: Partial<V1Migration.TransformInput["session"]> = {},
): V1Migration.TransformInput["session"] => ({
  id: SessionSchema.ID.make("ses_fixture"),
  project_id: Project.ID.global,
  workspace_id: null,
  parent_id: null,
  fork_session_id: null,
  fork_boundary: null,
  slug: "fixture",
  directory: "/fixture",
  path: null,
  title: "Synthetic v1 fixture",
  version: "1",
  share_url: null,
  summary_additions: null,
  summary_deletions: null,
  summary_files: null,
  summary_diffs: null,
  metadata: null,
  cost: 0,
  tokens_input: 0,
  tokens_output: 0,
  tokens_reasoning: 0,
  tokens_cache_read: 0,
  tokens_cache_write: 0,
  revert: null,
  permission: null,
  agent: null,
  model: null,
  time_created: 1,
  time_updated: 100,
  time_busy: null,
  time_idle: null,
  time_viewed: null,
  idle_outcome: null,
  time_compacting: null,
  time_archived: null,
  time_suspended: null,
  resume_attempts: 0,
  ...overrides,
})
export const user = (id: string, time: number, overrides: Record<string, unknown> = {}): V1Migration.SourceMessage => ({
  id,
  session_id: "ses_fixture",
  time_created: time,
  time_updated: time,
  data: JSON.stringify({
    role: "user",
    time: { created: time },
    agent: "build",
    model: { providerID: primary.providerID, modelID: primary.id, variant: primary.variant },
    ...overrides,
  }),
})
export const assistant = (
  id: string,
  time: number,
  overrides: Record<string, unknown> = {},
): V1Migration.SourceMessage => ({
  id,
  session_id: "ses_fixture",
  time_created: time,
  time_updated: time + 1,
  data: JSON.stringify({
    role: "assistant",
    parentID: "msg_prompt",
    time: { created: time, completed: time + 1 },
    agent: "build",
    mode: "build",
    modelID: primary.id,
    providerID: primary.providerID,
    variant: primary.variant,
    path: { cwd: "/fixture", root: "/fixture" },
    cost: 1,
    tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
    finish: "stop",
    ...overrides,
  }),
})
export const part = (id: string, messageID: string, data: Record<string, unknown>): V1Migration.SourcePart => ({
  id: id.startsWith("prt_") ? id : `prt_${id}`,
  message_id: messageID,
  session_id: "ses_fixture",
  time_created: 1,
  time_updated: 2,
  data: JSON.stringify(data),
})
export function transform(
  messages: V1Migration.SourceMessage[],
  parts: V1Migration.SourcePart[],
  info = session(),
  worktree?: string,
) {
  const result = V1Migration.transformSession({ session: info, messages, parts, worktree })
  const decoded = result.messages.map((row) =>
    Schema.decodeUnknownSync(SessionMessage.Info)({ id: row.id, type: row.type, ...row.data }),
  )
  return { ...result, decoded }
}

/** Actual importer outputs for node-side client tests, never production client imports. */
export function clients() {
  const closure = "[Branch closure] Child ses_child finished; no work remains."
  const messages = [
    user("msg_prompt", 1),
    user("msg_command", 2),
    assistant("msg_abort", 3, {
      error: { name: "MessageAbortedError", data: { message: "The operation was aborted." } },
    }),
    user("msg_closure", 4),
  ]
  const parts = [
    part("p_prompt", "msg_prompt", { type: "text", text: "A real typed prompt" }),
    part("p_command", "msg_command", {
      type: "subtask",
      prompt: "Inspect fixture",
      description: "Inspect only",
      agent: "worker",
      command: "inspect",
    }),
    part("p_closure", "msg_closure", {
      type: "text",
      synthetic: true,
      text: closure,
      metadata: { "acf.branch_closure": { version: 1, subject_session_id: "ses_child", record_kind: "root" } },
    }),
  ]
  return { ...transform(messages, parts), closure }
}
