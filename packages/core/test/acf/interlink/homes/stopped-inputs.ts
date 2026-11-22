// CP-ocp-115 §28 for the canonical smoke: every verdict-bearing tool part and notice it read live is re-read from the
// stopped homes; the live and stopped values must be exactly equal, and a difference is a finding, never reconciled.
import { offline, type KRows } from "../peer/h/read"
import { attestedRecord, type Attested, canonicalJSON, liveNoticeFacts, stoppedAttestation } from "./assert"
import type { Home, Homes } from "./home"
import { writeNew } from "./manifest"
import { digest } from "./report"

type ToolCall = {
  readonly session: string
  readonly call: string
  readonly message: string
  readonly state: "completed" | "error"
  readonly output: string
  readonly metadata?: unknown
}

export class StoppedInputs {
  readonly #entries: { readonly home: Home; readonly entry: Attested }[] = []
  readonly #rows: { readonly home: Home; readonly name: string; readonly check: (rows: KRows) => boolean }[] = []

  get size() {
    return this.#entries.length + this.#rows.length
  }

  /** A K-row fact the smoke asserted live, re-checked on the home's stopped K rows (`offline`). */
  rows(home: Home, name: string, check: (rows: KRows) => boolean) {
    this.#rows.push({ home, name, check })
  }

  /** A verdict-bearing tool result by its native identity (session, call, message), with the native tool name. */
  tool(home: Home, name: string, tool: string, call: ToolCall) {
    this.#entries.push({ home, entry: { kind: "tool", name, tool, session: call.session, call: call.call, message: call.message,
      state: call.state, output: call.output, ...(call.state === "completed" ? { metadata: call.metadata } : {}) } })
  }

  /** A verdict-bearing notice by its row ID, with the qualifiers the live selector checked, read through the stopped selector. */
  async notice(home: Home, name: string, session: string, notice: { readonly id: string; readonly text: string }) {
    const facts = await liveNoticeFacts(home, notice.id)
    this.#entries.push({ home, entry: { kind: "notice", name, session, id: notice.id, text: notice.text, facts } })
  }

  /** Every recorded input, re-read from its stopped home (each home must be stopped); writes the record, returns counts. */
  async attest(homes: Homes, file: string) {
    const results = []
    const rowResults: { home: string; name: string; difference: string | undefined }[] = []
    const homesUsed = new Set([...this.#entries.map(({ home }) => home), ...this.#rows.map(({ home }) => home)])
    for (const home of homesUsed) {
      const database = await homes.offlineDatabase(home)
      const entries = this.#entries.filter((value) => value.home === home).map(({ entry }) => entry)
      if (entries.length) results.push(...stoppedAttestation(database, entries).map((result) => ({ home: home.name, ...result })))
      const checks = this.#rows.filter((value) => value.home === home)
      if (!checks.length) continue
      const rows = offline(database)
      for (const { name, check } of checks) {
        let difference: string | undefined
        try {
          difference = check(rows) ? undefined : "the stopped K rows do not hold the live fact"
        } catch (error) {
          difference = `malformed stopped K rows: ${error instanceof Error ? error.message : String(error)}`
        }
        rowResults.push({ home: home.name, name, difference })
      }
    }
    const differences = [
      ...results.filter((result) => result.difference !== undefined).map(({ entry, difference }) => `${entry.name}: ${difference}`),
      ...rowResults.filter((result) => result.difference !== undefined).map(({ name, difference }) => `${name}: ${difference}`),
    ]
    await writeNew(file, {
      scope: "Each live-read smoke verdict input re-read from its stopped home; the live and stopped values must be equal",
      count: results.length + rowResults.length, differences: differences.length,
      entries: results.map(({ home, entry, stopped, difference }) => ({ home, kind: entry.kind, name: entry.name, difference,
        live: digest(canonicalJSON(attestedRecord(entry))), stopped: stopped === undefined ? null : digest(canonicalJSON(stopped)),
        ...(difference ? { entry: attestedRecord(entry), stopped } : {}) })),
      rows: rowResults,
    })
    return { count: results.length + rowResults.length, differences }
  }
}
