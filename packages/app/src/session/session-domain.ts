import type { SessionMessageInfo, SessionMessageUser } from "@opencode/client/promise"
import { MessageOrder } from "@opencode/client/message-order"

export function selectSessionUserMessages(messages: SessionMessageInfo[]) {
  return messages.filter((message): message is SessionMessageUser => message.type === "user")
}

/** The user messages before the revert boundary. The boundary may be any message, so it is found in the whole history. */
export function selectVisibleSessionUserMessages(messages: SessionMessageInfo[], revertMessageID?: string) {
  return selectSessionUserMessages(MessageOrder.before(messages, revertMessageID))
}
