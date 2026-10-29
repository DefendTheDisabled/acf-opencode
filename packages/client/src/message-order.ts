export * as MessageOrder from "./message-order.js"

/**
 * The history before `boundary`, in the order given, which is the server's stored order. Message IDs do not follow
 * it: an imported history holds neighbours whose IDs disagree with it, and a steer admitted before an assistant step
 * is delivered after that step. A cutoff is therefore a position, never an ID comparison. A boundary the history does
 * not hold yields nothing rather than a guess, so a caller must have that message loaded before it cuts.
 */
export function before<Message extends { readonly id: string }>(messages: Message[], boundary?: string) {
  if (!boundary) return messages
  const index = messages.findIndex((message) => message.id === boundary)
  return index === -1 ? [] : messages.slice(0, index)
}
