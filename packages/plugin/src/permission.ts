import { Agent } from "@opencode/schema/agent"
import { Permission } from "@opencode/schema/permission"
import { Schema } from "effect"

export const AssertInput = Schema.Struct({
  sessionID: Permission.Request.fields.sessionID,
  agent: Agent.ID.pipe(Schema.optional),
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  /**
   * Human-readable details of what the user is approving. When the action has no built-in prompt,
   * the ACF terminal UI shows them as plain text (no markdown): a `reason` key first, then
   * operation/action, target/target_table/resource/path, expected_rows/expected_count/max_rows and
   * query/sql/command, then other keys in insertion order. Control and invisible characters are shown
   * escaped; each value is capped at 2,000 characters and 12 lines. Use plain keys and values.
   */
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
})
export interface AssertInput extends Schema.Schema.Type<typeof AssertInput> {}
