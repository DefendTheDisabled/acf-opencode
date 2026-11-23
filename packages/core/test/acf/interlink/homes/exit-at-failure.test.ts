// CP-ocp-115: a child whose birth could not be read is handle-only only if it was not running when the read failed.
import { describe, expect, test } from "bun:test"
import { exitAtFailure } from "./home"

function child(state: { code: number | null; signal?: string | null }, exited: Promise<number>) {
  return {
    get exitCode() {
      return state.code
    },
    get signalCode() {
      return (state.signal ?? null) as any
    },
    exited,
  }
}

const never = new Promise<number>(() => {})

describe("exitAtFailure", () => {
  test("an exit the handle already observed qualifies on either read result", async () => {
    for (const read of ["absent", "error"] as const) {
      const result = await exitAtFailure(child({ code: 1 }, Promise.resolve(1)), read)
      expect(result).toEqual({ read, order: "at-failure", code: 1, signal: null, afterReadMs: 0 })
    }
    const signalled = await exitAtFailure(child({ code: null, signal: "SIGKILL" }, Promise.resolve(137)), "error")
    expect(signalled?.order).toBe("at-failure")
    expect(signalled?.signal).toBe("SIGKILL")
  })

  test("a read error while the child has not exited refuses at once (the confusable live child)", async () => {
    const state = { code: null as number | null }
    let finish!: (code: number) => void
    const exited = new Promise<number>((resolve) => (finish = resolve))
    const started = performance.now()
    const result = await exitAtFailure(child(state, exited), "error", 5_000)
    expect(result).toBeUndefined()
    // It does not wait for a later exit: a running child with an unreadable birth is never handle-only.
    expect(performance.now() - started).toBeLessThan(1_000)
    state.code = 0
    finish(0)
  })

  test("an absent read qualifies when the handle observes the exit within the settle", async () => {
    const state = { code: null as number | null }
    const exited = new Promise<number>((resolve) =>
      setTimeout(() => {
        state.code = 2
        resolve(2)
      }, 20),
    )
    const result = await exitAtFailure(child(state, exited), "absent", 1_000)
    expect(result?.read).toBe("absent")
    expect(result?.order).toBe("absent-then-exit")
    expect(result?.code).toBe(2)
    expect(result?.afterReadMs).toBeGreaterThanOrEqual(0)
  })

  test("an absent read whose child is still running after the settle refuses", async () => {
    expect(await exitAtFailure(child({ code: null }, never), "absent", 30)).toBeUndefined()
  })

  test("an exited promise that resolves without an exit record refuses", async () => {
    // The handle's own exit record decides, not the promise alone.
    expect(await exitAtFailure(child({ code: null }, Promise.resolve(0)), "absent", 30)).toBeUndefined()
  })
})
