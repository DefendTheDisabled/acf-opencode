import os from "node:os"
import path from "node:path"
import { selfCommand } from "../../src/util/process"

// Prints selfCommand() after leaving the start folder, as the TUI does when it changes to the project.
const mode = process.argv[2]
const extension = path.extname(process.execPath)
if (mode === "node") process.execPath = path.join(path.dirname(process.execPath), "node" + extension)
if (mode === "compiled") process.execPath = path.join(path.dirname(process.execPath), "opencode" + extension)
process.chdir(os.tmpdir())
console.log(JSON.stringify(selfCommand()))
