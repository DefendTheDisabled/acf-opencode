import { createHash, createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto"
import path from "node:path"
import { canonical, hashFile, type Fingerprint, type Lane, type Run, writeNew } from "./manifest"

export type Result = "passed" | "failed" | "not-run" | "unsupported" | "invalidated"
export type Case = { readonly id: string; readonly lane: Lane; readonly missing?: string; readonly qualification?: string }
type Fact = string | number | boolean | null
export type Receipt = {
  readonly id: string
  readonly lane: Lane
  readonly result: Result
  readonly observation: string
  readonly qualification?: string
  readonly control?: string
  readonly facts?: Readonly<Record<string, Fact>>
  readonly invalidation?: string
}

export type CaseArtifact = { readonly caseID: string; readonly data: unknown }

/** No verdict can be drawn from this run; the scorecard may not call it a failure or promote any artifact. */
export class CaseInconclusive extends Error {}

/** A named inconclusive is not an unexplained runner/teardown loss; all real cleanup failures are still counted. */
export function hasNamedFailure(observed: readonly Receipt[], error: unknown) {
  return observed.some((row) => row.result === "failed" || (error instanceof CaseInconclusive &&
    row.result === "invalidated" && row.invalidation === error.message))
}

/**
 * CP-ocp-115 §28: live PASS rows stand only once their stopped re-read row passed. If that gate row failed, was
 * invalidated or never ran, each dependent PASS is invalidated: not a failure (its live check held), not credit (its
 * stopped equal was never shown). Rows not in `dependents`, and every non-PASS row, are unchanged.
 */
export function settleProvisional(observed: readonly Receipt[], gate: string, dependents: ReadonlySet<string>): Receipt[] {
  const gated = observed.find((row) => row.id === gate)
  if (gated?.result === "passed") return [...observed]
  const why = gated ? `the stopped re-read ${gate} ${gated.result}` : `the stopped re-read ${gate} was not reached`
  return observed.map((row): Receipt => row.result === "passed" && row.id !== gate && dependents.has(row.id)
    ? { id: row.id, lane: row.lane, result: "invalidated", observation: `Live PASS withdrawn: ${why}`, invalidation: why }
    : row)
}

export function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

function valid(start: Fingerprint, end: Fingerprint | undefined) {
  return end?.clean && start.clean && start.pin === end.pin && start.tree === end.tree && start.runtime === end.runtime
}

/**
 * The source pairs a run's result depends on: the build under test and, for K's downgrade suites, the separately
 * verified pre-K checkout. Each must be clean and unchanged from allocation to exit (CP-ocp-115 §2.1), or no row passes.
 */
export type Provenance = {
  readonly start: Fingerprint
  readonly end?: Fingerprint
  readonly prek?: { readonly pin: string; readonly start: Fingerprint; readonly end?: Fingerprint }
  readonly unresolved: number
}

export function score(schedule: readonly Case[], observed: readonly Receipt[], provenance: Provenance) {
  if (!schedule.length || new Set(schedule.map((item) => item.id)).size !== schedule.length)
    throw new Error("Schedule must name distinct cases")
  const indexed = new Map<string, Receipt>()
  for (const row of observed) {
    const item = schedule.find((candidate) => candidate.id === row.id)
    if (item?.lane !== row.lane || indexed.has(row.id)) throw new Error("Unexpected, wrong-lane or duplicate case")
    if (row.result === "passed" && (!row.control?.trim() || !row.observation.trim()))
      throw new Error("Passing case must name observed fact and comparison")
    indexed.set(row.id, row)
  }
  const prek = provenance.prek
  const stable = Boolean(valid(provenance.start, provenance.end)) &&
    (prek === undefined || Boolean(valid(prek.start, prek.end) && prek.start.pin === prek.pin))
  const result = schedule.map((item): Receipt => {
    const label = item.qualification ? { qualification: item.qualification } : {}
    const row = indexed.get(item.id)
    if (!row)
      return { id: item.id, lane: item.lane, result: "not-run", observation: item.missing ?? "No case receipt", ...label }
    if (row.result === "passed" && (!stable || provenance.unresolved !== 0))
      return { ...row, ...label, result: "invalidated", invalidation: "Source/runtime or teardown not verified" }
    return { ...row, ...label }
  })
  return { stable, result, complete: result.every((row) => row.result === "passed") }
}

export type OwnedCredential = { readonly kind: "text" | "private-key"; readonly bytes: Uint8Array | string }

function representations(item: OwnedCredential) {
  const raw = Buffer.from(item.bytes)
  if (raw.length < 16) throw new Error("Credential scan requires exact, nontrivial generated values")
  const value = raw.toString("utf8")
  const rawForms = [raw]
  const textForms = item.kind === "text" ? [value] : []
  if (item.kind === "private-key") {
    const key = value.startsWith("-----BEGIN PRIVATE KEY-----")
      ? createPrivateKey(raw)
      : createPrivateKey({ key: raw, format: "der", type: "pkcs8" })
    const seed = key.export({ format: "jwk" })
    if (seed.crv !== "Ed25519" || !seed.d || Buffer.from(seed.d, "base64url").length !== 32)
      throw new Error("Owned fixture key is not Ed25519")
    const pem = String(key.export({ format: "pem", type: "pkcs8" }))
    textForms.push(pem, pem.replace(/\r?\n/g, "\r\n"))
    rawForms.push(
      Buffer.from(seed.d, "base64url"),
      key.export({ format: "der", type: "pkcs8" }),
      ...textForms.map((form) => Buffer.from(form)),
    )
  }
  return [
    ...rawForms.flatMap((form) => [
      form,
      Buffer.from(form.toString("base64")),
      Buffer.from(form.toString("base64url")),
      Buffer.from(form.toString("hex")),
      Buffer.from(form.toString("hex").toUpperCase()),
    ]),
    ...textForms.map((form) => Buffer.from(JSON.stringify(form).slice(1, -1))),
    ...(item.kind === "text" ? [Buffer.from(Buffer.from(`opencode:${value}`).toString("base64"))] : []),
  ]
}

export function containsOwnedCredential(bytes: Uint8Array, credentials: readonly OwnedCredential[]) {
  const haystack = Buffer.from(bytes)
  return credentials.some((credential) => representations(credential).some((needle) => haystack.includes(needle)))
}

export async function publish(
  run: Pick<Run, "root" | "results" | "start" | "prek">,
  schedule: readonly Case[],
  observed: readonly Receipt[],
  end: Fingerprint | undefined,
  unresolved: number,
  credentials: readonly OwnedCredential[],
  artifacts: Readonly<Record<string, CaseArtifact>> = {},
  prekEnd?: Fingerprint,
) {
  if (run.prek === undefined && prekEnd !== undefined) throw new Error("A pre-K end fingerprint needs the run's pre-K source")
  const prek = run.prek && { pin: run.prek.pin, start: run.prek.start, end: prekEnd }
  const scorecard = score(schedule, observed, { start: run.start, end, unresolved, ...(prek ? { prek } : {}) })
  if (observed.some((row) => row.result === "passed") && !credentials.some((item) => item.kind === "text"))
    throw new Error("Missing owned password inventory for a passing case")
  // Controls are not exported; a public key resembles the corresponding secret but must not hit.
  const planted = randomBytes(32).toString("base64url")
  const pair = generateKeyPairSync("ed25519")
  const privateDer = pair.privateKey.export({ type: "pkcs8", format: "der" })
  const controls: readonly OwnedCredential[] = [
    { kind: "text", bytes: planted },
    { kind: "private-key", bytes: privateDer },
  ]
  if (
    !containsOwnedCredential(Buffer.from(JSON.stringify({ planted })), controls) ||
    !containsOwnedCredential(Buffer.from(String(pair.privateKey.export({ type: "pkcs8", format: "pem" }))), controls) ||
    containsOwnedCredential(pair.publicKey.export({ type: "spki", format: "der" }), controls)
  )
    throw new Error("Credential scan calibration failed")
  const serialized = new Map(
    Object.entries(artifacts).flatMap(([name, { caseID, data }]) => {
      if (!/^Fixture-[a-zA-Z0-9-]+\.json$/.test(name)) throw new Error("Invalid public evidence name")
      const producer = scorecard.result.find((row) => row.id === caseID)
      if (!producer) throw new Error("Public evidence must name a scheduled producing case")
      // An invalidated, unsupported or missing row can leave private diagnostics, not a native corpus export.
      return producer.result === "passed" ? [[name, `${JSON.stringify(data, null, 2)}\n`] as const] : []
    }),
  )
  const report = {
    platform: process.platform,
    arch: process.arch,
    bun: Bun.version,
    start: run.start,
    end,
    ...(prek ? { prek } : {}),
    provenanceScope: "Checked tracked source, Git worktree status and Bun bytes, not ignored dependencies",
    teardown: {
      unresolved,
      scope: "Direct child exit, home port and registration; vault/descendants need case evidence",
    },
    credentialScan: { calibrated: true, values: credentials.length },
    ...scorecard,
    artifacts: Object.fromEntries([...serialized].map(([name, text]) => [name, digest(text)])),
  }
  serialized.set("report.json", `${JSON.stringify(report, null, 2)}\n`)
  const needles = credentials.flatMap(representations) // Validate all inventory entries, even if some would match first.
  if ([...serialized.values()].some((text) => needles.some((needle) => Buffer.from(text).includes(needle))))
    throw new Error("Owned credential found in public output; no result written")
  if ((await canonical(run.results, "folder")) !== (await canonical(run.root, "folder")) + path.sep + "results")
    throw new Error("Public output folder changed")
  for (const [name, text] of serialized) {
    const file = path.join(run.results, name)
    await writeNew(file, JSON.parse(text))
    if ((await hashFile(file)) !== digest(text)) throw new Error("Public output readback mismatch")
  }
  return report
}
