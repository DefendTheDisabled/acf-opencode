import { contactMapFixture } from "./interlink-contacts"

export { interlinkIDs } from "./interlink-window"

/** The same synthetic input module is used by candidate and exact-N native-terminal captures. */
export function interlinkWindowFixture(on = true) {
  return contactMapFixture({ on, inactive: 4 })
}
