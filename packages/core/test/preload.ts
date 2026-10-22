import { containTemp } from "./tmp-root"

// The runner already isolated its child's temp; direct bun test still needs containment.
if (!process.env.OPENCODE_TEST_HOME) await containTemp()

process.env.OPENCODE_DB = ":memory:"
process.env.NPM_CONFIG_AUDIT = "false"
