// CP-ocp-115 §2.6: the corpus's zone switch restores TZ exactly, and the zone control discriminates only where the
// renderings differ. Positives and confusable negatives, with native's own notice formatter, in a separate process.
import { expect, test } from "bun:test"
import path from "node:path"

type Outcome = { ok?: unknown; error?: string }
type Probe = {
  before: { value: string | null; zone: string }
  rendered: { target: string; zone: string }[]
  control: Record<"equal" | "differs" | "wrongZone" | "fixedLookalike" | "negativeText", Outcome>
  after: { value: string | null; zone: string }
}

function probe(tz: string | undefined): Probe {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (key !== "TZ" && value !== undefined) env[key] = value
  if (tz !== undefined) env.TZ = tz
  const child = Bun.spawnSync([process.execPath, "--no-env-file", path.join(import.meta.dir, "zone-control.probe.ts")],
    { cwd: path.join(import.meta.dir, "../../../.."), env, stdout: "pipe", stderr: "pipe" })
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return JSON.parse(child.stdout.toString()) as Probe
}

test("an absent TZ is deleted again, not set to the string 'undefined', and the default zone returns", () => {
  const result = probe(undefined)
  expect(result.before.value).toBeNull()
  expect(result.rendered.every((row) => row.zone === row.target)).toBe(true)
  expect(result.after).toEqual(result.before)
})

test("an explicit TZ is restored to its own value and zone", () => {
  const result = probe("America/New_York")
  expect(result.before).toEqual({ value: "America/New_York", zone: "America/New_York" })
  expect(result.after).toEqual(result.before)
})

test("an equal controller rendering is recorded as non-discriminating; a different offset is recorded as discriminating", () => {
  const { control } = probe(undefined)
  expect(control.equal.error).toBeUndefined()
  expect(control.equal.ok).toMatchObject({ child: "Europe/London", controller: "UTC", controllerDiscriminates: false,
    negative: { differs: true } })
  expect(control.differs.ok).toMatchObject({ child: "UTC", controller: "America/Chicago", controllerDiscriminates: true })
  expect(control.negativeText.ok).toBe(true)
})

test("a stored text from another zone fails, including a fixed-offset lookalike", () => {
  const { control } = probe(undefined)
  expect(control.wrongZone.error).toContain("writing child's zone")
  expect(control.fixedLookalike.error).toContain("writing child's zone")
})
