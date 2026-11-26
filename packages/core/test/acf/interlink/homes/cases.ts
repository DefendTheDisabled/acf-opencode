// CP-ocp-115: explicit functional lanes. H failure cases belong to their owning case adapters.
import path from "node:path"
import { copyPortSuites, isNSuite, isNthSuite, isSuite, ordinaryVaultSuite, preKSuites, type Suite } from "../../../../../cli/script/interlink-homes-suites"
import { meets } from "../peer/h/verdicts"
import { applyAccountVaultRelease, passedAsScored, planAccountVaultRelease, type Release } from "./account-vault"
import { requireFact, session, tool } from "./assert"
import { collectorCorpus, corpusRows, unrecordedLaunch, unrecordedRows } from "./collector-corpus"
import { passiveCorpusEvidence } from "./collector-passive"
import { controlled, enrolledReference, holdRegistry, liveIncarnation, loadRun, peerHelper, pilot, pilotCase, probeRegistry, signedFixtureAddress, vaultCredentials, workerObservations } from "./control"
import { type Home, Homes, type Owned, until } from "./home"
import { entry, fingerprint, writeNew } from "./manifest"
import { scriptedModel } from "./model"
import { nSchedule } from "./n-operands"
import { nRun } from "./n-suites"
import { nthSchedule } from "./nh-operands"
import { nthRun } from "./nh-suites"
import { digest, CaseInconclusive, type Case, type CaseArtifact, hasNamedFailure, type Receipt, publish, settleProvisional } from "./report"
import {
  canonicalSmoke, listenerOffControl, projectPolicyControl, remoteStatusControl, sameServiceControl, smokeCases,
  smokeComparisons, smokeStoppedGate,
} from "./smoke"
import { StoppedInputs } from "./stopped-inputs"
import { TrancheDriver, runInitialPlan } from "./tranche"
import { foundSession, initialCases, initialSuite, outcomeItem, selectedPlan, type InitialSuite } from "./tranche-operands"

type Model = ReturnType<typeof scriptedModel>
export type Pass = Pick<Receipt, "observation" | "control" | "facts">
export type Attempt = <A>(row: Case, perform: () => Promise<{ value: A; proof: Pass }>) => Promise<A>
export type Enrolled = { readonly home: Home; readonly service: string; readonly grant: string; child: Owned }
export type Pair = { readonly a: Enrolled; readonly b: Enrolled; readonly plan: ReturnType<typeof bootPlan> }
/** The same-service control on the unenrolled homes; it may return a read to run once both are stopped again. */
type Plain = (a: Home, b: Home) => Promise<void | (() => Promise<void>)>
const windows = process.platform === "win32"
/** The canonical smoke's collector row, NOT RUN in every smoke (its own suite exports it). */
const corpusRowId = "Fixture-Collector-Corpus"

const rows = {
  provision: { id: "Fixture-Plain-Provision", lane: "ordinary" },
  refusal: { id: "Fixture-Windows-Ordinary-Scratch-Refusal", lane: "ordinary" },
  instrumented: { id: "Fixture-Windows-Enrolled-Positive-Fixture-Ancestry", lane: "instrumented" },
  ordinaryWindows: {
    id: "Fixture-Windows-Enrolled-Positive-Ordinary",
    lane: "ordinary",
    missing: "MISSING: runs only in the ordinary custody smoke (smoke-ordinary), on an account-folder vault",
  },
  wrongOwner: {
    id: "Fixture-Windows-Wrong-Vault-Owner",
    lane: "ordinary",
    missing: "MISSING: an object owned by another account needs an elevated step; not commissioned",
  },
  ordinaryLinux: { id: "Fixture-Linux-Enrolled-Positive-Ordinary", lane: "ordinary" },
  // The ordinary custody smoke's end-to-end row (the old MISSING ID), and its teardown retirement of A's grant. The
  // account-folder vault itself is released after the run, from its verified evidence (the launcher's step).
  ordinarySmoke: {
    id: "Fixture-Windows-Ordinary-Smoke", lane: "ordinary", qualification: "Windows, ordinary (account-folder vault)",
    missing: "MISSING: the ordinary smoke did not complete on this pair",
  },
  vaultRetired: {
    id: "Fixture-Windows-Ordinary-Vault-Retirement", lane: "ordinary",
    missing: "NOT RUN: the smoke did not complete, so A's grant was not retired here",
  },
} as const satisfies Record<string, Case>

