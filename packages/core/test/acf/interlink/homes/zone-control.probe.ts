// CP-ocp-115: zone checks run outside the test runner, as the corpus controller does. `bun test` forces UTC in a way
// deleting TZ cannot restore, so the runner's own process is never switched. Prints JSON for zone-control.test.ts.
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { inZone, offsetNegatives, zoneControl } from "./collector-corpus"

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
const value = () => (typeof process.env.TZ === "string" ? process.env.TZ : null)
const winter = Date.UTC(2026, 10, 22, 21, 37)
const render = () => InterlinkText.notice.label("msg_fixture", winter)
const outcome = (run: () => unknown) => {
  try {
    return { ok: run() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

const before = { value: value(), zone: zone() }
const rendered = [...offsetNegatives, "UTC"].map((target) => inZone(target, () => ({ target, zone: zone() })))
const london = inZone("Europe/London", render)
const utc = inZone("UTC", render)
const control = {
  // London in November renders as UTC does: a UTC controller cannot discriminate, and that is recorded, not failed.
  equal: outcome(() => inZone("UTC", () => zoneControl("Europe/London", render, london))),
  differs: outcome(() => inZone("America/Chicago", () => zoneControl("UTC", render, utc))),
  wrongZone: outcome(() => zoneControl("UTC", render, inZone("America/Chicago", render))),
  fixedLookalike: outcome(() => zoneControl("UTC", render, inZone("Pacific/Kiritimati", render))),
  negativeText: outcome(() => inZone("UTC", () => {
    const result = zoneControl("Europe/London", render, london)
    return inZone(result.negative.zone, render) !== london
  })),
}
console.log(JSON.stringify({ before, rendered, control, after: { value: value(), zone: zone() } }))
