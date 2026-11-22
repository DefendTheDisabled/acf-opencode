// CP-ocp-115: bounded operands for the commissioned K plan runs. No I/O or launch on import.
import { initialCases, type InitialSuite } from "../../../../../cli/script/interlink-homes-suites"
import { plans, type Arg, type Args, type Home as PlannedHome, type Plan, type Step } from "../peer/h/plans"
import type { Observation } from "../peer/h/verdicts"
import type { Side } from "./model"

export { initialCases, type InitialSuite }
type FixtureSession = { readonly side: Side; readonly id: string }
type ResolvedArg = string | number | boolean

const failureFacts = {
  "a.prepass.failed": { case: initialCases["h-nh1-failed"], cut: "k.branch.after-prepass", hits: 2 },
  "a.storage.failed": { case: initialCases["h-nh1-recovered"], cut: "k.branch.after-storage", hits: 1 },
} as const

export function failureFact(name: string) {
  if (name !== "a.prepass.failed" && name !== "a.storage.failed")
    throw new Error(`Uncommissioned plan fact ${name}`)
  return { name, ...failureFacts[name] }
}

export function initialSuite(input: string): input is InitialSuite {
  return Object.hasOwn(initialCases, input)
}

export function selectedSide(home: PlannedHome): Side {
  if (home === "a" || home === "b") return home
  throw new Error("This tranche proof does not commission a copy home")
}

export function listenerLossSide(name: Plan["case"]): Side | undefined {
  if (name === "K-FI-NH11 (h)") return "a"
  if (name === "K-FI-NH11 (i)" || name === "K-FI-NH11 (i) control" || name === "K-FI-R1M1 restart") return "b"
}

export function isR1m1(name: Plan["case"]) {
  return name === "K-FI-R1M1 restart" || name === "K-FI-R1M1 no candidate" || name === "K-FI-R1M1 no change"
}

export function isH2d(name: Plan["case"]) {
  return name === "K-FI-H2d off" || name === "K-FI-H2d linked" || name === "K-FI-H2d held" || name === "K-FI-H2d control"
}

