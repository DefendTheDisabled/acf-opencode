// ACF: CP-ocp-113 slice 8 (the guard-fitness review's finding 6; K 8.2; N 16.2: no silent truncation). B's `query
// list`: running roots first, every one read; idle roots by last activity, paged from the last session listed through
// the store's keyset, at most 200 rows read per request; `nextAfter` names only a listed session; a read that ends
// before the page fills says `partial`, and `partial` is absent otherwise. Hidden roots are top-level sessions in a
// project with Interlink off, the review's case. Every answer passes N's codec. Synthetic IDs only.
import { expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { InterlinkNetworkCodec } from "@opencode/core/acf/interlink/network/codec"
import type { QueryAnswer, QueryPeerObservation } from "@opencode/core/acf/interlink/network/contract"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import type { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { configuration, execution, location, party, withDir } from "../harness"
import { fixtures } from "../network/contract.fixtures"
import { located } from "./harness"
import { CONTEXT, member, setup } from "./receive.fixtures"

type List = Extract<QueryAnswer, { kind: "list" }>

const NOW = Date.now()
const off = { ...configuration, interlink: { enabled: false } }

/** Two loaded Locations: Interlink on (its roots listed) and off (its roots hidden from every other service). */
const homes = (on: string, hidden: string) =>
  Effect.gen(function* () {
    const shown = yield* location(on)
    const unshown = yield* location(hidden, off)
    // Loads both, so each root is judged loaded, as a service with these projects open judges it.
    const first = (yield* party(shown, "principal")).session.id
    const firstHidden = (yield* party(unshown, "principal")).session.id
    return { shown, unshown, first, firstHidden }
  })

/** A top-level session whose last activity is `age` before now; or, given an ID, that session moved there. */
const root = (where: Location.Ref, age: number, existing?: string) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { db } = yield* Database.Service
    const id = existing ?? (yield* sessions.create({ location: where, agent: Agent.ID.make("principal") })).id
    yield* db
      .update(SessionTable)
      .set({ time_updated: NOW - age })
      .where(eq(SessionTable.id, id as never))
      .run()
      .pipe(Effect.orDie)
    return id as string
  })

/** `count` hidden roots, each older than the last by a millisecond, starting at `age`. */
const hiddenRun = (where: Location.Ref, age: number, count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) => root(where, age + index),
    {
      discard: true,
    },
  )

/** B's answer to `list`, passed through N's codec, and its encoded bytes. */
const lister = (made: Effect.Success<ReturnType<typeof setup>>) => (after: string | null, limit: number) =>
  Effect.gen(function* () {
    const observation: QueryPeerObservation = yield* made.queryPart.query(member, CONTEXT, {
      kind: "list",
      after: after as never,
      limit,
    })
    InterlinkNetworkCodec.body(InterlinkNetworkCodec.QueryPeerObservation, observation)
    if (observation.type !== "answer" || observation.answer.kind !== "list") throw new Error("not a list answer")
    return { answer: observation.answer as List, encoded: JSON.stringify(observation) }
  })
const ids = (answer: List) => answer.sessions.map((entry) => entry.descriptor.sessionID as string)

test("N's codec: a list answer carries `partial` only as true, from its bytes too; without it, as before", () => {
  const plain = { kind: "list" as const, at: fixtures.fAt, sessions: [], nextAfter: null }
  const schema = InterlinkNetworkCodec.QueryAnswer
  expect(InterlinkNetworkCodec.body(schema, plain)).toEqual(plain)
  expect(InterlinkNetworkCodec.body(schema, { ...plain, partial: true })).toEqual({ ...plain, partial: true })
  expect(
    InterlinkNetworkCodec.body(schema, InterlinkNetworkCodec.parse(JSON.stringify({ ...plain, partial: true }))),
  ).toEqual({ ...plain, partial: true })
  expect(() => InterlinkNetworkCodec.body(schema, { ...plain, partial: false })).toThrow()
})

located.live(
  "K-T-LIST budget: an older contactable root behind 200 hidden newer ones; idle, the read ends and says `partial`; running, it is listed first; a cursor naming no contactable session continues nothing",
  () =>
    withDir((on) =>
      withDir((hidden) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const list = lister(made)
          const { shown, unshown, first, firstHidden } = yield* homes(on, hidden)
          const older = yield* root(shown, 30 * 86_400_000, first)
          yield* root(unshown, 1_000, firstHidden)
          yield* hiddenRun(unshown, 2_000, 199)

          const idle = yield* list(null, 10)
          expect(idle.answer).toMatchObject({ sessions: [], nextAfter: null, partial: true })
          expect(idle.encoded).toContain('"partial":true')

          execution.running.add(older)
          try {
            const running = yield* list(null, 10)
            expect(ids(running.answer)).toEqual([older])
            // No idle root was listed, so there is no place to continue from; never a hidden one.
            expect(running.answer).toMatchObject({ nextAfter: null, partial: true })
          } finally {
            execution.running.delete(older)
          }

          // A hidden root as the cursor: nothing listed, and nothing said about where it stands.
          const guessed = yield* list(firstHidden, 10)
          expect(guessed.answer).toMatchObject({ sessions: [], nextAfter: null, partial: true })
        }),
      ),
    ),
)

located.live(
  "K-T-LIST walk: with activity unchanged between pages, every contactable root is listed once across hidden runs; `nextAfter` names only listed roots; `partial` only when a read ended before the page filled",
  () =>
    withDir((on) =>
      withDir((hidden) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const list = lister(made)
          const { shown, unshown, first, firstHidden } = yield* homes(on, hidden)
          // Newest first: v1, 10 hidden, v2, v3, 199 hidden, v4, 5 hidden, v5.
          const v1 = yield* root(shown, 1_000, first)
          yield* root(unshown, 1_100, firstHidden)
          yield* hiddenRun(unshown, 1_101, 9)
          const v2 = yield* root(shown, 2_000)
          const v3 = yield* root(shown, 2_100)
          yield* hiddenRun(unshown, 3_000, 199)
          const v4 = yield* root(shown, 4_000)
          yield* hiddenRun(unshown, 4_100, 5)
          const v5 = yield* root(shown, 5_000)
          const visible = new Set([v1, v2, v3, v4, v5])

          const pages: { answer: List; encoded: string }[] = []
          let after: string | null = null
          do {
            const page: { answer: List; encoded: string } = yield* list(after, 2)
            pages.push(page)
            after = page.answer.nextAfter
            if (after !== null) expect(visible.has(after)).toBe(true)
          } while (after !== null && pages.length < 10)

          expect(pages.map((page) => ids(page.answer))).toEqual([[v1, v2], [v3], [v4], [v5]])
          expect(pages.map((page) => [page.answer.nextAfter, page.answer.partial])).toEqual([
            // The page filled: continue from its last session, nothing unread said.
            [v2, undefined],
            // The read ended on the hidden run with one listed: continue from it, and say so.
            [v3, true],
            // The next read rescans that run from v3 and finds v4 at its last row: the same.
            [v4, true],
            // The source ran out within the read: complete, encoded as before.
            [null, undefined],
          ])
          for (const page of pages) if (page.answer.partial === undefined) expect(page.encoded).not.toContain("partial")
        }),
      ),
    ),
)
