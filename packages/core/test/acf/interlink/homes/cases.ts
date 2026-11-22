// CP-ocp-115: explicit functional lanes. H failure cases belong to their owning case adapters.
import path from "node:path"
import { meets } from "../peer/h/verdicts"
import { requireFact, session, tool } from "./assert"
import { controlled, enrolledReference, holdRegistry, loadRun, peerHelper, pilot, pilotCase, probeRegistry, vaultCredentials, workerObservations } from "./control"
import { type Home, Homes, type Owned, until } from "./home"
import { entry, fingerprint, writeNew } from "./manifest"
import { scriptedModel } from "./model"
import { digest, type Case, type Receipt, publish } from "./report"
import {
  canonicalSmoke, listenerOffControl, projectPolicyControl, remoteStatusControl, sameServiceControl, smokeCases,
  smokeComparisons,
} from "./smoke"
import { TrancheDriver, runInitialPlan } from "./tranche"
import { foundSession, initialCases, initialSuite, selectedPlan, type InitialSuite } from "./tranche-operands"

type Suite = "pilot" | "pair" | "smoke" | "n-registry-control" | InitialSuite
type Model = ReturnType<typeof scriptedModel>
export type Pass = Pick<Receipt, "observation" | "control" | "facts">
export type Attempt = <A>(row: Case, perform: () => Promise<{ value: A; proof: Pass }>) => Promise<A>
export type Enrolled = { readonly home: Home; readonly service: string; readonly grant: string; child: Owned }
export type Pair = { readonly a: Enrolled; readonly b: Enrolled; readonly plan: ReturnType<typeof bootPlan> }
const windows = process.platform === "win32"

const rows = {
  provision: { id: "Fixture-Plain-Provision", lane: "ordinary" },
  refusal: { id: "Fixture-Windows-Ordinary-Scratch-Refusal", lane: "ordinary" },
  instrumented: { id: "Fixture-Windows-Enrolled-Positive-Fixture-Ancestry", lane: "instrumented" },
  ordinaryWindows: {
    id: "Fixture-Windows-Enrolled-Positive-Ordinary",
    lane: "ordinary",
    missing: "MISSING: safe vault custody pending the user's decision",
  },
  wrongOwner: {
    id: "Fixture-Windows-Wrong-Vault-Owner",
    lane: "ordinary",
    missing: "MISSING: safe Windows vault and actual wrong owner not commissioned",
  },
  ordinaryLinux: { id: "Fixture-Linux-Enrolled-Positive-Ordinary", lane: "ordinary" },
} as const satisfies Record<string, Case>

function pairCases(): readonly Case[] {
  return windows
    ? [rows.provision, rows.refusal, rows.instrumented, rows.ordinaryWindows, rows.wrongOwner]
    : [rows.provision, rows.ordinaryLinux]
}

function bootPlan(homes: Homes) {
  const probes = new WeakMap<Owned, ReturnType<typeof controlled>>()
  return {
    async boot(home: Home) {
      if (!windows) return homes.start(home)
      const instrument = controlled(homes, { type: "boot", fixtureAncestry: true })
      const child = await homes.start(home, instrument)
      if (!instrument.events.some((event) => event.type === "fixture-ancestry"))
        throw new Error("Windows boot did not acknowledge the existing fixture ancestry wrapper")
      await instrument.cut("n.lease.acquired")
      await instrument.cut("n.bootstrap.before-registry")
      probes.set(child, instrument)
      return child
    },
    workerCounts(child: Owned) {
      const probe = probes.get(child)
      return probe && workerObservations(probe.events)
    },
    enroll(home: Home) {
      return peerHelper(homes, home, "enroll", { fixtureAncestry: windows })
    },
    retire(home: Home, grant: string) {
      return peerHelper(homes, home, "retire", { fixtureAncestry: windows, grant })
    },
  }
}

