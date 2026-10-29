import { expect, test } from "bun:test"
import { MessageOrder } from "../src/message-order"

const history = (...ids: string[]) => ids.map((id) => ({ id }))
const ids = (messages: { id: string }[]) => messages.map((message) => message.id)

test("cuts at the boundary's place in the given order, whatever the IDs say", () => {
  const messages = history("msg_c", "msg_a", "msg_b")

  expect(MessageOrder.before(messages)).toBe(messages)
  expect(ids(MessageOrder.before(messages, "msg_a"))).toEqual(["msg_c"])
  expect(ids(MessageOrder.before(messages, "msg_b"))).toEqual(["msg_c", "msg_a"])
  expect(ids(MessageOrder.before(messages, "msg_c"))).toEqual([])
})

test("holds for fork copies, imported derived rows and January short IDs", () => {
  const fork = "msg_19bf1e55cceb4054s964pm"
  const copies = [
    "msg_0a1b2c3d4e5fAbCdEfGhIjKlMn_3",
    "msg_0a1b2c3d4e5fAbCdEfGhIjKlMn_1",
    "msg_0a1b2c3d4e5fAbCdEfGhIjKlMn_2",
  ]
  const messages = history(fork, ...copies)

  // The copies run 3, 1, 2 here; a sequence comparison would put the boundary's neighbours on the wrong side.
  expect(ids(MessageOrder.before(messages, copies[1]))).toEqual([fork, copies[0]])
})

test("yields nothing for a boundary the history does not hold", () => {
  const messages = history("msg_b", "msg_c")

  expect(MessageOrder.before(messages, "msg_a")).toEqual([])
  expect(MessageOrder.before(messages, "msg_z")).toEqual([])
  expect(MessageOrder.before([], "msg_a")).toEqual([])
})
