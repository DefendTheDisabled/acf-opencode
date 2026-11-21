// Preloaded by bunfig.toml for `bun test`: hooks here run once, after every test file.
import { afterAll } from "bun:test"
import { removeRun } from "./helpers.ts"

afterAll(() => removeRun())