async function provision(
  homes: Homes,
  attempt: Attempt,
  model: Model | undefined,
  plain: (a: Home, b: Home) => Promise<void>,
) {
  const { a, b, first, second } = await attempt(rows.provision, async () => {
    const a = await homes.create(
      "FixtureA",
      homes.run.ports.a,
      model?.config("a") ?? { interlink: { enabled: true } },
      { projectControl: model !== undefined },
    )
    const b = await homes.create("FixtureB", homes.run.ports.b, model?.config("b") ?? { interlink: { enabled: true } })
    const first = await homes.start(a)
    const second = await homes.start(b)
    if (
      !first.binding ||
      !second.binding ||
      first.binding.id === second.binding.id ||
      (await entry(a.reference)) ||
      (await entry(b.reference)) ||
      (await entry(homes.run.vault))
    )
      throw new Error("Plain provision must use distinct registrations and no enrollment")
    return {
      value: { a, b, first, second },
      proof: {
        observation: "Both native CLI processes booted and wrote their own bound databases",
        control: "Distinct registration IDs and isolated roots; neither reference nor vault existed before enrollment",
      },
    }
  })
  // Same-service controls, when requested, use the real still-unenrolled processes, not a substitute for paired exchange.
  await plain(a, b)
  await homes.stop(second)
  await homes.stop(first)
  if (windows)
    await attempt(rows.refusal, async () => {
      const refusal = await peerHelper(homes, a, "enroll")
      if (
        refusal.code === 0 ||
        !refusal.stderr.includes("other accounts can write to the ancestor") ||
        (await entry(a.reference)) ||
        (await entry(homes.run.vault))
      )
        throw new Error("Ordinary enrollment did not report the unsafe ancestor without writes")
      return {
        value: undefined,
        proof: {
          observation: "Unmodified Windows stopped helper refused the scratch vault's ancestor chain",
          control: "The provisioned native home stayed stopped; no vault or enrollment reference was written",
          facts: { exit: refusal.code },
        },
      }
    })
  return { a, b }
}

type Installed = Awaited<ReturnType<typeof enrolledReference>>
async function enrollPair(homes: Homes, a: Home, b: Home, plan: ReturnType<typeof bootPlan>) {
  const left = await enrolledReference(homes, a, (await plan.enroll(a)).result)
  const right = await enrolledReference(homes, b, (await plan.enroll(b)).result)
  if (left.service === right.service || left.grant === right.grant)
    throw new Error("The two fresh homes must not share enrolled service/grant identity")
  return { a: left, b: right } satisfies Record<"a" | "b", Installed>
}

async function pair(homes: Homes, attempt: Attempt, model: Model | undefined, plain: (a: Home, b: Home) => Promise<void>) {
  const plan = bootPlan(homes)
  const { a, b } = await provision(homes, attempt, model, plain)
  return attempt(windows ? rows.instrumented : rows.ordinaryLinux, async () => {
    const { a: left, b: right } = await enrollPair(homes, a, b, plan)
    const first = await plan.boot(a)
    const second = await plan.boot(b)
    if (!first.binding || !second.binding || first.binding.id === second.binding.id)
      throw new Error("Expected two distinct enrolled native registrations")
    return {
      value: { a: { ...left, child: first }, b: { ...right, child: second }, plan },
      proof: {
        observation: windows
          ? "Two real helper grants, native boots and early lease/bootstrap observations through separate bun test children; the helper and composition both use fixture ancestry"
          : "Two real Linux helper grants and ordinary managed CLI native boots",
        control:
          "Matched stored root/vault/binding/service/grant and distinct service/grant/native registration IDs. Link outcome requires separate status and receipt cases",
        facts: { serviceA: digest(left.service), serviceB: digest(right.service) },
      },
    }
  })
}

const registryControlCase: Case = { id: "Fixture-Registry-Guard-Control", lane: "instrumented" }

