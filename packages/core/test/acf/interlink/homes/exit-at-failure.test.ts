// CP-ocp-115: a child whose birth could not be read is handle-only only if its retained handle was already terminal
// when the controller handled the birth read's result.
import { describe, expect, test } from "bun:test"
import { classifyBirthRead, terminalAt } from "./home"

function handle(state: { code: number | null; signal?: string | number | null }) {
  return {
    get exitCode() {
      return state.code
    },
    get signalCode() {
      return (state.signal ?? null) as any
    },
  }
}

const birth = { pid: 7, parent: 1, born: "1", command: ["bun"] }

describe("terminalAt", () => {
  test("a recorded exit code or signal qualifies on either read result", () => {
    for (const read of ["absent", "error"] as const) {
      expect(terminalAt(handle({ code: 1 }), read)).toEqual({ read, order: "terminal-at-birth-result", code: 1, signal: null })
    }
    expect(terminalAt(handle({ code: null, signal: "SIGKILL" }), "absent")).toEqual({
      read: "absent",
      order: "terminal-at-birth-result",
      code: null,
      signal: "SIGKILL",
    })
  })

  test("a handle with no terminal status gives nothing (the confusable live child)", () => {
    expect(terminalAt(handle({ code: null }), "error")).toBeUndefined()
    expect(terminalAt(handle({ code: null }), "absent")).toBeUndefined()
  })

  test("a handle reporting both a code and a signal gives nothing", () => {
    expect(terminalAt(handle({ code: 0, signal: "SIGTERM" }), "absent")).toBeUndefined()
  })
})

describe("classifyBirthRead", () => {
  test("a found birth needs no sample", async () => {
    expect(await classifyBirthRead(Promise.resolve(birth), handle({ code: null }))).toEqual({ birth })
  })

  test("the sample is taken in the reaction that handles the result, never later", async () => {
    for (const reading of [() => Promise.resolve(undefined), () => Promise.reject(new Error("probe failed"))]) {
      const state = { code: null as number | null }
      const settled = classifyBirthRead(reading(), handle(state))
      // The exit is recorded after the reaction has run: a later exit must not turn a live sample into a proof.
      await Promise.resolve()
      await Promise.resolve()
      state.code = 0
      expect((await settled).exitAtFailure).toBeUndefined()
    }
  })

  test("a handle already terminal when the result is handled qualifies, with the read named", async () => {
    expect((await classifyBirthRead(Promise.resolve(undefined), handle({ code: 2 }))).exitAtFailure).toEqual({
      read: "absent",
      order: "terminal-at-birth-result",
      code: 2,
      signal: null,
    })
    expect((await classifyBirthRead(Promise.reject(new Error("x")), handle({ code: 3 }))).exitAtFailure).toEqual({
      read: "error",
      order: "terminal-at-birth-result",
      code: 3,
      signal: null,
    })
  })

  test("a terminal status recorded between the read settling and its reaction is the reaction's sample", async () => {
    // The reaction samples whatever the handle holds when it runs; a status set before it runs is observed then.
    const state = { code: null as number | null }
    let resolve!: (b: undefined) => void
    const reading = new Promise<undefined>((r) => (resolve = r))
    const settled = classifyBirthRead(reading, handle(state))
    state.code = 5
    resolve(undefined)
    expect((await settled).exitAtFailure?.code).toBe(5)
  })
})
