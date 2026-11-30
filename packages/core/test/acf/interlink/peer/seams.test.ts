// ACF: CP-ocp-113 slice 1, source checks: K-T-SEAMS' K-port part (2.21) and, from slice 8, its carrier part (CP-ocp-114
// 2.9); E2 S3's required surface, as types; K-T-MIGRATE's import check (C7) and K-T-LIVE (C14), the last against
// committed fixture bytes of native's table at dd5a, never a Git lookup.
import { describe, expect, test } from "bun:test"
import path from "node:path"
import Sqlite from "bun:sqlite"
import { getTableConfig } from "drizzle-orm/sqlite-core"
import type { NetworkInput } from "@opencode/core/acf/interlink/contract"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { doubles } from "./remote.fixtures"

const packages = path.resolve(import.meta.dir, "../../../../..")
const sources = await Promise.all(
  Array.from(new Bun.Glob("*/src/**/*.{ts,tsx}").scanSync({ cwd: packages })).map(async (file) => ({
    file: file.replaceAll("\\", "/"),
    text: await Bun.file(path.join(packages, file)).text(),
  })),
)
const own = (file: string) => file.startsWith("core/src/acf/interlink/")
/** A source's code with its block comments and whole-line comments removed: a comment names a call, it makes none. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
/** The top-level arguments of the call whose `(` is at `open`, split at commas outside brackets and strings. */
const argumentsAt = (text: string, open: number) => {
  const found: string[] = []
  let depth = 0
  let quote: string | undefined
  let start = open + 1
  for (let at = open; at < text.length; at++) {
    const char = text[at]
    if (quote !== undefined) {
      if (char === "\\") at++
      else if (char === quote) quote = undefined
    } else if (char === '"' || char === "'" || char === "`") quote = char
    else if ("([{".includes(char)) depth++
    else if (")]}".includes(char) && --depth === 0) {
      if (text.slice(start, at).trim() !== "") found.push(text.slice(start, at).trim())
      return found
    } else if (char === "," && depth === 1) {
      found.push(text.slice(start, at).trim())
      start = at + 1
    }
  }
  return found
}
const callsOf = (pattern: RegExp) =>
  sources.flatMap(({ file, text }) => {
    const body = code(text)
    return [...body.matchAll(pattern)].map((match) => ({
      file,
      arguments: argumentsAt(body, match.index + match[0].length - 1),
    }))
  })