async function registryControl(homes: Homes, model: Model, attempt: Attempt) {
  const linked = await pair(homes, attempt, model, async () => {})
  await attempt(registryControlCase, async () => {
    for (const side of ["a", "b"] as const) {
      const { home } = linked[side]
      const caller = await session(home, `Fixture Registry ${side}`)
      let call = 0
      await until(async () => {
        const status = await tool(home, side, caller, model, `FixtureRegistry${side}-${++call}`, "session_status", { mode: "peers" }, true)
        return meets({ links: "on" }, status.output) || undefined
      }, 30_000, `actual linked setup at ${side}`)
    }
    const anchor = linked.a.child
    const before = await probeRegistry(homes, anchor, windows)
    requireFact(before.result === "available", "The control registry was not free before the held window")
    const guard = await holdRegistry(homes, anchor, windows, 30_000)
    const during = await probeRegistry(homes, anchor, windows).finally(guard.release)
    const released = await guard.release()
    const after = await probeRegistry(homes, anchor, windows)
    await writeNew(path.join(homes.run.privateDir, "registry-guard-control.json"), { before, during, released, after })
    requireFact(during.result === "busy" && after.result === "available" && before.at <= released.heldAt &&
        released.heldAt <= during.at && during.at <= released.releasedAt && released.releasedAt <= after.at,
      "Actual native registry read did not distinguish the ordered free/held/free windows")
    return { value: undefined, proof: {
      observation: "A distinct owned fixture child acquired the real registry guard after both links were active and released it on IPC",
      control: "Separate native store probes saw available → Busy → available. No K attempt-count, H verdict or timing claim",
      facts: { before: before.result, during: during.result, after: after.result },
    } }
  })
}

const hEnrolled: Case = { id: "Fixture-H-Enrolled-Stopped", lane: windows ? "instrumented" : "ordinary" }
const hCase = (suite: InitialSuite): Case => ({
  id: initialCases[suite], lane: "instrumented",
  qualification: windows ? "Windows, instrumented (fixture ancestry and owned carrier)" : "ELF Linux, instrumented (owned carrier)",
})

function trancheCases(suite: InitialSuite): readonly Case[] {
  return [rows.provision, ...(windows ? [rows.refusal, rows.ordinaryWindows, rows.wrongOwner] : []), hEnrolled,
    ...(suite === "h-smoke" ? smokeComparisons(windows) : []), hCase(suite)]
}

async function trancheRun(homes: Homes, model: Model, attempt: Attempt, suite: InitialSuite, plan: ReturnType<typeof selectedPlan>) {
  const boot = bootPlan(homes)
  const { a, b } = await provision(homes, attempt, model, suite === "h-smoke"
    ? (home) => sameServiceControl(home, model, attempt) : async () => {})
  const installed = await attempt(hEnrolled, async () => {
    const value = await enrollPair(homes, a, b, boot)
    return { value, proof: {
      observation: "Both stopped helpers enrolled the exact fresh fixture homes",
      control: "Distinct service/grant IDs matched stored references; no enrolled home was started by this setup",
      facts: { a: digest(value.a.service), b: digest(value.b.service) },
    } }
  })
  const driver = new TrancheDriver(homes, model, installed)
  await attempt(hCase(suite), async () => {
    const verdict = await runInitialPlan(driver, plan, suite === "h-smoke" ? {
      async atLinkedPair() {
        const caller = await session(a, "Fixture H Comparison")
        await projectPolicyControl(a, model, attempt)
        await listenerOffControl(a, caller, model, attempt, async () => {
          await driver.stop("a")
          await driver.start("a", { listenerOff: true })
          await driver.running("a").carrier.cut("n.listener.before-bind")
        })
        await driver.stop("a")
        await driver.start("a")
      },
      async beforeFirstAStop() {
        await remoteStatusControl(a, model, attempt, foundSession(driver.sessions, "a.caller", "a").id,
          { service: installed.b.service, session: foundSession(driver.sessions, "b.holder", "b").id })
      },
    } : undefined)
    if (!verdict.pass) throw new Error(verdict.reason ?? "K's stopped-state verdict failed")
    return { value: undefined, proof: {
      observation: "The real managed-home plan, native tool turns and K's stopped-state verdict passed",
      control: "Exact owned cut actions and actual input/results, judged by K's separate plan and verdict; no offline seeds",
      facts: { checks: verdict.checks.length, ...(suite === "h-smoke" ? { cancelShape: driver.facts["cancel.shape"] } : {}) },
    } }
  })
}

