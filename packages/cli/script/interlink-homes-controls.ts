// CP-ocp-115: the test-only IPC contract and Effect cut actions; no service imports or process effects at import.
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"
import { Effect } from "effect"
import type { Http2SecureServer, ServerHttp2Session } from "node:http2"
import type { AddressPlan } from "../../server/test/fixture/interlink-homes-address"

export type CutInstruction = {
  readonly name: string
  readonly action: "hold" | "fail" | "interrupt" | "kill"
  readonly repeat: "once" | "every"
}
export type ClockStamp = {
  /** Epoch milliseconds on the fixture host's wall clock. */
  readonly at: number
  /** Process-local monotonic milliseconds. Bun's process.hrtime origins differ across processes. */
  readonly mono: number
}

export const fixtureClock = (): ClockStamp => ({ at: Date.now(), mono: Number(process.hrtime.bigint() / 1_000_000n) })

export type CutEvent = ClockStamp & {
  readonly type: "cut"
  readonly name: string
  readonly sequence: number
  readonly action: CutInstruction["action"] | "observe"
  readonly listenerPort?: number
}
type Boot = {
  readonly type: "boot"
  readonly fixtureAncestry: boolean
  readonly cuts?: readonly CutInstruction[]
  readonly kernelSettings?: NonNullable<InterlinkTestComposition["kernel"]>["settings"]
  readonly listenerOff?: true
  readonly listenerFault?: true
  readonly witnessListener?: true
  readonly slowPromptMs?: number
}
type Helper = { readonly type: "helper"; readonly args: string[]; readonly fixtureAncestry: boolean }
type Registry = { readonly type: "registry-guard"; readonly fixtureAncestry: boolean } & (
  | { readonly mode: "probe" }
  | { readonly mode: "hold"; readonly maxHoldMs: number }
)
type Address = { readonly type: "fixture-address"; readonly fixtureAncestry: boolean; readonly action: AddressPlan }
export type ControlPlan = Boot | Helper | Registry | Address

type ListenerEvent = {
  readonly type: "listener-close-requested" | "listener-closed" | "listener-close-failed"
  readonly sequence: number
  readonly at: number
  readonly openSessions: number
}

export function issuedLoopbackPort(server: Pick<Http2SecureServer, "address" | "listening">) {
  const address = server.address()
  if (!server.listening || !address || typeof address === "string" || address.address !== "127.0.0.1" ||
    !Number.isInteger(address.port) || address.port < 1 || address.port > 65535)
    throw new Error("Expected the live issued IPv4 loopback peer listener")
  return address.port
}

/** Only this N afterOpen listener and its later accepted sessions, not a count of active HTTP/2 requests. */
export function listenerLoss(send: (event: ListenerEvent) => void) {
  let issued: { server: Http2SecureServer; sequence: number } | undefined
  let requested: number | undefined
  const sessions = new Set<ServerHttp2Session>()
  const accept = (session: ServerHttp2Session) => {
    sessions.add(session)
    session.once("close", () => sessions.delete(session))
  }
  return {
    capture(server: Http2SecureServer, sequence: number) {
      if (issued || !server.listening) throw new Error("Expected one live listener from the fixture's afterOpen")
      issued = { server, sequence }
      server.on("session", accept)
      server.once("close", () => {
        server.off("session", accept)
        sessions.clear()
        if (requested !== undefined)
          send({ type: "listener-closed", sequence, at: Date.now(), openSessions: requested })
      })
    },
    close(sequence: number) {
      const owned = issued
      if (!owned || owned.sequence !== sequence || requested !== undefined || !owned.server.listening) return false
      // close() stops accepts, but an open HTTP/2 session can otherwise keep it from reaching the real close event.
      const active = [...sessions].filter((session) => !session.destroyed)
      requested = active.length
      send({ type: "listener-close-requested", sequence, at: Date.now(), openSessions: requested })
      try {
        owned.server.close()
        for (const session of active) if (!session.destroyed) session.destroy()
      } catch {
        send({ type: "listener-close-failed", sequence, at: Date.now(), openSessions: requested })
      }
      return true
    },
  }
}

/** Effects run at the owned composition's named cuts, never on product configuration or a timer. */
export function fixtureCuts(plan: readonly CutInstruction[], send: (event: CutEvent) => void) {
  const rules = new Map<string, CutInstruction>()
  function arm(rule: CutInstruction) {
    if (
      !rule ||
      typeof rule.name !== "string" ||
      !/^(k|n|il)\.[a-z][a-z0-9.-]*$/.test(rule.name) ||
      rules.has(rule.name) ||
      !["hold", "fail", "interrupt", "kill"].includes(rule.action) ||
      !["once", "every"].includes(rule.repeat)
    )
      throw new Error("Invalid or duplicate fixture cut instruction")
    rules.set(rule.name, rule)
  }
  for (const rule of plan) arm(rule)
  const held = new Map<number, () => void>()
  let sequence = 0
  const event = (name: string, action: CutEvent["action"], listenerPort?: number): CutEvent => ({
    type: "cut", name, sequence: ++sequence, action, ...fixtureClock(),
    ...(listenerPort === undefined ? {} : { listenerPort }),
  })
  return {
    arm,
    get sequence() { return sequence },
    // A synchronous port may report a cut but must never pretend to wait or inject an Effect cause.
    observe(name: string, listenerPort?: number) {
      const observed = event(name, "observe", listenerPort)
      send(observed)
      return observed.sequence
    },
    cut: (name: string) =>
      Effect.suspend(() => {
        const rule = rules.get(name)
        if (rule?.repeat === "once") rules.delete(name)
        const action = rule?.action ?? "observe"
        const publish = () => send(event(name, action))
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
          const reached = event(name, action)
          const id = reached.sequence
          if (action === "hold") held.set(id, () => resume(Effect.void))
          // A kill cannot be resumed. The controller confirms the exact child and terminates through its handle.
          send(reached)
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
