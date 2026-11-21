import { expect, test } from "bun:test"
import { createHistoryPrepend } from "../../../src/routes/session/history"

test("loads older history, then applies the reader's deferred page movement", async () => {
  let resolveLoad: (() => void) | undefined
  const scrolled: number[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () =>
      new Promise<void>((resolve) => {
        resolveLoad = resolve
      }),
    afterLayout: (continuation) => continuation(),
    active: (sessionID) => sessionID === "session-1",
    scrollBy: (amount) => scrolled.push(amount),
  })

  expect(prepend(-4)).toBe(true)
  expect(prepend(-4)).toBe(false)
  resolveLoad?.()
  await Promise.resolve()
  await Promise.resolve()

  expect(scrolled).toEqual([-4])
})

test("releases the history load after a failed request", async () => {
  let attempts = 0
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () => {
      attempts++
      return Promise.reject(new Error("offline"))
    },
    afterLayout: (continuation) => continuation(),
    active: () => true,
    scrollBy: () => undefined,
  })

  expect(prepend()).toBe(true)
  await Promise.resolve()
  await Promise.resolve()
  expect(prepend()).toBe(true)
  expect(attempts).toBe(2)
})

test("reports a failed page once, and the next page-up retries", async () => {
  const failures: unknown[] = []
  const loads = [Promise.reject(new Error("offline")), Promise.resolve()]
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () => loads.shift() ?? Promise.resolve(),
    afterLayout: (continuation) => continuation(),
    active: () => true,
    scrollBy: () => undefined,
    onError: (error) => failures.push(error),
  })

  expect(prepend()).toBe(true)
  await Promise.resolve()
  await Promise.resolve()
  expect(failures.map((error) => (error as Error).message)).toEqual(["offline"])

  expect(prepend()).toBe(true)
  await Promise.resolve()
  await Promise.resolve()
  expect(failures).toHaveLength(1)
  expect(loads).toHaveLength(0)
})

test("does not report a failed page for a session the reader has left", async () => {
  let current = "session-1"
  const failures: unknown[] = []
  const load = Promise.withResolvers<void>()
  const prepend = createHistoryPrepend({
    sessionID: () => current,
    more: () => true,
    loadMore: () => load.promise,
    afterLayout: (continuation) => continuation(),
    active: (sessionID) => current === sessionID,
    scrollBy: () => undefined,
    onError: (error) => failures.push(error),
  })

  expect(prepend()).toBe(true)
  current = "session-2"
  load.reject(new Error("offline"))
  await Promise.resolve()
  await Promise.resolve()
  expect(failures).toEqual([])
})

test("does not move a different session after history loads", async () => {
  let current = "session-1"
  let resolveLoad: (() => void) | undefined
  const scrolled: number[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => current,
    more: () => true,
    loadMore: () =>
      new Promise<void>((resolve) => {
        resolveLoad = resolve
      }),
    afterLayout: (continuation) => continuation(),
    active: (sessionID) => current === sessionID,
    scrollBy: (amount) => scrolled.push(amount),
  })

  expect(prepend()).toBe(true)
  current = "session-2"
  resolveLoad?.()
  await Promise.resolve()
  await Promise.resolve()

  expect(scrolled).toEqual([])
})

test("continues navigation after the prepended page is laid out", async () => {
  const events: string[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: async () => {
      events.push("loaded")
    },
    afterLayout: (continuation) => {
      events.push("layout")
      continuation()
    },
    active: () => true,
    scrollBy: () => events.push("anchored"),
  })

  expect(prepend(0, () => events.push("continued"))).toBe(true)
  await Promise.resolve()
  await Promise.resolve()

  expect(events).toEqual(["loaded", "layout", "anchored", "continued"])
})

test.each(["success", "failure", "cancel", "takeover"])("settles superseded prepend navigation (%s)", async (mode) => {
  const load = Promise.withResolvers<void>()
  const layout: (() => void)[] = []
  const events: (number | string)[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () => load.promise,
    afterLayout: (continuation) => layout.push(continuation),
    active: () => true,
    scrollBy: (amount) => events.push(amount),
  })
  prepend(-4, () => events.push("obsolete"))
  prepend.cancel()
  prepend.after(() => events.push("jump"))
  if (mode === "cancel" || mode === "takeover") prepend.cancel()
  if (mode === "takeover") expect(prepend(-8)).toBe(true)
  if (mode === "failure") load.reject(new Error("offline"))
  if (mode !== "failure") load.resolve()
  await Promise.resolve()
  expect(events).toEqual(mode === "failure" ? ["jump"] : [])
  layout.shift()?.()
  expect(events).toEqual(
    mode === "failure" ? ["jump"] : mode === "success" ? [0, "jump"] : mode === "takeover" ? [-8] : [0],
  )
  prepend.after(() => events.push("idle"))
  expect(events.at(-1)).toBe("idle")
})

test("a page key during a load is applied immediately while the first page movement waits (cancel keeps it)", async () => {
  const load = Promise.withResolvers<void>()
  const scrolled: number[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () => load.promise,
    afterLayout: (continuation) => continuation(),
    active: () => true,
    scrollBy: (amount) => scrolled.push(amount),
  })
  expect(prepend(-4)).toBe(true)
  // Every page key clears message navigation, which cancels a continuation but keeps the deferred movement.
  prepend.cancel()
  expect(prepend(-4)).toBe(false)
  load.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(scrolled).toEqual([-4])
})

test("a jump during a load drops the deferred page movement", async () => {
  const load = Promise.withResolvers<void>()
  const events: (number | string)[] = []
  const prepend = createHistoryPrepend({
    sessionID: () => "session-1",
    more: () => true,
    loadMore: () => load.promise,
    afterLayout: (continuation) => continuation(),
    active: () => true,
    scrollBy: (amount) => events.push(amount),
  })
  prepend(-4, () => events.push("continued"))
  prepend.supersede()
  load.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(events).toEqual([0])
})
