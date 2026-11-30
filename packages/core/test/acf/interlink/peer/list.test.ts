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
            // Listed as running, it is no idle row: the 200 hidden ones are all there is, every one read. Complete.
            expect(running.answer).toMatchObject({ nextAfter: null })
            expect(running.encoded).not.toContain("partial")
          } finally {
            execution.running.delete(older)
          }

          // A hidden root as the cursor, idle or running: nothing listed, and nothing said about where it stands.
          const guessed = yield* list(firstHidden, 10)
          expect(guessed.answer).toMatchObject({ sessions: [], nextAfter: null, partial: true })
          const unknown = yield* list("ses_000000000000FixtureNone001", 10)
          expect({ ...guessed.answer, at: "" }).toEqual({ ...unknown.answer, at: "" })
          execution.running.add(firstHidden)
          try {
            // Running, the hidden cursor still answers exactly as an unknown one: its running state is not disclosed.
            expect({ ...(yield* list(firstHidden, 10)).answer, at: "" }).toEqual({ ...unknown.answer, at: "" })
          } finally {
            execution.running.delete(firstHidden)
          }
        }),
      ),
    ),
)

located.live(
  "K-T-LIST walk: with activity unchanged between pages, every contactable root is listed once across hidden runs shorter than a read; `nextAfter` names only listed roots; `partial` only when a read ended before the page filled",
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

located.live(
  "K-T-LIST read boundary: exactly a read's worth of hidden rows left is complete, one more is `partial`; a hidden run filling a whole read ends the walk there, never naming a hidden root",
  () =>
    withDir((on) =>
      withDir((hidden) =>
        Effect.gen(function* () {
          const made = yield* setup()
          const list = lister(made)
          const { shown, unshown, first, firstHidden } = yield* homes(on, hidden)
          // Newest first: v0, then exactly 200 hidden roots, then nothing.
          const v0 = yield* root(shown, 1_000, first)
          yield* root(unshown, 2_000, firstHidden)
          yield* hiddenRun(unshown, 2_001, 199)

          // The first read takes v0 and 199 hidden, one hidden left: `partial`, continuing from v0.
          const head = yield* list(null, 10)
          expect(ids(head.answer)).toEqual([v0])
          expect(head.answer).toMatchObject({ nextAfter: v0, partial: true })
          // From v0, exactly 200 hidden rows are left and nothing past them: complete, not `partial`.
          const exact = yield* list(v0, 10)
          expect(exact.answer).toMatchObject({ sessions: [], nextAfter: null })
          expect(exact.encoded).not.toContain("partial")
          // One older contactable root past them: the read ends on the hidden run, so the walk ends there, `partial`,
          // with no hidden root named; v1 is reached by its ID.
          const v1 = yield* root(shown, 9_000)
          const past = yield* list(v0, 10)
          expect(past.answer).toMatchObject({ sessions: [], nextAfter: null, partial: true })
          expect(ids(past.answer)).not.toContain(v1)
          // A running root inside the window is no idle row: with it and 201 hidden idle rows past v0, the read still
          // knows an idle row is left past its budget, so it says `partial`; it never lists v1, nor the running root.
          execution.running.add(firstHidden)
          try {
            yield* root(unshown, 2_500)
            const crowded = yield* list(v0, 10)
            expect(crowded.answer).toMatchObject({ sessions: [], nextAfter: null, partial: true })
          } finally {
            execution.running.delete(firstHidden)
          }
        }),
      ),
    ),
)

located.live(
  "K-T-LIST running then idle: a page filled by the only running root says nothing more; a visible running cursor continues into the idle rows; idle rows with equal activity times are each listed once",
  () =>
    withDir((on) =>
      Effect.gen(function* () {
        const made = yield* setup()
        const list = lister(made)
        // One project only: no other row may stand after the running root.
        const shown = yield* location(on)
        const r = yield* root(shown, 100, (yield* party(shown, "principal")).session.id)
        execution.running.add(r)
        try {
          // Only the running root: a full page of one, and nothing left (it is not counted again as an idle row).
          const alone = yield* list(null, 1)
          expect(ids(alone.answer)).toEqual([r])
          expect(alone.answer).toMatchObject({ nextAfter: null })
          expect(alone.encoded).not.toContain("partial")
          // Idle roots after it, two with the same activity time (the keyset breaks the tie by ID), then one older.
          const i1 = yield* root(shown, 200)
          const i2 = yield* root(shown, 200)
          const i3 = yield* root(shown, 300)
          const tied = [i1, i2].toSorted().toReversed()
          const pages: string[][] = []
          let after: string | null = null
          do {
            const page: { answer: List; encoded: string } = yield* list(after, 2)
            pages.push(ids(page.answer))
            expect(page.answer.partial).toBeUndefined()
            after = page.answer.nextAfter
          } while (after !== null && pages.length < 10)
          expect(pages).toEqual([
            [r, tied[0]],
            [tied[1], i3],
          ])
          // From the running root itself: the idle rows from their head.
          expect(ids((yield* list(r, 1)).answer)).toEqual([tied[0]])
        } finally {
          execution.running.delete(r)
        }
      }),
    ),
)
