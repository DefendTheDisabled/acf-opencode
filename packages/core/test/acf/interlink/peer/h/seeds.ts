// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's labelled seeds: a row state no real turn reaches, written through
// K's own table declaration into a STOPPED home's database (CP-ocp-115 §2.4: only while that owned database has no
// writer, and never evidence that the equivalent live action occurred). Each returns the IDs it wrote; the run reports
// them (`Observation.seeded`) and the verdicts name those they read. Synthetic IDs only.
import { Database } from "bun:sqlite"
import { and, eq, isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"

/**
 * K-FI-H2b's closed side: the reserved start's row closed (`stopped`, as the user's Stop closes a task, native
 * `captureStop`) with its first input still `pending` and no session created. Refuses unless the row is exactly the
 * reservation R-PENDING-START leaves: open, `created` with no `created_at`, its input pending.
 */
export function closeReservedStart(file: string, id: string, at: number): readonly string[] {
  const client = new Database(file)
  try {
    const table = InterlinkPeerTables.PeerInterlinkTable
    const changed = drizzle({ client })
      .update(table)
      .set({ state: "stopped", time_closed: at })
      .where(
        and(
          eq(table.id, id as typeof table.$inferSelect.id),
          eq(table.state, "open"),
          eq(table.created, true),
          isNull(table.created_at),
          eq(table.admitted, "pending"),
        ),
      )
      .run()
    if (changed.changes !== 1) throw new Error(`seed close-reserved-start: ${id} is not an uncreated reserved start`)
    return [id]
  } finally {
    client.close(true)
  }
}

/** The seeds a plan's `seed` step names. */
export const seeds = { "close-reserved-start": closeReservedStart } as const
