import type { SessionMessageInfo, SessionMessageUser } from "@opencode/client/promise"
import { MessageOrder } from "@opencode/client/message-order"

export function selectSessionUserMessages(messages: SessionMessageInfo[]) {
  return messages.filter((message): message is SessionMessageUser => message.type === "user")
}

/** ACF: cut in stored order before filtering. The revert boundary may name a non-user message. */
export function selectVisibleSessionUserMessages(messages: SessionMessageInfo[], revertMessageID?: string) {
  return selectSessionUserMessages(MessageOrder.before(messages, revertMessageID))
}
