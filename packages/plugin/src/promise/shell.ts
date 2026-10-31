import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Tool } from "@opencode/schema/tool"
import type { Hooks } from "./registration.js"

export interface ShellCreateBefore {
  command: string
  cwd: string
  timeout: number
  shell: string
  env: Record<string, string | undefined>
  /**
   * Who is creating the shell: the agent shell tool (`tool`) or the user's `!` shell (`session`). Absent for any
   * other caller, such as the HTTP shell route. A `session` source's `messageID` is the ID its message row will
   * receive; that row is written just after the shell starts, so it does not exist yet when this hook runs.
   */
  readonly source?:
    | {
        readonly type: "tool"
        readonly sessionID: Session.ID
        readonly messageID: SessionMessage.ID
        readonly callID: Tool.CallID
      }
    | {
        readonly type: "session"
        readonly sessionID: Session.ID
        readonly messageID: SessionMessage.ID
      }
}

export interface ShellHooks {
  readonly "create.before": ShellCreateBefore
}

export interface ShellDomain {
  readonly hook: Hooks<ShellHooks>
}
