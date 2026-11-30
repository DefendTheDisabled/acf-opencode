// ACF: CP-ocp-114 (manual A11 qualification; explicit owned root/output, no live homes or test-speed assertions).
import { Effect, Exit } from "effect"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { parseArgs } from "node:util"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { address, attach, candidate, publish, storeFixture } from "./store.fixtures.js"
import { observePermit, withDriver, withSnapshot } from "./store-driver.fixtures.js"
import type { StoreFixture } from "./store.fixtures.js"
import type { Driver, PermitSpan } from "./store-driver.fixtures.js"

const limits = { ordinaryP95Ms: 5, ordinaryMaxMs: 50, nearMaxMs: 250, absoluteFailMs: 1000 }
type Sample = {
  nativePermitMs: number
  peerPermitMs: number
  addedPermitMs: number
  pairedPermitDeltaMs: number
  synchronousValidityMs: number
  nativePermitWaiterMs: number
  peerPermitWaiterMs: number
}
const byteLength = (value: unknown) => Buffer.byteLength(InterlinkNetworkCodec.canonical(value))
function summary(values: number[]) {
  if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error("Invalid measurement series")
  const sorted = [...values].sort((a, b) => a - b)
  return {
    count: sorted.length,
    min: sorted[0],
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted[sorted.length - 1],
    total: sorted.reduce((a, b) => a + b, 0),
  }
}

function nearRegistry(f: StoreFixture) {
  const records: Record<string, unknown> = { ...f.profile.records }
  const issuedHashes = [...f.profile.issuedHashes]
  let used = byteLength(f.registry)
  let count = 0
  let latest: ReturnType<typeof address> | null = null
  while (used < InterlinkNetworkStore.MAX_REGISTRY_BYTES - 32768) {
    const record = address(f, f.b, (count + 1).toString(), 42001)
    const cost = byteLength(record) + byteLength(record.id) * 2 + 4
    if (used + cost > InterlinkNetworkStore.MAX_REGISTRY_BYTES - 16384) break
    records[record.id] = record
    issuedHashes.push(record.id)
    used += cost
    latest = record
    count++
  }
  if (!latest) throw new Error("Near-cap fixture contains no address history")
  const next = candidate(f, (profile) => ({
    ...profile,
    records,
    issuedHashes,
    addresses: { ...profile.addresses, [f.b.serviceID]: latest.id },
    counters: { ...profile.counters, [`address:${f.context}:${f.b.serviceID}`]: count.toString() },
  }))
  const bytes = byteLength(next)
  if (bytes > InterlinkNetworkStore.MAX_REGISTRY_BYTES || bytes < InterlinkNetworkStore.MAX_REGISTRY_BYTES - 65536)
    throw new Error(`Near-cap fixture escaped its predetermined byte range: ${bytes}`)
  publish(f, next)
  return { bytes, historyRecords: count }
}

function ordinaryRegistry(f: StoreFixture) {
  const records = { ...f.profile.records },
    issuedHashes = [...f.profile.issuedHashes]
  const addresses = { ...f.profile.addresses },
    counters = { ...f.profile.counters }
  for (const [index, item] of [f.a, f.b].entries()) {
    for (let version = 1; version <= 3; version++) {
      const record = address(f, item, version.toString(), 42000 + index)
      records[record.id] = record
      issuedHashes.push(record.id)
      addresses[item.serviceID] = record.id
      counters[`address:${f.context}:${item.serviceID}`] = version.toString()
    }
  }
  publish(
    f,
    candidate(f, (profile) => ({ ...profile, records, issuedHashes, addresses, counters })),
  )
}