/** Windows' ordinary custody run: an account-folder vault, ordinary boots and helpers, N's real ancestor walk. */
const ordinaryVault = (homes: Homes) => homes.run.vaultParent !== undefined

function pairCases(): readonly Case[] {
  return windows
    ? [rows.provision, rows.refusal, rows.instrumented, rows.ordinaryWindows, rows.wrongOwner]
    : [rows.provision, rows.ordinaryLinux]
}

function bootPlan(homes: Homes) {
  const probes = new WeakMap<Owned, ReturnType<typeof controlled>>()
  const instrumented = windows && !ordinaryVault(homes)
  return {
    async boot(home: Home) {
      if (!instrumented) return homes.start(home)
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
      return peerHelper(homes, home, "enroll", { fixtureAncestry: instrumented })
    },
    retire(home: Home, grant: string) {
      return peerHelper(homes, home, "retire", { fixtureAncestry: instrumented, grant })
    },
  }
}

async function provision(
  homes: Homes,
  attempt: Attempt,
  model: Model | undefined,
  plain: Plain,
  s74Project?: true,
) {
  const { a, b, first, second } = await attempt(rows.provision, async () => {
    const a = await homes.create(
      "FixtureA",
      homes.run.ports.a,
      model?.config("a") ?? { interlink: { enabled: true } },
      { projectControl: model !== undefined, s74Project },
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
  const stoppedRead = await plain(a, b)
  await homes.stop(second)
  await homes.stop(first)
  // Facts true only before enrollment are re-read here, from the two still-unenrolled homes, now stopped.
  if (stoppedRead) await stoppedRead()
  // The refusal is the scratch vault's; an account-folder vault's chain is safe, so this enroll would succeed.
  if (windows && !ordinaryVault(homes))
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

async function pair(homes: Homes, attempt: Attempt, model: Model | undefined, plain: Plain) {
  const plan = bootPlan(homes)
  const { a, b } = await provision(homes, attempt, model, plain)
  const ordinary = ordinaryVault(homes)
  return attempt(windows ? (ordinary ? rows.ordinaryWindows : rows.instrumented) : rows.ordinaryLinux, async () => {
    const { a: left, b: right } = await enrollPair(homes, a, b, plan)
    const first = await plan.boot(a)
    const second = await plan.boot(b)
    if (!first.binding || !second.binding || first.binding.id === second.binding.id)
      throw new Error("Expected two distinct enrolled native registrations")
    return {
      value: { a: { ...left, child: first }, b: { ...right, child: second }, plan },
      proof: {
        observation: ordinary
          ? "Setup only: two real ordinary Windows helper grants in the account-folder fixture vault, on N's real ancestor walk, and two ordinary managed CLI native boots; links and exchange are the smoke rows' and the ordinary smoke row's"
          : windows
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
const addressControlCase: Case = {
  id: "Fixture-Signed-Address-Control", lane: "instrumented",
  qualification: windows ? "Windows, instrumented (fixture ancestry and stopped signer)" : "ELF Linux, instrumented (stopped fixture signer)",
}

async function linkedStatus(home: Home, side: "a" | "b", model: Model, prefix: string) {
  const caller = await session(home, `${prefix} Fixture`)
  let call = 0
  await until(async () => {
    const status = await tool(home, side, caller, model, `${prefix}-${++call}`, "session_status", { mode: "peers" }, true)
    return meets({ links: "on" }, status.output) || undefined
  }, 30_000, `actual linked setup at ${side}`)
}

async function registryControl(homes: Homes, model: Model, attempt: Attempt) {
  const linked = await pair(homes, attempt, model, async () => {})
  await attempt(registryControlCase, async () => {
    for (const side of ["a", "b"] as const) await linkedStatus(linked[side].home, side, model, `FixtureRegistry${side}`)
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

async function addressControl(homes: Homes, model: Model, attempt: Attempt) {
  const { a, b, plan } = await pair(homes, attempt, model, async () => {})
  await attempt(addressControlCase, async () => {
    await linkedStatus(a.home, "a", model, "FixtureAddressA")
    await linkedStatus(b.home, "b", model, "FixtureAddressB")
    const liveA = await liveIncarnation(homes, a.child)
    const refusedLive = await signedFixtureAddress(homes, b.child, b, { step: "conflict-below" }).then(
      () => false, (cause: unknown) => cause instanceof Error && cause.message === "Expected the latest exact, cleanly stopped managed fixture",
    )
    requireFact(refusedLive, "The fixture tried to use a signer's live managed home")
    await homes.stop(b.child)
    const record = (file: string, result: unknown) => writeNew(path.join(homes.run.privateDir, file), result)
    const below = await signedFixtureAddress(homes, b.child, b, { step: "conflict-below" })
    await record("address-control-below.json", below)
    const top = await signedFixtureAddress(homes, b.child, b, { step: "conflict-top" })
    await record("address-control-top.json", top)
    const restore = await signedFixtureAddress(homes, b.child, b, {
      step: "restore-higher", conflict: { pointer: top.top, revision: top.issuedVersion, records: top.after.records },
    })
    await record("address-control-restore.json", restore)
    const keep = await liveIncarnation(homes, a.child)
    requireFact(below.after.state === "valid" && below.added.length === 2 && below.pointer === below.top &&
        BigInt(below.issuedVersion) + 1n === BigInt(top.issuedVersion) && below.after.generation === top.before.generation &&
        top.after.state === "held" && top.after.records.includes(top.pointer) &&
        top.after.records.includes(top.added[0]) && top.pointer === below.pointer && top.pointer === top.top &&
        top.after.generation === restore.before.generation && restore.after.state === "valid" &&
        restore.top === restore.added[0] && restore.top !== top.pointer && BigInt(restore.issuedVersion) === BigInt(top.issuedVersion) + 1n &&
        below.after.admission === top.after.admission && top.after.admission === restore.after.admission &&
        new Set([below, top, restore].map((receipt) => `${receipt.pid}/${receipt.born}`)).size === 3 &&
        liveA.pid === keep.pid && liveA.born === keep.born,
      "The real signed-address sequence lost a generation, admission, exact child, or confusable negative")
    const restarted = await plan.boot(b.home)
    await linkedStatus(b.home, "b", model, "FixtureAddressRestored")
    const after = await liveIncarnation(homes, restarted)
    requireFact(after.pid !== b.child.process.pid || after.born !== b.child.birth?.born, "Expected a new real B incarnation")
    await record("address-control-incarnations.json", { before: liveA, after: keep, restartedB: after, refusedLive })
    return { value: undefined, proof: {
      observation: "N's stopped B signer and guarded publisher produced a verified held view, then a valid higher version on the same B admission",
      control: "Two genuinely signed lower-version records left the top valid. The harness refused live B before spawning a signer. A stayed running; only the stopped helper's native N reread is scored",
      facts: { below: below.after.state, top: top.after.state, after: restore.after.state, admission: digest(top.after.admission) },
    } }
  })
}

const hEnrolled: Case = { id: "Fixture-H-Enrolled-Stopped", lane: windows ? "instrumented" : "ordinary" }
const hCase = (suite: InitialSuite): Case => ({
  id: initialCases[suite], lane: "instrumented",
  qualification: windows ? "Windows, instrumented (fixture ancestry and owned carrier)" : "ELF Linux, instrumented (owned carrier)",
})
const passiveExportCase: Case = { ...hCase("h-passive"), id: "Fixture-Collector-Passive-Fact" }

function trancheCases(suite: InitialSuite): readonly Case[] {
  return [rows.provision, ...(windows ? [rows.refusal, rows.ordinaryWindows, rows.wrongOwner] : []), hEnrolled,
    ...(suite === "h-smoke" ? smokeComparisons(windows) : []), hCase(suite), ...(suite === "h-passive" ? [passiveExportCase] : [])]
}

async function trancheRun(homes: Homes, model: Model, attempt: Attempt, suite: InitialSuite, plan: ReturnType<typeof selectedPlan>): Promise<Readonly<Record<string, CaseArtifact>>> {
  const boot = bootPlan(homes)
  const { a, b } = await provision(homes, attempt, model, suite === "h-smoke"
    ? (home) => sameServiceControl(home, model, attempt) : async () => {}, suite === "h-s74" ? true : undefined)
  const installed = await attempt(hEnrolled, async () => {
    const value = await enrollPair(homes, a, b, boot)
    return { value, proof: {
      observation: "Both stopped helpers enrolled the exact fresh fixture homes",
      control: "Distinct service/grant IDs matched stored references; no enrolled home was started by this setup",
      facts: { a: digest(value.a.service), b: digest(value.b.service) },
    } }
  })
  const driver = new TrancheDriver(homes, model, installed, plan.case)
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
    if (verdict.inconclusive) throw new CaseInconclusive(verdict.inconclusive)
    if (!verdict.pass) throw new Error(verdict.reason ?? "K's stopped-state verdict failed")
    return { value: undefined, proof: {
      observation: "The real managed-home plan, native tool turns and K's stopped-state verdict passed",
      control: "Exact owned cut actions and actual input/results, judged by K's separate plan and verdict; " +
        (verdict.seeded.length ? "one named stopped-fixture seed, not an observed native close" : "no offline seeds"),
      facts: { checks: verdict.checks.length, seeds: verdict.seeded.length,
        ...(driver.facts["cancel.shape"] ? { cancelShape: driver.facts["cancel.shape"] } : {}) },
    } }
  })
  if (suite !== "h-passive") return {}
  const data = await attempt(passiveExportCase, async () => {
    const stopped = driver.snapshots.a
    const text = driver.status.delivered
    requireFact(stopped && typeof text === "string", "Missing the same H run's stopped passive observation")
    const evidence = await passiveCorpusEvidence(homes, a, stopped, {
      item: outcomeItem(driver.metadata, "note"), caller: foundSession(driver.sessions, "a.caller", "a").id, text,
    })
    return {
      value: { platform: process.platform, qualification: passiveExportCase.qualification, source: homes.run.start, ...evidence },
      proof: {
        observation: "Exported the genuine native stored notice from this stopped fixture",
        control: "The actual accepted second-attempt outbox named exactly this unwaking native row. No new producer or collector verdict",
        facts: { storedNoticeSha256: evidence.storedNotice.dataSha256 },
      },
    }
  })
  return { "Fixture-Collector-Passive.json": { caseID: passiveExportCase.id, data } }
}

// CP-ocp-115 §2.6: the collector corpus's genuine producers, on the same provisioned and enrolled pair as the H cases.
type CorpusSuite = "corpus" | "corpus-unrecorded"
const corpusSuite = (suite: Suite): suite is CorpusSuite => suite === "corpus" || suite === "corpus-unrecorded"
const corpusCases = (suite: CorpusSuite): readonly Case[] => [rows.provision,
  ...(windows ? [rows.refusal, rows.ordinaryWindows, rows.wrongOwner] : []), hEnrolled,
  ...Object.values(suite === "corpus" ? corpusRows : unrecordedRows)]

async function corpusRun(homes: Homes, model: Model, attempt: Attempt, suite: CorpusSuite) {
  const boot = bootPlan(homes)
  const { a, b } = await provision(homes, attempt, model, async () => {})
  const installed = await attempt(hEnrolled, async () => {
    const value = await enrollPair(homes, a, b, boot)
    return { value, proof: {
      observation: "Both stopped helpers enrolled the exact fresh fixture homes",
      control: "Distinct service/grant IDs matched stored references; no enrolled home was started by this setup",
      facts: { a: digest(value.a.service), b: digest(value.b.service) },
    } }
  })
  const parties = {
    a: { home: installed.a.home, service: installed.a.service },
    b: { home: installed.b.home, service: installed.b.service },
  }
  return suite === "corpus" ? collectorCorpus(homes, model, attempt, parties) : unrecordedLaunch(homes, model, attempt, parties)
}

/**
 * The ordinary custody smoke's end-to-end row, once `canonicalSmoke` has returned: the same fresh ordinary pair passed
 * its setup and every applicable smoke row, linked statuses and the stopped re-read included. Corpus stays NOT RUN.
 */
async function ordinarySmokePassed(attempt: Attempt, observed: readonly Receipt[]) {
  await attempt(rows.ordinarySmoke, async () => {
    const needed = [rows.provision, rows.ordinaryWindows, ...smokeCases(true, true).filter((row) => row.missing === undefined)]
    const missing = needed.filter((row) => !observed.some((seen) => seen.id === row.id && seen.lane === row.lane && seen.result === "passed"))
    requireFact(!missing.length, `The ordinary smoke lacks passed rows: ${missing.map((row) => row.id).join(", ")}`)
    return { value: undefined, proof: {
      observation: "On this run's fresh ordinary pair: ordinary grants and boots, both linked statuses, every canonical exchange row and the stopped re-read passed",
      control: "One run, one pair, no fixture ancestry; the collector corpus is its own suite and stays NOT RUN here",
      facts: { rows: needed.length },
    } }
  })
}

/**
 * The ordinary custody smoke's teardown row, after every smoke row passed: retire A's grant with the ordinary stopped
 * helper (the smoke's retirement row already retired B's). `Homes` refuses a helper for a live home.
 */
async function retireOrdinaryA(homes: Homes, attempt: Attempt, enrolled: Pair | undefined) {
  await attempt(rows.vaultRetired, async () => {
    requireFact(enrolled !== undefined, "The ordinary smoke returned without its enrolled pair")
    const { a } = enrolled
    const before = Date.now()
    const retired = await peerHelper(homes, a.home, "retire", { grant: a.grant })
    requireFact(
      retired.code === 0 && retired.result?.type === "retired" && retired.result.homeGrantID === a.grant &&
        retired.result.serviceID === a.service && typeof retired.result.endRecordID === "string" &&
        typeof retired.result.revokedAt === "number" && Number.isSafeInteger(retired.result.revokedAt) &&
        retired.result.revokedAt >= before,
      "The ordinary stopped helper did not return A's matching retirement",
    )
    await writeNew(path.join(homes.run.privateDir, "vault-retirement-a.json"), {
      at: Date.now(), homeGrantID: retired.result.homeGrantID, serviceID: retired.result.serviceID,
      endRecordID: retired.result.endRecordID, revokedAt: retired.result.revokedAt,
    })
    return { value: undefined, proof: {
      observation: "The ordinary stopped helper retired A's grant in the account-folder fixture vault",
      control: "B's grant was retired by the smoke's own retirement row; both homes were stopped by the stopped re-read row",
      facts: { a: digest(a.grant), b: digest(enrolled.b.grant), exit: retired.code },
    } }
  })
}

async function execute(suite: Suite, file: string) {
  // Validate the complete requested K plan before allocating any fixture home or listening socket.
  const plan = initialSuite(suite) ? selectedPlan(suite) : undefined
  const run = await loadRun(file, suite === ordinaryVaultSuite)
  // A pre-K source is part of exactly K's downgrade runs: verified at allocation, named nowhere else.
  if ((run.prek !== undefined) !== preKSuites.includes(suite)) throw new Error("The pre-K source belongs to K's downgrade suites only")
  // The copy home's fresh port is allocated with the run, before any home exists, and only for K's copy plans and
  // H-NO-TEST-HOME's beside copy.
  if ((run.ports.copy !== undefined) !== copyPortSuites.includes(suite)) throw new Error("The copy port belongs to the copy suites only")
  const schedule = suite === ordinaryVaultSuite
    ? [rows.provision, rows.ordinaryWindows, rows.wrongOwner, ...smokeCases(true, true), rows.ordinarySmoke, rows.vaultRetired]
    : initialSuite(suite) ? trancheCases(suite) : corpusSuite(suite) ? corpusCases(suite)
    : isNSuite(suite) ? [rows.provision, ...(windows ? [rows.refusal, rows.ordinaryWindows, rows.wrongOwner] : []),
      ...nSchedule(suite, windows)]
    : isNthSuite(suite) ? nthSchedule(suite, windows)
    : suite === "pilot" ? [pilotCase] : [...pairCases(), ...(suite === "smoke" ? smokeCases(windows) :
      suite === "n-registry-control" ? [registryControlCase] : suite === "n-address-control" ? [addressControlCase] : [])]
  const homes = new Homes(run)
  const observed: Receipt[] = []
  let artifacts: Readonly<Record<string, CaseArtifact>> = {}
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
      const inconclusive = error instanceof CaseInconclusive ? error.message : undefined
      observed.push({
        id: row.id,
        lane: row.lane,
        result: interrupted || inconclusive ? "invalidated" : "failed",
        observation: interrupted ? "Run interrupted" : inconclusive ?? "Assertion failed; see private case diagnostics",
        ...(inconclusive ? { invalidation: inconclusive } : {}),
      })
      await writeNew(path.join(run.privateDir, `${row.id}-${inconclusive ? "inconclusive" : "failure"}.json`), {
        error: error instanceof Error ? error.stack : String(error),
      })
      throw error
    }
  }
  let unresolved = 0
  // The canonical smoke's live rows are provisional on its stopped re-read row (CP-ocp-115 §28).
  let smokeInputs: StoppedInputs | undefined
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
      if (initialSuite(suite) && plan) artifacts = await trancheRun(homes, model, attempt, suite, plan)
      else if (corpusSuite(suite)) artifacts = await corpusRun(homes, model, attempt, suite)
      else if (suite === "n-registry-control") await registryControl(homes, model, attempt)
      else if (suite === "n-address-control") await addressControl(homes, model, attempt)
      else if (isNSuite(suite)) {
        const scripted = model
        await nRun(suite, {
          homes, model: scripted, attempt,
          provision: () => provision(homes, attempt, scripted, async () => {}),
          plan: bootPlan(homes),
          linked: (home, side, prefix) => linkedStatus(home, side, scripted, prefix),
        })
      } else if (isNthSuite(suite)) {
        const plan = bootPlan(homes)
        await nthRun(suite, { homes, model, attempt, enroll: (home) => plan.enroll(home) })
      } else {
        let enrolled: Pair | undefined
        await canonicalSmoke(homes, model, attempt, async (plain) => (enrolled = await pair(homes, attempt, model, plain)),
          smokeInputs = new StoppedInputs())
        // Reached only when every smoke row passed: B's grant was retired by the retirement row, and both homes stopped.
        if (suite === ordinaryVaultSuite) {
          await ordinarySmokePassed(attempt, observed)
          await retireOrdinaryA(homes, attempt, enrolled)
        }
      }
      model.assertConsumed()
    }
  } catch (error) {
    await writeNew(path.join(run.privateDir, "failure.json"), {
      error: error instanceof Error ? error.stack : String(error),
    })
    // A setup/driver failure without a named case must invalidate any earlier pass, never fall through green.
    if (!hasNamedFailure(observed, error)) unresolved++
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
  // K's downgrade suites also depend on the pre-K checkout: re-fingerprint it at exit; missing or changed invalidates.
  const prekEnd = run.prek ? await fingerprint({ ...run, build: run.prek.build }).catch(() => undefined) : undefined
  const scored = smokeInputs ? settleProvisional(observed, smokeStoppedGate, smokeInputs.dependents()) : observed
  const report = await publish(run, schedule, scored, end, unresolved + Number(interrupted), [
    ...homes.passwords(),
    ...(model ? [{ kind: "text" as const, bytes: model.password }] : []),
    ...(await vaultCredentials(run)),
  ], artifacts, prekEnd)
  // The ordinary custody smoke releases its own account-folder vault last (CP-ocp-115 32): after the report is
  // published (its credential scan reads the vault's keys), and only when the run passed as scored: stable provenance,
  // nothing unresolved at teardown, and every scheduled row passed, wrong-owner MISSING and the corpus NOT RUN alone
  // excepted. A failed or unfinished run keeps its vault for the owner's decision. An intent record, written once
  // before the first deletion, names exactly what will be removed; the terminal record follows. An intent with no
  // readable terminal record means the outcome is unknown, never permission to release again.
  let vaultRelease: Release | undefined
  if (suite === ordinaryVaultSuite && run.vaultParent !== undefined) {
    const kept = (reason: string, error?: unknown): Release => ({ outcome: "kept", reason, problems: [], planned: [], removed: [],
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }) })
    if (!passedAsScored(report, schedule.map((row) => row.id), rows.wrongOwner.id, corpusRowId)) vaultRelease = kept("the run did not pass as scored; the vault is kept for the owner's decision")
    else {
      try {
        const plan = await planAccountVaultRelease(run.vaultParent, run.vault)
        if (!plan.problems.length)
          await writeNew(path.join(run.results, "vault-release-intent.json"), { at: Date.now(), parent: run.vaultParent, vault: run.vault,
            planned: plan.planned.map((item) => path.relative(plan.parent, item.path)) })
        vaultRelease = await applyAccountVaultRelease(plan)
      } catch (error) {
        vaultRelease = kept("error before any effect", error)
      }
    }
    await writeNew(path.join(run.results, "vault-release.json"), { at: Date.now(), parent: run.vaultParent, vault: run.vault, ...vaultRelease })
  }
  console.log(
    JSON.stringify({
      suite,
      stable: report.stable,
      teardown: report.teardown,
      cases: report.result.map(({ id, result }) => ({ id, result })),
      ...(vaultRelease ? { vaultRelease: vaultRelease.outcome } : {}),
    }),
  )
  process.exitCode = report.complete && (!vaultRelease || vaultRelease.outcome === "removed") ? 0 : 1
}

if (import.meta.main) {
  const [suite, file] = process.argv.slice(2)
  if (!isSuite(suite) || !file)
    throw new Error("Expected a commissioned test suite and an explicit private fixture manifest")
  await execute(suite, file)
}
