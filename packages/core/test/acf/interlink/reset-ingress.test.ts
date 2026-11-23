// CP-ocp-104 B1 (2.1, recheck R-03): which ingress resets a pair's exchange count. CP-103 performs the reset on a
// fresh admission carrying the terminal's origin (its A2 tests prove a prompt, a plain API prompt and a retry);
// these add the command and synthetic routes: a command resets the session it admits into, once per admission; a
// command whose admission goes to a child resets nothing here; the editor's synthetic context and other programs'
// input never reset.
import { beforeEach, describe, expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Session } from "@opencode/core/session"
import {
  asked,
  call,
  configuration,
  execution,
  idle,
  location,
  party,
  reply,
  withDir,
  withSettings,
  type Party,
} from "./harness"

const limited = withSettings({ pairLimit: 3, perTurn: 5 })

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const send = (from: Party, to: Party, prompt: string) => call(from, "interlink", { sessionID: to.session.id, prompt })
const stamped = (origin: AcfOrigin.Info) => ({ [AcfOrigin.NAMESPACE]: { [AcfOrigin.ORIGIN]: origin } })
const tui = (via?: string): AcfOrigin.Info => ({
  kind: "user",
  channel: AcfOrigin.channels.tui,
  at: Date.now(),
  ...(via === undefined ? {} : { via }),
})

const commands = {
  ...configuration,
  commands: {
    greet: { template: "greeting $ARGUMENTS" },
    spawn: { template: "child work $ARGUMENTS", subagent: true, agent: "worker" },
  },
}

/** Fill the pair a-b to its limit of 3 in a's turn. */
const fill = (a: Party, b: Party) =>
  Effect.gen(function* () {
    for (const index of [1, 2, 3]) expect((yield* send(a, b, `m${index}`)).status).toBe("completed")
  })

/** After the input under test: either the next three sends pass (reset), or the next asks (not reset). */
const expectReset = (a: Party, b: Party, reset: boolean) =>
  Effect.gen(function* () {
    yield* Effect.sleep("50 millis")
    yield* idle(a.session.id)
    if (reset) {
      for (const index of [4, 5, 6]) expect((yield* send(a, b, `m${index}`)).status).toBe("completed")
      return
    }
    const blocked = yield* send(a, b, "m4").pipe(Effect.forkChild)
    const ask = yield* asked(a.scoped, "interlink_reset")
    yield* reply(a.scoped, ask.id, "reject")
    yield* Fiber.await(blocked)
  })

describe("which input resets the exchange count (CP-104 2.1, R-03)", () => {
  limited.live("a terminal command resets the session it admits into; one without origin does not", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, commands)
        const sessions = yield* Session.Service
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* fill(a, b)
        yield* sessions.command({ sessionID: b.session.id, command: "greet", text: "plain" })
        yield* expectReset(a, b, false)
        const c = yield* party(where, "principal")
        const d = yield* party(where, "principal")
        yield* fill(c, d)
        yield* sessions.command({ sessionID: d.session.id, command: "greet", text: "typed", origin: tui("greet") })
        yield* expectReset(c, d, true)
      }),
    ),
  )

  limited.live("a terminal command whose admission goes to its child resets nothing in the parent", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, commands)
        const sessions = yield* Session.Service
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* fill(a, b)
        yield* sessions.command({ sessionID: b.session.id, command: "spawn", text: "typed", origin: tui("spawn") })
        expect((yield* sessions.list({ parentID: b.session.id })).data).toHaveLength(1)
        yield* expectReset(a, b, false)
      }),
    ),
  )

  limited.live("the editor's synthetic context and other programs' prompts never reset", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, commands)
        const sessions = yield* Session.Service
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* fill(a, b)
        const at = Date.now()
        yield* sessions.synthetic({
          sessionID: b.session.id,
          text: "editor context",
          metadata: stamped({ kind: "system", channel: AcfOrigin.channels.tui, at }),
        })
        yield* sessions.prompt({
          sessionID: b.session.id,
          text: "from a script",
          metadata: stamped({ kind: "agent", channel: AcfOrigin.channels.cli, at, claimedSender: "x" }),
          resume: false,
        })
        yield* sessions.prompt({
          sessionID: b.session.id,
          text: "from a program",
          metadata: stamped({ kind: "unknown", channel: AcfOrigin.channels.api, at }),
          resume: false,
        })
        yield* expectReset(a, b, false)
      }),
    ),
  )

  // ACF: OpenCode's command line names its route, not a person, so its input does not stand for the user's.
  limited.live("OpenCode's command line never resets; a terminal prompt in a pair like it does", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, commands)
        const sessions = yield* Session.Service
        const commandLine = (via?: string): AcfOrigin.Info => ({
          kind: "unknown",
          channel: AcfOrigin.channels.command,
          at: Date.now(),
          ...(via === undefined ? {} : { via }),
        })
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* fill(a, b)
        yield* sessions.prompt({
          sessionID: b.session.id,
          text: "from the command line",
          metadata: stamped(commandLine()),
          resume: false,
        })
        yield* sessions.command({
          sessionID: b.session.id,
          command: "greet",
          text: "from the command line",
          origin: commandLine("greet"),
        })
        yield* expectReset(a, b, false)
        const c = yield* party(where, "principal")
        const d = yield* party(where, "principal")
        yield* fill(c, d)
        yield* sessions.prompt({ sessionID: d.session.id, text: "typed", metadata: stamped(tui()), resume: false })
        yield* expectReset(c, d, true)
      }),
    ),
  )
})