async function execute(suite: Suite, file: string) {
  // Validate the complete requested K plan before allocating any fixture home or listening socket.
  const plan = initialSuite(suite) ? selectedPlan(suite) : undefined
  const run = await loadRun(file)
  const schedule = initialSuite(suite) ? trancheCases(suite)
    : suite === "pilot" ? [pilotCase] : [...pairCases(), ...(suite === "smoke" ? smokeCases(windows) :
      suite === "n-registry-control" ? [registryControlCase] : [])]
  const homes = new Homes(run)
  const observed: Receipt[] = []
  let model: Model | undefined
  let interrupted = false
  const checked = () => {
    if (interrupted) throw new Error("Qualification interrupted")
  }
  const interrupt = () => {
    interrupted = true
  }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  const attempt: Attempt = async (row, perform) => {
    try {
      checked()
      const { value, proof } = await perform()
      checked()
      observed.push({ id: row.id, lane: row.lane, result: "passed", ...proof })
      return value
    } catch (error) {
      observed.push({
        id: row.id,
        lane: row.lane,
        result: interrupted ? "invalidated" : "failed",
        observation: interrupted ? "Run interrupted" : "Assertion failed; see private case diagnostics",
      })
      await writeNew(path.join(run.privateDir, `${row.id}-failure.json`), {
        error: error instanceof Error ? error.stack : String(error),
      })
      throw error
    }
  }
  let unresolved = 0
  try {
    await writeNew(path.join(run.privateDir, "manifest.json"), {
      ...run,
      suite,
      schedule,
      runtime: Bun.version,
      platform: process.platform,
    })
    if (suite === "pilot") await attempt(pilotCase, async () => ({ value: undefined, proof: await pilot(homes) }))
    else if (suite === "pair") await pair(homes, attempt, undefined, async () => {})
    else {
      model = scriptedModel(run.ports.model)
      if (initialSuite(suite) && plan) await trancheRun(homes, model, attempt, suite, plan)
      else if (suite === "n-registry-control") await registryControl(homes, model, attempt)
      else await canonicalSmoke(homes, model, attempt, (plain) => pair(homes, attempt, model, plain))
      model.assertConsumed()
    }
  } catch (error) {
    await writeNew(path.join(run.privateDir, "failure.json"), {
      error: error instanceof Error ? error.stack : String(error),
    })
    // A setup/driver failure without a named case must invalidate any earlier pass, never fall through green.
    if (!observed.some((row) => row.result === "failed")) unresolved++
  } finally {
    if (model) {
      try {
        await writeNew(path.join(run.privateDir, "model.json"), await model.close())
      } catch {
        unresolved++
      }
    }
    try {
      unresolved += (await homes.close()).length
    } catch {
      unresolved++
    }
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
  const end = await fingerprint(run).catch(() => undefined)
  const report = await publish(run, schedule, observed, end, unresolved + Number(interrupted), [
    ...homes.passwords(),
    ...(model ? [{ kind: "text" as const, bytes: model.password }] : []),
    ...(await vaultCredentials(run)),
  ])
  console.log(
    JSON.stringify({
      suite,
      stable: report.stable,
      teardown: report.teardown,
      cases: report.result.map(({ id, result }) => ({ id, result })),
    }),
  )
  process.exitCode = report.complete ? 0 : 1
}

if (import.meta.main) {
  const [suite, file] = process.argv.slice(2)
  if ((suite !== "pilot" && suite !== "pair" && suite !== "smoke" && suite !== "n-registry-control" && !initialSuite(suite)) || !file)
    throw new Error("Expected a commissioned test suite and an explicit private fixture manifest")
  await execute(suite, file)
}
