// CP-ocp-115: explicit functional lanes. H failure cases belong to their owning case adapters.
import { readFile } from "node:fs/promises"
import path from "node:path"
import { isServiceID } from "../../../../src/acf/interlink/network/format"
import { controlled, loadRun, peerHelper, pilot, pilotCase, vaultCredentials, workerObservations } from "./control"
import { type Home, Homes, type Owned } from "./home"
import { canonical, entry, fingerprint, object, writeNew } from "./manifest"
import { scriptedModel } from "./model"
import { digest, type Case, type Receipt, publish } from "./report"
import { canonicalSmoke, smokeCases } from "./smoke"

type Suite = "pilot" | "pair" | "smoke"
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

async function enrolledReference(homes: Homes, home: Home, result: unknown) {
  const reply = object(result)
  const ref = object(reply.reference)
  if (
    reply.type !== "enrolled" ||
    reply.reused !== false ||
    !isServiceID(ref.serviceID) ||
    typeof ref.homeGrantID !== "string" ||
    !/^grt_[A-Za-z0-9_-]{22}$/.test(ref.homeGrantID) ||
    typeof ref.homeRoot !== "string" ||
    path.relative(home.roots.home, ref.homeRoot) !== "" ||
    typeof ref.vault !== "string" ||
    path.relative(homes.run.vault, ref.vault) !== ""
  )
    throw new Error("Stopped helper did not return a fresh exact fixture reference")
  const stored = object(JSON.parse(await readFile(await canonical(home.reference, "file"), "utf8")))
  if (
    stored.serviceID !== ref.serviceID ||
    stored.homeGrantID !== ref.homeGrantID ||
    stored.bindingID !== ref.bindingID ||
    stored.homeRoot !== ref.homeRoot ||
    stored.vault !== ref.vault
  )
    throw new Error("Helper answer does not match the actual reference")
  return { home, service: ref.serviceID, grant: ref.homeGrantID }
}

async function pair(
  homes: Homes,
  attempt: Attempt,
  model: Model | undefined,
  plain: (a: Home, b: Home) => Promise<void>,
) {
  const plan = bootPlan(homes)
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
  return attempt(windows ? rows.instrumented : rows.ordinaryLinux, async () => {
    const left = await enrolledReference(homes, a, (await plan.enroll(a)).result)
    const right = await enrolledReference(homes, b, (await plan.enroll(b)).result)
    if (left.service === right.service || left.grant === right.grant)
      throw new Error("The two fresh homes must not share enrolled service/grant identity")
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

async function execute(suite: Suite, file: string) {
  const run = await loadRun(file)
  const schedule = suite === "pilot" ? [pilotCase] : [...pairCases(), ...(suite === "smoke" ? smokeCases(windows) : [])]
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
      await canonicalSmoke(homes, model, attempt, (plain) => pair(homes, attempt, model, plain))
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
  if ((suite !== "pilot" && suite !== "pair" && suite !== "smoke") || !file)
    throw new Error("Expected pilot, pair or smoke and an explicit private fixture manifest")
  await execute(suite, file)
}
