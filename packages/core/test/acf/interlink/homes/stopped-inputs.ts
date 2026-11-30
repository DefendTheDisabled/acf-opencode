// CP-ocp-115 §28 for the canonical smoke: every verdict-bearing tool part and notice it read live is re-read from the
// stopped homes, and every live predicate it waited on is re-run, unchanged, on the stopped file. The live and stopped
// values must be exactly equal; a difference is a finding, never reconciled. Rows that registered an input are only
// provisional until the stopped row passes (cases.ts `settleProvisional`).
import { attestedRecord, type Attested, canonicalJSON, comparedLive, comparedStopped, liveNoticeFacts, type StoppedHome, stoppedAttestation } from "./assert"
import type { Home, Homes } from "./home"
import { writeNew } from "./manifest"
import type { Case } from "./report"
import { digest } from "./report"

type ToolCall = {
  readonly session: string
  readonly call: string
  readonly message: string
  readonly state: "completed" | "error"
  readonly output: string
  readonly metadata?: unknown
}

/**
 * When an input is re-read. `final`: once the smoke stops both homes. `pre-enrollment`: the provisioned homes stopped
 * before enrollment, for facts true only then (the same-service control's absent peer outbox).
 */
export type Phase = "pre-enrollment" | "final"

type Replay = {
  readonly name: string
  readonly live: string
  readonly check: (at: (home: Home) => Promise<StoppedHome>) => Promise<unknown>
  readonly project: (value: unknown) => unknown
}

type Input = { readonly row: string; readonly phase: Phase; readonly home: Home } & (
  | { readonly kind: "entry"; readonly entry: Attested }
  | { readonly kind: "replay"; readonly replay: Replay })

type Result = { readonly phase: Phase; readonly home: string; readonly kind: string; readonly name: string; readonly difference?: string;
  readonly live: string; readonly stopped: string | null; readonly detail?: unknown }

export class StoppedInputs {
  readonly #inputs: Input[] = []
  readonly #depends = new Set<string>()
  readonly #attested = new Map<Phase, { readonly results: readonly Result[] }>()

  get size() {
    return this.#inputs.length
  }

  /** Every row whose PASS rests on a recorded input: provisional until the stopped row passes. */
  dependents(): ReadonlySet<string> {
    return new Set([...this.#inputs.map((input) => input.row), ...this.#depends])
  }

  /** A row whose PASS reads only other recorded inputs: provisional on the same stopped row, with no input of its own. */
  depends(row: Case) {
    this.#depends.add(row.id)
  }

  /** A verdict-bearing tool result by its native identity (session, call, message), with the native tool name. */
  tool(row: Case, home: Home, name: string, tool: string, call: ToolCall, phase: Phase = "final") {
    this.#push({ row: row.id, phase, home, kind: "entry", entry: { kind: "tool", name, tool, session: call.session, call: call.call,
      message: call.message, state: call.state, output: call.output, ...(call.state === "completed" ? { metadata: call.metadata } : {}) } })
  }

  /** A verdict-bearing notice by its row ID, with the qualifiers the live selector checked, read through the stopped selector. */
  async notice(row: Case, home: Home, name: string, session: string, notice: { readonly id: string; readonly text: string }) {
    const facts = await liveNoticeFacts(home, notice.id)
    this.#push({ row: row.id, phase: "final", home, kind: "entry", entry: { kind: "notice", name, session, id: notice.id, text: notice.text, facts } })
  }

  /**
   * A live predicate the smoke waited on, re-run with the same arguments on the stopped file. It must hold there, and
   * the projection of its stopped result must equal the projection of its live result: the keyed identities and the
   * values the live check actually used, not whole rows whose mutable fields may legitimately advance.
   */
  replay<T>(row: Case, home: Home, name: string, live: T, check: (at: (home: Home) => Promise<StoppedHome>) => Promise<T>,
    project: (value: T) => unknown, phase: Phase = "final") {
    this.#push({ row: row.id, phase, home, kind: "replay", replay: { name, live: canonicalJSON(project(live)),
      check: check as (at: (home: Home) => Promise<StoppedHome>) => Promise<unknown>, project: project as (value: unknown) => unknown } })
  }

  #push(input: Input) {
    if (this.#attested.has(input.phase)) throw new Error(`A ${input.phase} input was recorded after that phase was re-read`)
    this.#inputs.push(input)
  }

  /** Re-read one phase's inputs from their stopped homes (each must be stopped now); records and returns its differences. */
  async attest(homes: Homes, phase: Phase, file: string) {
    if (this.#attested.has(phase)) throw new Error(`The ${phase} inputs were already re-read`)
    const inputs = this.#inputs.filter((input) => input.phase === phase)
    const results: Result[] = []
    // Every home a check reads is proved stopped once, through the owned stopped lane, before any read.
    const proved = new Map<Home, Promise<StoppedHome>>()
    const at = (home: Home) => {
      let found = proved.get(home)
      if (!found) proved.set(home, found = homes.offlineDatabase(home).then((stopped) => ({ home, stopped })))
      return found
    }
    for (const home of new Set(inputs.map((input) => input.home))) {
      const { stopped } = await at(home)
      const mine = inputs.filter((input) => input.home === home)
      const entries = mine.flatMap((input) => input.kind === "entry" ? [input.entry] : [])
      for (const result of entries.length ? stoppedAttestation(stopped, entries) : []) {
        const live = digest(canonicalJSON(comparedLive(result.entry)))
        results.push({ phase, home: home.name, kind: result.entry.kind, name: result.entry.name, difference: result.difference, live,
          stopped: result.stopped === undefined ? null : digest(canonicalJSON(comparedStopped(result.stopped))),
          ...(result.difference ? { detail: { entry: attestedRecord(result.entry), stopped: result.stopped } } : {}) })
      }
      for (const input of mine) {
        if (input.kind !== "replay") continue
        const { name, live, check, project } = input.replay
        let stoppedValue: string | null = null
        let difference: string | undefined
        try {
          stoppedValue = canonicalJSON(project(await check(at)))
          if (stoppedValue !== live) difference = "the stopped predicate's result differs from its live result"
        } catch (error) {
          difference = `the live predicate does not hold on the stopped file: ${error instanceof Error ? error.message : String(error)}`
        }
        results.push({ phase, home: home.name, kind: "replay", name, difference, live: digest(live),
          stopped: stoppedValue === null ? null : digest(stoppedValue),
          ...(difference ? { detail: { live: JSON.parse(live), stopped: stoppedValue === null ? null : JSON.parse(stoppedValue) } } : {}) })
      }
    }
    this.#attested.set(phase, { results })
    const differences = results.filter((result) => result.difference !== undefined).map((result) => `${result.name}: ${result.difference}`)
    await writeNew(file, {
      scope: `Each live-read smoke verdict input of phase ${phase}, re-read or re-run on its stopped home; live and stopped must be equal`,
      phase, count: results.length, differences: differences.length, results,
    })
    return { count: results.length, differences }
  }

  /** Every recorded phase re-read, and no difference anywhere. */
  settled() {
    const phases = new Set(this.#inputs.map((input) => input.phase))
    const missing = [...phases].filter((phase) => !this.#attested.has(phase))
    const differences = [...this.#attested.values()].flatMap(({ results }) =>
      results.filter((result) => result.difference !== undefined).map((result) => `${result.phase} ${result.name}: ${result.difference}`))
    const count = [...this.#attested.values()].reduce((total, { results }) => total + results.length, 0)
    return { missing, differences, count }
  }
}