/** Refuse an extended plan before allocating homes rather than partially acting on a later tranche. */
export function selectedPlan(suite: InitialSuite): Plan {
  const allowed = new Set<Step["step"]>([
    "start", "stop", "helper", "session", "reply", "unhold", "call", "settle", "until", "reached", "release", "read", "fact",
  ])
  if (suite === "h-retry" || suite === "h-retry-control") allowed.add("notice")
  if (suite === "h-retry") for (const step of ["store-hold", "store-release", "elapse"] as const) allowed.add(step)
  if (suite === "h-passive" || suite === "h-passive-control") for (const step of ["prompt", "notices"] as const) allowed.add(step)
  if (suite === "h-passive") for (const step of ["arm", "store-hold", "store-release", "notice"] as const) allowed.add(step)
  const plan = plans[initialCases[suite]]
  const loss = listenerLossSide(plan.case)
  if (loss) allowed.add("n-off")
  if (loss === "b" && !isR1m1(plan.case)) for (const step of ["arm", "prompt"] as const) allowed.add(step)
  if (isH2d(plan.case)) for (const step of ["mark", "count", "elapse"] as const) allowed.add(step)
  if (suite === "h-h2d-held") allowed.add("conflict")
  if (suite === "h-end-restart-grace") for (const step of ["clock", "elapse"] as const) allowed.add(step)
  if (isR1m1(plan.case)) {
    for (const step of ["endpoint", "elapse", "notices"] as const) allowed.add(step)
    if (suite === "h-r1m1-restart") allowed.add("notice")
    const endpoints = plan.steps.filter((step) => step.step === "endpoint")
    if (endpoints.length !== 2 || endpoints[0]?.home !== "b" || endpoints[1]?.home !== "b" ||
      endpoints[0].as !== "b.endpoint.before" || endpoints[1].as !== "b.endpoint.after")
      throw new Error("Expected the two ordered B issued-listener witnesses")
  }
  if (!plan.setup.a || !plan.setup.b || plan.setup.copy || plan.judgedOn)
    throw new Error("Expected the separately executed two-home plan")
  const losses = plan.steps.filter((step) => step.step === "n-off")
  if (loss && (losses.length !== 1 || losses[0]?.home !== loss || losses[0].as !== `${loss}.off`))
    throw new Error("Expected one loss of the commissioned home's issued listener")
  const facts: ReturnType<typeof failureFact>[] = []
  for (const step of plan.steps) {
    if (!allowed.has(step.step)) throw new Error(`Step ${step.step} is outside this tranche proof`)
    if ("home" in step) selectedSide(step.home)
    if (step.step === "helper" && (step.action !== "retire" || step.background || step.when))
      throw new Error("Only synchronous stopped fixture retirement is commissioned")
    if (step.step === "fact") facts.push(failureFact(step.name))
    if ((step.step === "store-hold" || step.step === "store-release") && step.as !== "guard")
      throw new Error("No commissioned guard with that name")
    if (step.step === "arm") {
      const claim = suite === "h-passive" && step.home === "a" && step.cut.cut === "k.claim.after-commit"
      const decision = loss === "b" && step.home === "b" && step.cut.cut === "k.decision.before-gate"
      if ((!claim && !decision) || step.cut.action !== "hold" || step.cut.fire !== "once")
        throw new Error("Expected only the commissioned first-claim or receiver-decision hold")
    }
    if (step.step === "notice" || step.step === "notices") {
      const item = step.item === "note" || step.item === "queued"
      const r1 = isR1m1(plan.case) && (suite === "h-r1m1-restart"
        ? step.item === "t" && step.contains === "but its return was not delivered" &&
          step.as === (step.step === "notice" ? "told" : "told.count")
        : step.step === "notices" && step.item === undefined && step.contains === "Reconciled with" && step.as === "rounds")
      if (step.home !== "a" || step.session !== "a.caller" || !(isR1m1(plan.case) ? r1 : item))
        throw new Error("No exact native notice proof for this plan operand")
    }
    if (step.step === "count" && (step.home !== "a" || !step.since || (step.cut !== "k.worker.after-scan" && step.cut !== "n.store.validity-return")))
      throw new Error("Expected H2d's exact A worker or validity-return cut after a mark")
    if (step.step === "conflict" && (step.home !== "b" || step.action !== "equivocate" || step.as !== "held"))
      throw new Error("Expected only H2d's stopped B top address conflict")
  }
  const bootCuts = plan.steps.flatMap((step) => step.step === "start" && step.home === "a" ? step.boot?.cuts ?? [] : [])
  const rule = bootCuts[0]
  const hold = suite === "h-nh1-held" ? "k.branch.after-storage" : suite === "h-nh11-h" ? "k.open.before-cut" : undefined
  if (hold && !(bootCuts.length === 1 && rule?.cut === hold && rule.action === "hold" && rule.fire === "once"))
    throw new Error("Expected K's held plan at the commissioned boot cut")
  if (suite === "h-nh1-failed" || suite === "h-nh1-recovered") {
    const fact = facts[0]
    if (facts.length !== 1 || fact?.case !== plan.case || bootCuts.length !== 1 || rule?.cut !== fact.cut || rule.action !== "fail" || rule.fire !== "every")
      throw new Error("Expected K's exact failure fact and matching every-hit cut on A")
  } else if (facts.length) throw new Error("This plan does not request failure-count facts")
  return plan
}

export function foundSession(sessions: ReadonlyMap<string, FixtureSession>, name: string, side?: Side) {
  const session = sessions.get(name)
  if (!session || (side !== undefined && side !== session.side))
    throw new Error(`Missing planned session ${name} on its assigned home`)
  return session
}

export function outcomeItem(metadata: Observation["metadata"], name: string) {
  const id = metadata[name]?.id
  if (typeof id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(id))
    throw new Error(`No actual native tool-success item ID for ${name}`)
  return id
}

function scalar(
  arg: Arg,
  observation: Pick<Observation, "facts" | "metadata">,
  sessions: ReadonlyMap<string, FixtureSession>,
): ResolvedArg {
  if (typeof arg !== "object") return arg
  if ("session" in arg) return foundSession(sessions, arg.session).id
  if ("item" in arg) return outcomeItem(observation.metadata, arg.item)
  const fact = Object.hasOwn(observation.facts, arg.fact) ? observation.facts[arg.fact] : undefined
  if (fact === null || fact === undefined) throw new Error(`No recorded fixture fact ${arg.fact}`)
  return fact
}

export function resolvePlanArgs(
  args: Args,
  observation: Pick<Observation, "facts" | "metadata">,
  sessions: ReadonlyMap<string, FixtureSession>,
) {
  return Object.fromEntries(
    Object.entries(args).map(([name, value]) => [
      name,
      Array.isArray(value)
        ? (value as readonly Arg[]).map((item) => scalar(item, observation, sessions))
        : scalar(value as Arg, observation, sessions),
    ]),
  ) as Record<string, ResolvedArg | readonly ResolvedArg[]>
}