type Calibration = "none" | "validity" | "body"
function calibrationDelay() {
  const deadline = performance.now() + 20
  while (performance.now() < deadline) {
    /* Explicit manual metrology control, never production or an automatic speed test. */
  }
}
async function measure(driver: Driver, f: StoreFixture, samples: number, intervalMs: number, calibration: Calibration) {
  const provider = attach(f)
  const permitSpans: PermitSpan[] = []
  const restore = observePermit(driver, permitSpans)
  const series: Sample[] = []
  let pending: Promise<number> | undefined
  const contender = () => {
    const start = performance.now()
    pending = Effect.runPromise(driver.client.unsafe("SELECT 1")).then(() => performance.now() - start)
  }
  const body = Effect.sync(() => {
    if (calibration === "body") calibrationDelay()
  }).pipe(Effect.andThen(driver.db.run("INSERT OR REPLACE INTO fixture (id) VALUES (1)")), Effect.asVoid)
  const run = async (peer: boolean) => {
    let synchronous = 0
    const startIndex = permitSpans.length
    const value = peer
      ? withSnapshot(
          driver,
          Effect.suspend(() => {
            contender()
            const start = performance.now()
            return provider.validity(f.b.serviceID, f.context).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (calibration === "validity") calibrationDelay()
                  synchronous = performance.now() - start
                }),
              ),
            )
          }),
          (snapshot) =>
            snapshot.value.type === "valid"
              ? body
              : Effect.die(new Error("Qualification lost verified local authority")),
        )
      : driver.db
          .transaction(() => Effect.sync(contender).pipe(Effect.andThen(body)), { behavior: "immediate" })
          .pipe(Effect.orDie)
    const exit = Effect.runSyncExit(value)
    if (!Exit.isSuccess(exit))
      throw new Error("The uncontended driver/validity path became asynchronous or failed", { cause: exit })
    if (exit.value !== undefined) throw new Error("Qualification sampled an unverified or contended registry")
    if (!pending) throw new Error("The permit-waiter instrument did not start")
    const wait = await pending
    const span = permitSpans[startIndex]
    if (permitSpans.length !== startIndex + 1 || !span || !Number.isFinite(span.end) || span.end < span.start)
      throw new Error("The real permit instrument did not bracket exactly one transaction")
    if (peer && synchronous <= 0)
      throw new Error("The synchronous-validity instrument did not discriminate the peer path")
    if (!peer && synchronous !== 0) throw new Error("Native-only control unexpectedly sampled N")
    return { permit: span.end - span.start, wait, synchronous }
  }
  const started = performance.now()
  try {
    for (let index = 0; index < samples; index++) {
      // Alternate order to expose cache/load bias instead of always giving the peer the warmed second run.
      const first = await run(index % 2 === 1)
      const second = await run(index % 2 === 0)
      const native = index % 2 === 1 ? second : first,
        peer = index % 2 === 1 ? first : second
      series.push({
        nativePermitMs: native.permit,
        peerPermitMs: peer.permit,
        // The direct N span is a lower bound on what N adds under the permit; baseline IO noise cannot subtract it.
        addedPermitMs: Math.max(peer.permit - native.permit, peer.synchronous),
        pairedPermitDeltaMs: peer.permit - native.permit,
        synchronousValidityMs: peer.synchronous,
        nativePermitWaiterMs: native.wait,
        peerPermitWaiterMs: peer.wait,
      })
      if (intervalMs) await Bun.sleep(Math.max(0, started + (index + 1) * intervalMs - performance.now()))
    }
  } finally {
    restore()
  }
  const wallMs = performance.now() - started
  const added = series.map((sample) => sample.addedPermitMs)
  const addedSorted = [...added].sort((a, b) => a - b)
  return {
    wallMs,
    spansPerMinute: (samples * 60000) / wallMs,
    addedPermit: {
      min: addedSorted[0],
      p50: addedSorted[Math.ceil(samples * 0.5) - 1],
      p95: addedSorted[Math.ceil(samples * 0.95) - 1],
      max: addedSorted[samples - 1],
    },
    nativePermit: summary(series.map((sample) => sample.nativePermitMs)),
    peerPermit: summary(series.map((sample) => sample.peerPermitMs)),
    synchronousValidity: summary(series.map((sample) => sample.synchronousValidityMs)),
    nativePermitWaiter: summary(series.map((sample) => sample.nativePermitWaiterMs)),
    peerPermitWaiter: summary(series.map((sample) => sample.peerPermitWaiterMs)),
    permitWaiterBlockedMsPerMinute:
      (series.reduce((sum, sample) => sum + sample.peerPermitWaiterMs, 0) * 60000) / wallMs,
    synchronousBlockedMsPerMinute:
      (series.reduce((sum, sample) => sum + sample.synchronousValidityMs, 0) * 60000) / wallMs,
    additionalPermitWaiterBlockedMsPerMinute:
      (series.reduce((sum, sample) => sum + sample.peerPermitWaiterMs - sample.nativePermitWaiterMs, 0) * 60000) /
      wallMs,
    series,
  }
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    root: { type: "string" },
    output: { type: "string" },
    samples: { type: "string", default: "120" },
    interval: { type: "string", default: "500" },
    nearSamples: { type: "string", default: "20" },
    calibration: { type: "string", default: "none" },
  },
})
if (!values.root || !values.output || !isAbsolute(values.root) || !isAbsolute(values.output))
  throw new Error("--root and --output must be explicit absolute owned paths")
