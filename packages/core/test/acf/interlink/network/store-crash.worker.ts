// ACF: CP-ocp-114 (owned stopped-writer crash cuts, fixture keys only).
import { writeSync } from "node:fs"
import { isAbsolute } from "node:path"
import { addEnd, publish, revoke, storeFixture } from "./store.fixtures.js"

const cut = process.argv[2],
  root = process.argv[3]
if (!root || !isAbsolute(root) || !["after-read", "before-replace", "after-replace"].includes(cut))
  throw new Error("The crash worker requires a named cut and explicit owned root")
let armed = false
let manifest = ""
const f = await storeFixture(root, {
  cut: (name) => {
    if (!armed || name !== cut) return
    writeSync(1, `N02_CUT ${manifest}\n`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0) // Deliberate owned-process crash barrier, not a production wait.
  },
})
try {
  const end = revoke(f, f.b)
  const next = addEnd(f, end)
  manifest = JSON.stringify({
    vault: f.vault.path,
    home: f.pathsA.home,
    oldGeneration: f.registry.generation,
    newGeneration: next.generation,
    endRecordID: end.id,
  })
  armed = true
  publish(f, next)
  throw new Error("The owned writer missed its crash cut")
} finally {
  f.vault.close()
}
