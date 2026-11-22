// CP-ocp-115: the test-only IPC contract and Effect cut actions; no service imports or process effects at import.
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"
import { Effect } from "effect"

export type CutInstruction = {
  readonly name: string
  readonly action: "hold" | "fail" | "interrupt" | "kill"
  readonly repeat: "once" | "every"
}
export type CutEvent = {
  readonly type: "cut"
  readonly name: string
  readonly sequence: number
  readonly action: CutInstruction["action"] | "observe"
}
type Boot = {
  readonly type: "boot"
  readonly fixtureAncestry: boolean
  readonly cuts?: readonly CutInstruction[]
  readonly kernelSettings?: NonNullable<InterlinkTestComposition["kernel"]>["settings"]
  readonly listenerOff?: true
}
type Helper = { readonly type: "helper"; readonly args: string[]; readonly fixtureAncestry: boolean }
export type ControlPlan = Boot | Helper

/** Effects run at the owned composition's named cuts, never on product configuration or a timer. */
export function fixtureCuts(plan: readonly CutInstruction[], send: (event: CutEvent) => void) {
  const rules = new Map<string, CutInstruction>()
  for (const rule of plan) {
    if (
      typeof rule.name !== "string" ||
      !rule.name ||
      rules.has(rule.name) ||
      !["hold", "fail", "interrupt", "kill"].includes(rule.action) ||
      !["once", "every"].includes(rule.repeat)
    )
      throw new Error("Invalid or duplicate fixture cut instruction")
    rules.set(rule.name, rule)
  }
  const held = new Map<number, () => void>()
  let sequence = 0
  return {
    // A synchronous port may report a cut but must never pretend to wait or inject an Effect cause.
    observe: (name: string) => send({ type: "cut", name, sequence: ++sequence, action: "observe" }),
    cut: (name: string) =>
      Effect.suspend(() => {
        const rule = rules.get(name)
        if (rule?.repeat === "once") rules.delete(name)
        const action = rule?.action ?? "observe"
        const id = ++sequence
        const publish = () => send({ type: "cut", name, sequence: id, action })
        if (action === "observe") return Effect.sync(publish)
        if (action === "fail")
          return Effect.sync(publish).pipe(Effect.andThen(Effect.die(new Error(`Fixture failure at ${name}`))))
        // Request a fibre interruption, not a local failure cause. A mask must defer it until the first restored region.
        if (action === "interrupt")
          return Effect.withFiber((fiber) =>
            Effect.sync(() => {
              publish()
              fiber.interruptUnsafe()
            }),
          )
        return Effect.callback<void>((resume) => {
          if (action === "hold") held.set(id, () => resume(Effect.void))
          // A kill cannot be resumed. The controller confirms the exact child and terminates through its handle.
          publish()
          return Effect.sync(() => {
            held.delete(id)
          })
        })
      }),
    resume(sequence: number) {
      const release = held.get(sequence)
      if (!release) return false
      held.delete(sequence)
      release()
      return true
    },
  }
}
