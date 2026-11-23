// CP-ocp-115 §9.1: CP-ocp-114's N rows on real homes. Every child is owned through `Homes`; every scored value is an
// exact observation (exit code and stderr/stdout, stored files, cut streams, native status), compared with the
// product's own text. Pure operands and expected texts are in `n-operands.ts`.
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { NSuite } from "../../../../../cli/script/interlink-homes-suites"
import type { CutEvent } from "../../../../../cli/script/interlink-homes-controls"
import { links } from "../peer/h/verdicts"
import { requireFact, session, tool } from "./assert"
import type { Attempt, Pass } from "./cases"
import { controlled, enrolledReference, liveIncarnation } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { canonical, entry, object, writeNew } from "./manifest"
import type { scriptedModel } from "./model"
import { nRows, parseBusy } from "./n-operands"
import { digest } from "./report"

type Model = ReturnType<typeof scriptedModel>
const windows = process.platform === "win32"
const rows = nRows(windows)

/** What the CP-ocp-115 controller lends an N suite: its homes, model, case recorder and existing fixture steps. */
export type NKit = {
  readonly homes: Homes
  readonly model: Model
  readonly attempt: Attempt
  /** The shared plain provision of A and B (and Windows' scratch-chain refusal), both left stopped and unenrolled. */
  readonly provision: () => Promise<{ readonly a: Home; readonly b: Home }>
  readonly plan: {
    /** An enrolled start: Windows on the fixture-ancestry child (its lease and registry cuts observed), Linux ordinary. */
    readonly boot: (home: Home) => Promise<Owned>
    readonly enroll: (home: Home) => Promise<{ readonly result: unknown }>
  }
  /** Wait for the running home's own links line to read on, through a real native session_status turn. */
  readonly linked: (home: Home, side: "a" | "b", prefix: string) => Promise<void>
}

const proved = <A>(value: A, observation: string, control: string, facts?: Pass["facts"]) =>
  ({ value, proof: { observation, control, ...(facts ? { facts } : {}) } })

const alive = (child: Owned) => child.process.exitCode === null && child.process.signalCode === null

/** The private evidence record of one row, beside the run's other private diagnostics. */
const record = (homes: Homes, name: string, value: unknown) => writeNew(path.join(homes.run.privateDir, `${name}.json`), value)

/** The stopped helper enrols one fresh fixture home; Windows through the existing fixture-ancestry child. */
function enrollRow(kit: NKit, home: Home) {
  return kit.attempt(rows.enrolledA, async () => {
    const value = await enrolledReference(kit.homes, home, (await kit.plan.enroll(home)).result)
    return proved(value, "The stopped helper enrolled the exact fresh fixture home",
      "Its answer matched the stored reference; no enrolled start had run", { service: digest(value.service) })
  })
}

/**
 * The vault's lease diagnostics (`<lease>.json` beside each lease lock, `network/store.ts` `writeDiagnostic`): what the
 * last holder of each home lease recorded. Diagnostic only; never ownership (`store.ts:921-923`).
 */
async function leaseRecords(homes: Homes) {
  const leases = await canonical(path.join(homes.run.vault, "leases"), "folder")
  const names = (await readdir(leases)).filter((name) => name.endsWith(".json")).sort()
  return Promise.all(names.map(async (name) =>
    ({ name, record: object(JSON.parse(await readFile(await canonical(path.join(leases, name), "file"), "utf8"))) })))
}

/** A real native session_status turn on the running home, repeated until its own links line has left `starting`. */
export async function ownLinks(home: Home, side: "a" | "b", model: Model, prefix: string) {
  const caller = await session(home, `${prefix} Fixture`)
  let call = 0
  return until(async () => {
    const status = await tool(home, side, caller, model, `${prefix}-${++call}`, "session_status", { mode: "peers" })
    const read = links(status.output)
    return read && read.type !== "starting" ? { links: read, output: status.output } : undefined
  }, 30_000, `${side}'s own links line`)
}

/**
 * H-LEASE-HANG / H-LEASE-CHAIN: an owned enrolled start of A holds A's home lease at `n.lease.acquired`, before any
 * registration; a second, real enrolled start of A contends. The contender's one 15 s lease window
 * (`cli/src/server-process.ts:90-92`, `server/src/interlink-peer.ts:56-105`) ends in exit 75 and the tagged busy line
 * naming the holder the lease last recorded (`network/text.ts` `busy`). Then the holder exits (its own planned kill at
 * that cut) and a retry starts and links, although the diagnostic still names the dead holder: the lock, not the record,
 * is the authority.
 */
