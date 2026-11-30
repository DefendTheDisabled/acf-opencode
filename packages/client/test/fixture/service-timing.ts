import { type EnsureTiming, withEnsureTiming } from "../../src/service-timing"

const timing: Partial<EnsureTiming> = {
  pollInterval: 20,
  requestTimeout: 100,
  // ACF: V2-82. The unanswered budget (3 minutes in use), shortened for tests.
  unresponsiveTimeout: 320,
  spawnDelay: 200,
  maxSpawnDelay: 1_200,
  // ACF: V2-82's own suites (service-owner, -reconnect, -safety, -output) end on this deadline. Upstream #67097
  // dropped it from the defaults and passes it per call where a test needs one; a per-call value still wins.
  promiseTimeout: 3_000,
  stopPollInterval: 5,
  stopPollAttempts: 30,
}

/**
 * Overrides at two levels: ACF's suites pass them when they build the accelerated function
 * (`accelerate(Service.ensure, { promiseTimeout })`), upstream's (#67097) with each call (`ensure(options, overrides)`).
 * A call's own overrides win over the built-in ones.
 */
export function accelerate<A extends object, B>(fn: (options?: A) => B, preset: Partial<EnsureTiming> = {}) {
  return (options: A, overrides?: Partial<EnsureTiming>) =>
    fn(withEnsureTiming(options, { ...timing, ...preset, ...overrides }))
}

export async function waitForExit(pid: number) {
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(5)
  }
  throw new Error(`Timed out waiting for process ${pid}`)
}