describe("K-T-SEAMS, K's ports (CP-ocp-113 2.21)", () => {
  // CP-ocp-114's carrier (2.9) is the one way a test's controls reach K: `process.ts` forwards its `kernel` part. A
  // guard on that wiring: every production call of Interlink's `configured`, with its exact arguments. It is not a
  // proof about aliases or values built elsewhere; a new site, or a changed argument, fails it for review.
  test("Interlink's service is configured at two production sites: its default, and the carrier's forwarding", () => {
    const service = "core/src/acf/interlink/service.ts"
    const bare = sources
      .filter(({ file }) => file === service)
      .flatMap(({ text }) => {
        const body = code(text)
        return [...body.matchAll(/(?<![\w.])configured\(/g)]
          .filter((match) => !/function\s+$/.test(body.slice(Math.max(0, match.index - 12), match.index)))
          .map((match) => ({ file: service, arguments: argumentsAt(body, match.index + match[0].length - 1) }))
      })
    expect([...bare, ...callsOf(/AcfInterlink\.configured\(/g)]).toEqual([
      { file: service, arguments: [] },
      { file: "server/src/process.ts", arguments: ["{ enabled: true, network, test: lifecycle.test?.kernel }"] },
    ])
  })

  test("no production source fills the carrier: the command line starts the server with no test composition", () => {
    const naming = (pattern: RegExp) =>
      sources
        .filter(({ text }) => pattern.test(code(text)))
        .map(({ file }) => file)
        .sort()
    // The carrier's type and its two forwarders are the only production sources that name it, and the CLI's start is
    // the one that hands a lifecycle its `test`: the argument its own `run` was given.
    expect(naming(/\bInterlinkTestComposition\b/)).toEqual([
      "cli/src/server-process.ts",
      "server/src/interlink-test.ts",
      "server/src/process.ts",
    ])
    expect(naming(/\{\s*test\s*\}/)).toEqual(["cli/src/server-process.ts"])
    // Every production start passes `run` its options alone; the carrier is a programmatic test entry's argument.
    const runs = callsOf(/ServerProcess\.run\(/g)
    expect(runs.map((call) => call.file)).toEqual(["cli/src/commands/handlers/serve.ts"])
    for (const call of runs) expect(call.arguments).toHaveLength(1)
  })

  test("the cut names are read only inside Interlink's own files: no configuration, route or tool input names one", () => {
    const naming = sources.filter(({ text }) =>
      /["']k\.(branch|tx|claim|end|report|resume|publish|open|decision)\./.test(text),
    )
    expect(naming.length).toBeGreaterThan(0)
    for (const { file } of naming) expect(own(file)).toBe(true)
  })
})

describe("E2 S3: N's surface is required with an `active` fact, and refused with any other", () => {
  test("an active input missing a member does not type-check; the three fixed forms do", () => {
    const { network } = doubles()
    const { subscribe: _subscribe, ...incomplete } = network
    // @ts-expect-error: an `active` fact comes with N's whole surface.
    const missing: NetworkInput = incomplete
    const retired = { type: "retired", own: network.fact.own, endRecordID: "record-fixture", revokedAt: 0 } as const
    const failure = { cause: "not-active", observation: "disabled at startup (fixture)", since: 0 } as const
    const forms: NetworkInput[] = [
      network,
      { fact: retired },
      { fact: { type: "unavailable", failure: { ...failure, cause: "vault" } } },
      { fact: { type: "absent" }, dispatchState: () => ({ type: "off", failure }) },
    ]
    // @ts-expect-error: a proved end carries no surface.
    const seamed: NetworkInput = { fact: retired, ownServiceID: () => null }
    // @ts-expect-error: the marker's `absent` fact carries `dispatchState` alone.
    const marked: NetworkInput = { fact: { type: "absent" }, subscribe: () => () => {} }
    expect(Object.keys(missing)).not.toContain("subscribe")
    expect(forms.map((form) => form.fact.type)).toEqual(["active", "retired", "unavailable", "absent"])
    expect([seamed, marked].map((form) => Object.keys(form).length)).toEqual([2, 2])
  })
})

describe("K-T-MIGRATE's import check (C7 condition 1)", () => {
  test("only K's own files use K's declaration of `_acf_interlink`", () => {
    for (const { file, text } of sources)
      if (text.includes("PeerInterlinkTable")) expect(file.startsWith("core/src/acf/interlink/peer/")).toBe(true)
  })

  test("no relational query or `SELECT *` touches either declaration", () => {
    for (const { file, text } of sources) {
      if (!text.includes("_acf_interlink") && !text.includes("InterlinkTable")) continue
      expect({ file, star: /SELECT\s+\*\s+FROM\s+_acf_interlink/i.test(text) }).toEqual({ file, star: false })
      expect({ file, relational: /\.query\.\w*[Ii]nterlink/.test(text) }).toEqual({ file, relational: false })
    }
  })
})

// Native's live predicate and its partial index at dd5a (packages/core/src/acf/interlink/sql.ts:22,106,118), as bytes.
const DD5A_LIVE = "(admitted IN ('pending', 'admitted') OR (kind = 'task' AND state = 'open') OR owed IS NOT NULL)"
const DD5A_LIVE_INDEX = `CREATE INDEX _acf_interlink_live_idx ON _acf_interlink(id) WHERE ${DD5A_LIVE}`

describe("K-T-LIVE (C14)", () => {
  test("`LIVE` and both definitions of the live index are byte-equal to dd5a's", () => {
    expect(InterlinkSql.LIVE).toBe(DD5A_LIVE)
    const declared = getTableConfig(InterlinkSql.InterlinkTable).indexes.find(
      (entry) => entry.config.name === "_acf_interlink_live_idx",
    )
    // A raw predicate is one string chunk in the declared `where`.
    const chunks = (declared?.config.where?.queryChunks ?? []) as { value?: unknown }[]
    expect(chunks.map((chunk) => (typeof chunk.value === "string" ? chunk.value : "")).join("")).toBe(DD5A_LIVE)
  })

  test("on a migrated table the stage's and `loadedHolders`' reads still use the partial index", () => {
    const db = new Sqlite(":memory:")
    try {
      db.run(
        "CREATE TABLE _acf_interlink (id TEXT NOT NULL PRIMARY KEY, schema_version INTEGER NOT NULL, kind TEXT NOT NULL, notice TEXT, task TEXT, sender_session TEXT, sender_message TEXT, sender_call TEXT, sender_identity TEXT, recipient_session TEXT NOT NULL, created INTEGER NOT NULL, created_at INTEGER, payload TEXT, admitted TEXT NOT NULL, admitted_reason TEXT, enqueued_seq INTEGER, read_seq INTEGER, state TEXT, reason TEXT, owed TEXT, return_id TEXT, followups INTEGER NOT NULL, ends INTEGER, models TEXT, time_created INTEGER NOT NULL, time_admitted INTEGER, time_read INTEGER, time_closed INTEGER)",
      )
      db.run(DD5A_LIVE_INDEX)
      for (const [name, type] of InterlinkPeerTables.peerColumns)
        db.run(`ALTER TABLE _acf_interlink ADD COLUMN ${name} ${type}`)
      db.run(InterlinkPeerTables.PEER_INDEX)
      const stored = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = '_acf_interlink_live_idx'")
        .get()
      expect(stored?.sql).toBe(DD5A_LIVE_INDEX)
      const plan = (query: string) =>
        db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${query}`)
          .all()
          .map((row) => row.detail)
          .join(" | ")
      expect(plan(`SELECT id FROM _acf_interlink WHERE ${DD5A_LIVE} AND time_created < 5`)).toContain(
        "_acf_interlink_live_idx",
      )
      expect(
        plan(
          `SELECT DISTINCT recipient_session FROM _acf_interlink WHERE ${DD5A_LIVE} AND kind = 'task' AND state = 'open'`,
        ),
      ).toContain("_acf_interlink_live_idx")
    } finally {
      db.close()
    }
  })
})
