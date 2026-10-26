import type {
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionMessageSynthetic,
  SessionMessageUser,
} from "@opencode/client/promise"

/**
 * Rows the v1 importer projects for a typed prompt, a command-only message, an interrupted assistant and a branch
 * closure record. This is a static copy: this package cannot depend on the importer, so the importer's own tests must
 * assert that its output for the same four v1 messages equals these rows (CP-ocp-080 completion report, seam S-1).
 */
export const closureSentence = "[Branch closure] Child ses_child finished; no work remains."

export const prompt: SessionMessageUser = {
  id: "msg_prompt",
  type: "user",
  text: "A real typed prompt",
  time: { created: 1 },
}

export const command: SessionMessageSynthetic = {
  id: "msg_command",
  type: "synthetic",
  text: "The following tool was executed by the user",
  description: "inspect",
  metadata: {
    v1_subtasks: {
      version: 1,
      parts: [{ prompt: "Inspect fixture", description: "Inspect only", agent: "worker", command: "inspect" }],
    },
  },
  time: { created: 2 },
}

export const interrupted: SessionMessageAssistant = {
  id: "msg_abort",
  type: "assistant",
  agent: "build",
  model: { providerID: "anthropic", id: "primary", variant: "max" },
  content: [],
  metadata: { v1_abort: "The operation was aborted." },
  finish: "stop",
  cost: 1,
  tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
  error: { type: "aborted", message: "Step interrupted" },
  time: { created: 3, completed: 4 },
}

export const closure: SessionMessageSynthetic = {
  id: "msg_closure",
  type: "synthetic",
  text: closureSentence,
  description: closureSentence,
  metadata: { "acf.branch_closure": { version: 1, subject_session_id: "ses_child", record_kind: "root" } },
  time: { created: 4 },
}

export const importedHistory: SessionMessageInfo[] = [prompt, command, interrupted, closure]