async function leaseHang(kit: NKit) {
  const { homes, attempt } = kit
  const { a } = await kit.provision()
  await enrollRow(kit, a)
  const holderCarrier = controlled(homes, {
    type: "boot",
    fixtureAncestry: windows,
    cuts: [{ name: "n.lease.acquired", action: "kill", repeat: "once" }],
  })
  let held: { readonly child: Owned; readonly cut: CutEvent } | undefined
  try {
    await attempt(rows.hang, async () => {
      const child = await homes.launch(a, holderCarrier)
      const cut = await holderCarrier.cut("n.lease.acquired", 0, "kill")
      held = { child, cut }
      requireFact(!windows || holderCarrier.events.some((event) => event.type === "fixture-ancestry"),
        "The Windows holder did not acknowledge the fixture-ancestry wrapper")
      const holder = await liveIncarnation(homes, child)
      requireFact(!(await entry(a.registration)), "The holder registered before its lease cut")
      const before = await leaseRecords(homes)
      requireFact(before.length === 1 && before[0]!.record.kind === "service" && before[0]!.record.pid === holder.pid,
        "A's one lease diagnostic does not name the held start")
      const contender = windows ? controlled(homes, { type: "boot", fixtureAncestry: true }) : undefined
      const result = await homes.contend(child, contender, 90_000)
      const elapsed = result.exitedAt - result.child.startedAt
      const busy = parseBusy(result.stderr)
      const still = await liveIncarnation(homes, child)
      const after = await leaseRecords(homes)
      await record(homes, "n-h-lease-hang", {
        holder: { ...holder, cut: cut.sequence }, contender: { pid: result.child.process.pid, birth: result.child.birth,
          code: result.code, elapsed, stdout: result.stdout, stderr: result.stderr, events: contender?.events },
        busy, leaseRecords: { before, after },
      })
      requireFact(result.code === 75, `The contender exited ${result.code}, not the enrolled start's lease-deadline 75`)
      requireFact(elapsed >= 15_000, "The contender ended before its one 15 s window could elapse")
      requireFact(busy.home === a.roots.home, "The busy line names another home")
      requireFact(busy.holder !== "unreadable" && busy.holder.kind === "start" && busy.holder.pid === holder.pid,
        "The busy line does not name the exact owned holder start")
      requireFact(!contender || !contender.events.some((event) => event.type === "cut" && event.name === "n.lease.acquired"),
        "The contender's own cut stream shows a lease it should not have taken")
      requireFact(still.pid === holder.pid && still.born === holder.born && !(await entry(a.registration)),
        "The holder did not stay the one unregistered live start through the contention")
      requireFact(JSON.stringify(after) === JSON.stringify(before), "The refused contender changed the lease diagnostic")
      return proved(undefined,
        "A real enrolled start met A's lease held by an owned start at its lease cut and exited 75 after its 15 s window",
        "The tagged line names A and the exact holder PID as another start; the holder stayed live and unregistered, and " +
          "the contender took no lease. An ordinary unverified failure (CP-ocp-114 row 141) is N's unit lane",
        { exit: result.code, elapsedMs: elapsed, holderKind: busy.holder.kind })
    })
    await attempt(rows.hangRetry, async () => {
      requireFact(held, "No held start to release")
      const { child, cut } = held
      held = undefined
      const killed = await holderCarrier.crash(cut)
      const stale = await leaseRecords(homes)
      requireFact(stale.length === 1 && stale[0]!.record.pid === killed.child.process.pid,
        "After the holder exited the lease diagnostic should still name it")
      const retried = await kit.plan.boot(a)
      await kit.linked(a, "a", "FixtureLeaseRetry")
      const now = await leaseRecords(homes)
      await record(homes, "n-h-lease-hang-retry", {
        killed: { pid: child.process.pid, exit: killed.exit, signal: killed.signal }, stale, now,
        retried: { pid: retried.process.pid, birth: retried.birth },
      })
      requireFact(now.length === 1 && now[0]!.record.pid === retried.process.pid && now[0]!.record.kind === "service",
        "The retry's lease diagnostic does not name the retried start")
      await homes.stop(retried)
      return proved(undefined,
        "After the owned holder exited at its lease cut, a retry of A took the lease, registered and reported links on",
        "The diagnostic still named the dead holder before the retry: the lock, not that record, decides",
        { killedExit: killed.exit })
    })
  } finally {
    if (held && alive(held.child)) await holderCarrier.crash(held.cut).catch(() => undefined)
  }
}

export async function nRun(suite: NSuite, kit: NKit) {
  switch (suite) {
    case "h-lease-hang":
      return leaseHang(kit)
  }
}
