// CP-ocp-115: programmatic test carrier. An ordinary CLI boot never imports this file or its fixture wrapper.
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"
import { Effect } from "effect"
import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"

type Boot = {
  readonly type: "boot"
  readonly fixtureAncestry: boolean
  readonly pause: readonly string[]
  readonly listenerOff?: true
}
type Helper = { readonly type: "helper"; readonly args: string[]; readonly fixtureAncestry: boolean }
type Plan = Boot | Helper

async function ownedFixture() {
  const home = process.env.OPENCODE_TEST_HOME
  const token = process.env.OPENCODE_FIXTURE_RUN
  if (
    !home ||
    !path.isAbsolute(home) ||
    !token ||
    !process.send ||
    !(await lstat(home)).isDirectory() ||
    path.relative(home, await realpath(home)) !== ""
  )
    throw new Error("Child lacks an owned fixture binding")
  const parent = path.dirname(home)
  const marker = path.join(parent, "owner.json")
  const state = path.join(home, "state")
  const config = path.join(home, "config")
  const work = path.join(home, "work")
  const tmp = path.join(home, "tmp")
  const mark = await lstat(marker)
  if (!mark.isFile() || mark.nlink !== 1) throw new Error("Child requires an unlinked owner marker")
  const root = JSON.parse(await readFile(marker, "utf8"))
  if (
    root.run !== token ||
    root.credentials !== true ||
    process.env.OPENCODE_DB !== path.join(home, "data", "opencode", "Fixture.db") ||
    process.env.XDG_DATA_HOME !== path.join(home, "data") ||
    process.env.XDG_CONFIG_HOME !== config ||
    process.env.OPENCODE_CONFIG_DIR !== path.join(config, "opencode") ||
    process.env.XDG_STATE_HOME !== state ||
    process.env.OPENCODE_SYSTEM_TMPDIR !== tmp ||
    process.env.OPENCODE_TEST_TMPDIR !== tmp ||
    !(await lstat(work)).isDirectory() ||
    path.relative(work, await realpath(work)) !== ""
  )
    throw new Error("Child fixture root tuple does not match its controller")
  // The generic test preload clears a potentially live work folder. Restore only this checked fixture path.
  process.env.OPENCODE_WORK_DIR = work
  return home
}

function receive() {
  return new Promise<Plan>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No fixture child plan")), 25_000)
    process.once("message", (input: Plan) => {
      clearTimeout(timer)
      resolve(input)
    })
    process.send?.({ type: "ready" })
  })
}

export async function driveFixtureChild() {
  const home = await ownedFixture()
  const plan = await receive()
  if (!(plan?.type === "boot" || plan?.type === "helper")) throw new Error("Invalid fixture child plan")
  if (plan.fixtureAncestry) {
    if (process.platform !== "win32") throw new Error("Fixture ancestry wrapper is Windows only")
    const { peerStore } = await import("../../server/test/fixture/interlink-peer-store")
    peerStore.stubWalk = true
    process.send?.({ type: "fixture-ancestry" })
  }
  if (plan.type === "helper") {
    const { run } = await import("./interlink-peer")
    const options = new Map(
      plan.args.slice(1).flatMap((arg, index, args) => (index % 2 === 0 ? [[arg, args[index + 1]] as const] : [])),
    )
    if (
      !["enroll", "retire", "inspect"].includes(plan.args[0]) ||
      options.get("--home-root") !== home ||
      options.get("--vault") !== path.join(path.dirname(home), "Vault") ||
      options.get("--data-root") !== path.join(home, "data", "opencode") ||
      options.get("--state-root") !== path.join(home, "state", "opencode") ||
      options.get("--config-root") !== path.join(home, "config", "opencode") ||
      options.get("--database") !== process.env.OPENCODE_DB
    )
      throw new Error("Helper target does not match its fixture")
    const result = await run(plan.args)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No controller acknowledgement of helper result")), 5_000)
      process.once("message", (answer: { type?: string }) => {
        clearTimeout(timer)
        if (answer?.type === "received-helper-result") resolve()
        else reject(new Error("Bad controller acknowledgement"))
      })
      process.send?.({ type: "helper-result", result })
    })
    return
  }

  // Effect cuts only; synchronous store cuts may observe but do not become waiting hooks.
  const pending = new Map<number, () => void>()
  let sequence = 0
  const release = (reply: { readonly type?: string; readonly sequence?: number }) => {
    if (reply?.type === "resume" && reply.sequence !== undefined) pending.get(reply.sequence)?.()
  }
  process.on("message", release)
  const observe = (name: string) => process.send?.({ type: "cut", name, held: false })
  const cut = (name: string) =>
    Effect.callback<void>((resume) => {
      const held = plan.pause.includes(name)
      const id = ++sequence
      if (held)
        pending.set(id, () => {
          pending.delete(id)
          resume(Effect.void)
        })
      process.send?.({ type: "cut", name, held, sequence: id })
      if (!held) resume(Effect.void)
      return Effect.sync(() => {
        pending.delete(id)
      })
    })
  const carrier: InterlinkTestComposition = {
    kernel: { cut },
    network: {
      cut,
      store: {
        cut: (name) => {
          observe(`n.store.${name}`)
        },
      },
      transport: {
        beforeBind: () =>
          cut("n.listener.before-bind").pipe(
            Effect.andThen(
              plan.listenerOff === true ? Effect.fail(new Error("Fixture listener off comparison")) : Effect.void,
            ),
          ),
        beforePublish: () => cut("n.address.before-publish"),
        afterOpen: () => {
          observe("n.listener.after-open")
        },
        beforeOpen: () => cut("n.dispatch.before-open"),
        afterHello: () => cut("n.transport.after-hello"),
      },
    },
  }
  try {
    const { ServerProcess } = await import("../src/server-process")
    await Effect.runPromise(ServerProcess.run({ mode: "service" }, carrier))
  } finally {
    process.off("message", release)
  }
}

// `bun test <this exact file>` provides the existing fixture wrapper's mock.module capability.
// Importing the adapter from a test leaves it inert until the test invokes driveFixtureChild.
if (import.meta.main && process.send) {
  const { test } = await import("bun:test")
  test("CP-ocp-115 owned composition child", driveFixtureChild, 10 * 60_000)
}
