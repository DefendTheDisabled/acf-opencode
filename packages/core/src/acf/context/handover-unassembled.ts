export * as ContextHandover from "./handover-unassembled.js"

import { Effect } from "effect"
import type { Handover } from "./ownership.js"

/** P2-1 slice composition only. Part 2 assembly replaces this dependency with the real handover service. */
export const unassembled: Handover = () => Effect.succeed("deferred")
