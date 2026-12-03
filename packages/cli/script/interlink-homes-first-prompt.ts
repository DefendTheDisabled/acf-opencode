// CP-ocp-115: S74's ordinary project hook is enabled only by the matching owned fixture child.
import { setTimeout as sleep } from "node:timers/promises"
import { fixtureClock, type ClockStamp } from "./interlink-homes-controls"

const bridgeName = "cp115.fixture.s74-first-prompt"
const bridge = Symbol.for(bridgeName)
export const s74PromptDelay = 20_000
export const s74PluginName = "fixture-first-prompt.ts"
export const s74PluginSource = `export default {
  id: "cp115-fixture-first-prompt",
  async setup(ctx) {
    const hook = globalThis[Symbol.for(${JSON.stringify(bridgeName)})]
    if (typeof hook === "function") await ctx.session.hook("prompt", hook)
  },
}
`

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function firstTaskPrompt(value: unknown) {
  const event = record(value)
  if (!event) return
  const relation = record(record(record(event.metadata)?.acf)?.interlink)
  if (relation?.kind !== "task" || relation.task !== event.messageID) return
  const text = record(event.prompt)?.text
  const { messageID: item, sessionID: session } = event
  if (typeof item !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(item) ||
    typeof session !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(session) || typeof text !== "string")
    throw new Error("S74 hook did not receive native first-prompt identity and text")
  return { item, session, text }
}

export type FirstTaskPromptEvent = NonNullable<ReturnType<typeof firstTaskPrompt>> & ClockStamp & {
  readonly type: "s74-first-prompt"
  readonly phase: "entered" | "elapsed"
}

/** Actual delay in Core's ordinary project prompt hook. Never changes the event's prompt or origin. */
export function installS74Prompt(ms: number, send: (event: FirstTaskPromptEvent) => void) {
  // oxlint-disable-next-line no-restricted-globals -- The fixture hook is a Symbol.for-keyed property of globalThis, which has no typed slot.
  if (ms !== s74PromptDelay || Reflect.has(globalThis, bridge)) throw new Error("Unexpected S74 prompt delay")
  // oxlint-disable-next-line no-restricted-globals -- Installs the same Symbol.for-keyed fixture hook on globalThis.
  Reflect.set(globalThis, bridge, async (event: unknown) => {
    const first = firstTaskPrompt(event)
    if (!first) return
    const start = fixtureClock()
    send({ type: "s74-first-prompt", phase: "entered", ...first, ...start })
    // The fixture callback must not keep the native service alive after shutdown.
    await sleep(ms, undefined, { ref: false })
    const remaining = ms - (fixtureClock().mono - start.mono)
    if (remaining > 0) await sleep(remaining, undefined, { ref: false })
    send({ type: "s74-first-prompt", phase: "elapsed", ...first, ...fixtureClock() })
  })
  // oxlint-disable-next-line no-restricted-globals -- Removes the same Symbol.for-keyed fixture hook from globalThis.
  return () => Reflect.deleteProperty(globalThis, bridge)
}