const samples = Number(values.samples),
  interval = Number(values.interval),
  nearSamples = Number(values.nearSamples)
const calibration = values.calibration
if (calibration !== "none" && calibration !== "validity" && calibration !== "body")
  throw new Error("Invalid calibration mode")
if (![samples, interval, nearSamples].every(Number.isSafeInteger) || samples < 1 || interval < 0 || nearSamples < 1)
  throw new Error("Invalid probe counts")
const owner = JSON.parse(await readFile(join(values.root, "owner.json"), "utf8"))
if (owner.credentials !== true || !owner.session || !owner.project)
  throw new Error("The run root must already have a credential-aware ownership marker")
const fixtureRoot = join(values.root, "fixtures")
await mkdir(fixtureRoot) // A second run must get a new owned root, not overwrite a fixture store.
const setupStart = performance.now()
const f = await storeFixture(fixtureRoot)
try {
  ordinaryRegistry(f)
  const ordinaryBytes = byteLength(f.registry)
  const fixturePreparationMs = performance.now() - setupStart
  const result = await withDriver(join(f.pathsA.data, "fixture-driver.db"), (driver) =>
    Effect.promise(async () => {
      const ordinary = await measure(driver, f, samples, interval, calibration)
      const nearInput = nearRegistry(f)
      const near = await measure(driver, f, nearSamples, 0, calibration)
      const limitsSatisfied =
        ordinary.addedPermit.p95 <= limits.ordinaryP95Ms &&
        ordinary.addedPermit.max <= limits.ordinaryMaxMs &&
        near.peerPermit.max <= limits.nearMaxMs &&
        near.synchronousValidity.max <= limits.nearMaxMs &&
        [
          ordinary.peerPermit.max,
          ordinary.synchronousValidity.max,
          near.peerPermit.max,
          near.synchronousValidity.max,
        ].every((span) => span < limits.absoluteFailMs)
      const qualification = calibration === "none"
      const calibrationMatched = qualification
        ? null
        : calibration === "validity"
          ? ordinary.addedPermit.p95 > limits.ordinaryP95Ms
          : ordinary.addedPermit.p95 <= limits.ordinaryP95Ms && ordinary.addedPermit.max <= limits.ordinaryMaxMs
      return {
        qualification,
        pass: qualification ? limitsSatisfied : null,
        limitsSatisfied,
        calibration: {
          mode: calibration,
          expected: qualification
            ? null
            : calibration === "validity"
              ? "ordinary-added-p95-over-limit"
              : "ordinary-added-within-limits-despite-slow-shared-body",
          matched: calibrationMatched,
        },
        limits,
        runtime: {
          platform: process.platform,
          arch: process.arch,
          bun: Bun.version,
          revision: Bun.revision,
          binarySHA256: createHash("sha256")
            .update(await readFile(process.execPath))
            .digest("hex"),
        },
        fixturePreparationMs,
        input: { ordinaryBytes, ordinaryAddressRecords: 6, ...nearInput, samples, interval, nearSamples },
        ordinary,
        near,
        nextPhaseCandidate: near.synchronousValidity.max > 100,
      }
    }),
  )
  await writeFile(values.output, `${JSON.stringify(result, null, 2)}\n`)
  console.log(
    JSON.stringify({
      pass: result.pass,
      qualification: result.qualification,
      calibration: result.calibration,
      limitsSatisfied: result.limitsSatisfied,
      ordinary: {
        p95: result.ordinary.addedPermit.p95,
        max: result.ordinary.addedPermit.max,
        syncMax: result.ordinary.synchronousValidity.max,
        spansPerMinute: result.ordinary.spansPerMinute,
        permitWaiterBlockedMsPerMinute: result.ordinary.permitWaiterBlockedMsPerMinute,
        synchronousBlockedMsPerMinute: result.ordinary.synchronousBlockedMsPerMinute,
      },
      near: {
        bytes: result.input.bytes,
        permitMax: result.near.peerPermit.max,
        syncMax: result.near.synchronousValidity.max,
      },
    }),
  )
  if (result.qualification ? !result.pass : !result.calibration.matched) process.exitCode = 2
} finally {
  f.vault.close()
}
