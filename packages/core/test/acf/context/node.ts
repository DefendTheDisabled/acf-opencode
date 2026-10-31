import { fakeAdapter } from "./fake-adapter.js"
import { runContracts } from "./suite.js"
import { runControls } from "./controls.js"

const result = await runContracts(fakeAdapter())
const controls = await runControls()
console.log(JSON.stringify({ runtime: "Node/tsx or Bun", ...result, controls }, null, 2))
