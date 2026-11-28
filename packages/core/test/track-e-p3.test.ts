// Track E, P3 (U-11) and P4 (U-15): process death while a parent blocks on a child; the cold depth-3 family after a restart.
// Investigation only; see track-e-harness.ts. Author: Assistant-Sonnet 2026-10-22T12:10-05:00. The assertions pin the
// OBSERVED behaviour at f471ab6826; a later failure means the behaviour changed.
//
// Two runtimes over one file-backed database. Runtime "rt1" runs the family until the crash moment. The crash is made in
// one of two ways:
//   abrupt   : rt1 is left frozen (its fibers blocked at a latch) and `VACUUM INTO` takes a consistent image of the committed
//              state. Nothing in rt1 ever runs a shutdown hook against the image: this is what SIGKILL / power loss leaves.
//   graceful : rt1's scope is closed (interrupting every execution with reason "shutdown"), then the database files are copied.
// A fresh runtime ("rt2*") is then built over a COPY of the image and `SessionRestart.resumeSuspendedSessions` runs, as the
// managed server does at boot. Each restart experiment gets its own copy so experiments cannot influence one another.
// Limits: the second runtime is a second app graph in the same process (fresh Job registry, fresh coordinator, fresh
// in-memory Permission state, fresh Bus), not a second OS process; the model is scripted, so "would the model re-delegate" is
// answered by what it is shown, not by what it would do.
import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { JobTable } from "@opencode/core/job/sql"
import { testEffect } from "./lib/effect"
import {
  Controls,
  buildRuntime,
  callTool,
  claims,
  contextOf,
  dataOf,
  ev,
  globalAt,
  inboxOf,
  locationOf,
  newDir,
  newWorld,
  partialThenHang,
  pendingPermissions,
  probe,
  quiesce,
  ready,
  say,
  snap,
  starts,
  syntheticsInto,
  terminals,
  textsOf,
  treeOf,
  until,
  vacuumInto,
  wrapUp,
  type AgentSpec,
  type Responder,
  type Runtime,
  type Trace,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const rig = Effect.gen(function* () {
  const root = (yield* newDir("te-p3-")).path
  const projectDir = path.join(root, "project")
  const globalDir = path.join(root, "global")
  yield* Effect.promise(() =>
    Promise.all([fs.mkdir(projectDir, { recursive: true }), fs.mkdir(globalDir, { recursive: true })]),
  )
  return { root, projectDir, global: globalAt(globalDir), liveDb: path.join(root, "live.db") }
})
type Rig = Effect.Success<typeof rig>

const copyFile = (from: string, to: string) => Effect.promise(() => fs.copyFile(from, to))

/** Copies the main database file and any WAL/SHM sidecars of a closed database. */
const copyClosedDatabase = (from: string, to: string) =>
  Effect.promise(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      await fs.copyFile(from + suffix, to + suffix).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
    }
  })

/** A fresh runtime over a database image, with the location's agents registered, before any sweep. */
const secondRuntime = (
  t: Trace,
  r: Rig,
  name: string,
  image: string,
  steps: Record<string, readonly Responder[]>,
  agents?: ReadonlyArray<AgentSpec>,
) =>
  Effect.gen(function* () {
    const controls = new Controls()
    const rt = yield* buildRuntime({ name, trace: t, controls, steps, global: r.global, db: image })
    const location = locationOf(r.projectDir)
    yield* ready(rt, location, agents)
    return { rt, location, controls }
  })

/** What the server-side state says about a family right after opening an image, before any new event. */
const coldState = (rt: Runtime, location: ReturnType<typeof locationOf>, labels: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const t = rt.trace
    const transcripts: Record<string, unknown> = {}
    const inboxes: Record<string, unknown> = {}
    for (const label of labels) {
      const id = t.idOf(label)!
      transcripts[label] = yield* contextOf(rt, id)
      inboxes[label] = yield* inboxOf(rt, id)
    }
    return {
      tree: yield* treeOf(rt),
      active: [...(yield* rt.sessions.active)].map((id) => t.lab(id)),
      claims: yield* claims(rt),
      // The durable background records are `job` table rows since v2.2.5; an empty legacy KV namespace proves nothing.
      jobRows: (yield* rt.database.db.select().from(JobTable).all().pipe(Effect.orDie)).map((row) => t.compact(row)),
      pendingBackground: (yield* rt.jobs.pendingBackground).map((record: any) => ({
        status: record.status,
        child: t.lab(record.recovery.childSessionID),
        parent: t.lab(record.recovery.parentSessionID),
      })),
      pendingPermissions: yield* pendingPermissions(rt, location),
      inboxes,
      transcripts,
    }
  })

const lastAssistant = (context: unknown) =>
  ((context as Array<{ type: string }>) ?? []).filter((message) => message.type === "assistant").at(-1) as any

const requestOf = (rt: Runtime, key: string, n: number) =>
  rt.script.requests.find((request) => request.key === key && request.n === n)

// ---------------------------------------------------------------------------------------------------------------------
// P3a: R blocks on a FOREGROUND child C that is mid-stream when the process dies
// ---------------------------------------------------------------------------------------------------------------------
const foregroundCrash = (t: Trace, mode: "abrupt" | "graceful") =>
  Effect.gen(function* () {
    const r = yield* rig
    const controls = new Controls()
    const w = yield* newWorld({
      trace: t,
      controls,
      name: "rt1",
      dir: r.projectDir,
      db: r.liveDb,
      global: r.global,
      wake: true,
      rootPrompt: "[[R]] delegate to child C in the foreground and use its answer",
      steps: {
        R: [
          () =>
            callTool("subagent", {
              agent: "reviewer",
              description: "child C",
              prompt: "[[C]] do the long work and report",
            }),
          () => say("R-never: runtime 1 must not get here"),
        ],
        C: [() => partialThenHang("C-partial: working on it", controls.signal("c-streaming").pipe(Effect.asVoid))],
      },
    })
    yield* controls.reached("c-streaming")
    yield* quiesce(w.rt, 15_000, ["R", "C"])
    yield* snap(w.rt, "CRASH MOMENT: R blocked on foreground C; C mid-stream with partial text")
    const image = path.join(r.root, `crash-${mode}.db`)
    if (mode === "abrupt") {
      yield* vacuumInto(w.rt, image)
    } else {
      yield* w.rt.close
      yield* copyClosedDatabase(r.liveDb, image)
    }
    t.note("image", { mode, file: path.basename(image) })
    return { r, w, image }
  })

const foregroundRestarts = (t: Trace, r: Rig, image: string, tag: string) =>
  Effect.gen(function* () {
    // Restart A: plain. The model's first request after the restart is scripted to a plain text reply.
    const plainName = `${tag}-plain`
    const copyA = path.join(r.root, `${plainName}.db`)
    yield* copyFile(image, copyA)
    const a = yield* secondRuntime(t, r, plainName, copyA, { R: [() => say("R-after-restart: R's first request after the restart")] })
    const cold = yield* coldState(a.rt, a.location, ["R", "C"])
    t.note(`${tag}:A-cold`, cold)
    yield* a.rt.restart.resumeSuspendedSessions
    yield* until(`${tag} A: R's resumed turn`, () =>
      Effect.sync(() => textsOf(t, "R", plainName).some((x) => x.startsWith("R-after-restart"))),
    )
    yield* wrapUp(a.rt, ["R", "C"], { prefix: `${tag}:A` })
    const request0 = requestOf(a.rt, "R", 0)
    const plain = {
      cold,
      rExecutionStarts: starts(t, "R", plainName),
      cExecutionStarts: starts(t, "C", plainName),
      restartNotesIntoR: ev(t, "session.synthetic", plainName)
        .filter((entry) => dataOf(entry).sessionID === "R")
        .map((entry) => entry.fullText),
      rTerminals: terminals(t, "R", plainName),
      cTerminals: terminals(t, "C", plainName),
      cLlmRequests: a.rt.script.count("C"),
      rLlmRequests: a.rt.script.count("R"),
      rRequest0: request0?.rendered ?? [],
      rRequest0ToolResult: request0?.rendered.find((line) => line.startsWith("tool: tool-result:subagent")),
      claimsAfter: yield* claims(a.rt),
      cLastAssistantAfter: lastAssistant(yield* contextOf(a.rt, t.idOf("C")!)),
    }
    t.note(`${tag}:A-facts`, plain)

    // Restart B: continuation. The model's first request after the restart calls the subagent tool with C's sessionID
    // (supplied by the harness: whether the model could know it is what the tool-result text above decides).
    const continueName = `${tag}-continue`
    const copyB = path.join(r.root, `${continueName}.db`)
    yield* copyFile(image, copyB)
    const cID = t.idOf("C")!
    const b = yield* secondRuntime(t, r, continueName, copyB, {
      R: [
        () =>
          callTool("subagent", {
            agent: "reviewer",
            description: "continue C",
            prompt: "[[C]] continue where you stopped and report",
            sessionID: cID,
          }),
        () => say("R-final-after-continuation: R has C's answer"),
      ],
      C: [() => say("C-final-after-restart: finished the work")],
    })
    yield* b.rt.restart.resumeSuspendedSessions
    yield* until(`${tag} B: R's final turn`, () =>
      Effect.sync(() => textsOf(t, "R", continueName).some((x) => x.startsWith("R-final-after-continuation"))),
    )
    yield* wrapUp(b.rt, ["R", "C"], { prefix: `${tag}:B` })
    const cont = {
      rExecutionStarts: starts(t, "R", continueName),
      cExecutionStarts: starts(t, "C", continueName),
      rLlmRequests: b.rt.script.count("R"),
      cLlmRequests: b.rt.script.count("C"),
      cRequest0: requestOf(b.rt, "C", 0)?.rendered ?? [],
      rRequest1ToolResult: requestOf(b.rt, "R", 1)
        ?.rendered.filter((line) => line.startsWith("tool: tool-result:subagent#"))
        .at(-1),
    }
    t.note(`${tag}:B-facts`, cont)
    return { plain, cont }
  })

// ---------------------------------------------------------------------------------------------------------------------
// P3b: R launched C with background: true, ended its turn, and C is mid-stream when the process dies
// ---------------------------------------------------------------------------------------------------------------------
const backgroundCrash = (t: Trace, mode: "abrupt" | "graceful") =>
  Effect.gen(function* () {
    const r = yield* rig
    const controls = new Controls()
    const w = yield* newWorld({
      trace: t,
      controls,
      name: "rt1",
      dir: r.projectDir,
      db: r.liveDb,
      global: r.global,
      wake: true,
      rootPrompt: "[[R]] delegate to child C in the background",
      steps: {
        R: [
          () =>
            callTool("subagent", {
              agent: "reviewer",
              description: "child C",
              prompt: "[[C]] do the long work and report",
              background: true,
            }),
          () => say("R-waiting: I launched C and end my turn"),
        ],
        C: [() => partialThenHang("C-partial: working on it", controls.signal("c-streaming").pipe(Effect.asVoid))],
      },
    })
    yield* controls.reached("c-streaming")
    yield* until("R ended its turn", () => Effect.sync(() => textsOf(t, "R", "rt1").some((x) => x.startsWith("R-waiting"))))
    yield* quiesce(w.rt, 15_000, ["C"])
    yield* snap(w.rt, "CRASH MOMENT: R idle (launched C in the background); C backgrounded and mid-stream")
    const image = path.join(r.root, `crash-bg-${mode}.db`)
    if (mode === "abrupt") {
      yield* vacuumInto(w.rt, image)
    } else {
      yield* w.rt.close
      yield* copyClosedDatabase(r.liveDb, image)
    }
    t.note("image", { mode, file: path.basename(image) })
    return { r, w, image }
  })

const backgroundRestart = (t: Trace, r: Rig, image: string, tag: string) =>
  Effect.gen(function* () {
    const name = `${tag}-restart`
    const copy = path.join(r.root, `${name}.db`)
    yield* copyFile(image, copy)
    const a = yield* secondRuntime(t, r, name, copy, {
      R: [() => say("R-saw-C: R's turn after C's recovered notice")],
      C: [() => say("C-final-after-restart: finished the work")],
    })
    const cold = yield* coldState(a.rt, a.location, ["R", "C"])
    t.note(`${tag}:cold`, cold)
    yield* a.rt.restart.resumeSuspendedSessions
    yield* until(`${tag}: R's turn after the recovered notice`, () =>
      Effect.sync(() => textsOf(t, "R", name).some((x) => x.startsWith("R-saw-C"))),
    )
    yield* wrapUp(a.rt, ["R", "C"], { prefix: tag })
    const facts = {
      cold,
      rExecutionStarts: starts(t, "R", name),
      cExecutionStarts: starts(t, "C", name),
      noticesIntoR: syntheticsInto(t, "R", name).map((entry) => String(entry.fullText)),
      restartNotesIntoC: ev(t, "session.synthetic", name)
        .filter((entry) => dataOf(entry).sessionID === "C")
        .map((entry) => entry.fullText),
      cLlmRequests: a.rt.script.count("C"),
      rLlmRequests: a.rt.script.count("R"),
      cRequest0: requestOf(a.rt, "C", 0)?.rendered ?? [],
      claimsAfter: yield* claims(a.rt),
      pendingAfter: yield* a.rt.jobs.pendingBackground,
    }
    t.note(`${tag}:facts`, facts)
    return facts
  })

// ---------------------------------------------------------------------------------------------------------------------
// P4: R -> C -> G foreground chain, G waiting on a pending permission ask when the process dies
// ---------------------------------------------------------------------------------------------------------------------
const askerAgents: ReadonlyArray<AgentSpec> = [
  { id: "build", mode: "primary" },
  { id: "reviewer", mode: "subagent" },
  { id: "asker", mode: "subagent", permissions: [{ action: "subagent", resource: "reviewer", effect: "ask" }] },
]

describe("Track E P3 (U-11) and P4 (U-15)", () => {
  for (const mode of ["abrupt", "graceful"] as const) {
    it.live(
      `P3a-${mode}: R blocked on a foreground child at process death (${mode}); restart plain and with continuation`,
      () =>
        probe(`P3a-${mode}`, (t) =>
          Effect.gen(function* () {
            const crashed = yield* foregroundCrash(t, mode)
            const { plain, cont } = yield* foregroundRestarts(t, crashed.r, crashed.image, mode)
            // Common to both crash kinds: a foreground child is NOT resumed independently, its claim is cleared, the
            // parent is resumed with the restart note, and the child has no durable background record.
            expect(plain.cold.active).toEqual([])
            expect(plain.cold.jobRows).toEqual([])
            expect(plain.cold.pendingBackground).toEqual([])
            expect(plain.cold.claims.R?.claimed).toBe(true)
            expect(plain.rExecutionStarts).toBe(1)
            expect(plain.cExecutionStarts).toBe(0)
            expect(plain.cLlmRequests).toBe(0)
            expect(plain.restartNotesIntoR).toHaveLength(1)
            expect(plain.claimsAfter).toMatchObject({ R: { claimed: false }, C: { claimed: false } })
            expect(plain.rRequest0.at(-1)).toContain("The server restarted while you were working")
            expect(plain.rRequest0ToolResult).toContain("Tool execution interrupted")
            // Continuation through an explicit sessionID works from the stored transcript and answers through the tool result.
            expect(cont.cLlmRequests).toBe(1)
            expect(cont.rLlmRequests).toBe(2)
            expect(cont.rRequest1ToolResult).toContain("C-final-after-restart")
            expect(cont.cRequest0.some((line) => line.startsWith("assistant:"))).toBe(mode === "graceful")
            if (mode === "abrupt") {
              // Process death: the child's claim survives in the image, the tool part has no child id (progress metadata is
              // ephemeral), and the child's assistant message is left incomplete forever.
              expect(plain.cold.claims.C?.claimed).toBe(true)
              expect(plain.rRequest0ToolResult).toContain("Tool execution interrupted: subagent")
              // CP-ocp-065 C-6 (slice 3): the child is now named from its creating call. Before that repair this probe
              // recorded the U-11 gap here: no sessionID in the interrupted result.
              expect(plain.rRequest0ToolResult).toContain("(sessionID: ses_")
              expect(plain.cLastAssistantAfter).toMatchObject({ completed: false })
            } else {
              // Graceful shutdown: the child was cancelled as a user stop (claim released), its partial text and the
              // child id are persisted, and the child's message is settled as an interrupted step.
              expect(plain.cold.claims.C?.claimed).toBe(false)
              expect(plain.rRequest0ToolResult).toContain("(sessionID: ses_")
              expect(plain.cLastAssistantAfter).toMatchObject({ completed: true, finish: "error" })
              expect(JSON.stringify(plain.cLastAssistantAfter)).toContain("C-partial: working on it")
            }
          }),
        ),
      90_000,
    )

    it.live(
      `P3b-${mode}: backgrounded child mid-stream at process death (${mode}); restart recovery`,
      () =>
        probe(`P3b-${mode}`, (t) =>
          Effect.gen(function* () {
            const crashed = yield* backgroundCrash(t, mode)
            const facts = yield* backgroundRestart(t, crashed.r, crashed.image, mode)
            // The durable background record survives with status running, the claim is kept as recoverable, the child is
            // resumed with the restart note, and its answer is delivered to the parent exactly once.
            expect(facts.cold.jobRows).toHaveLength(1)
            expect((facts.cold.jobRows[0] as any).status).toBe("running")
            expect(facts.cold.pendingBackground).toMatchObject([{ status: "running", child: "C", parent: "R" }])
            expect(facts.cold.claims.C?.claimed).toBe(true)
            expect(facts.cold.claims.R?.claimed).toBe(false)
            expect(facts.cExecutionStarts).toBe(1)
            expect(facts.rExecutionStarts).toBe(1)
            expect(facts.cLlmRequests).toBe(1)
            expect(facts.rLlmRequests).toBe(1)
            expect(facts.restartNotesIntoC).toHaveLength(1)
            expect(facts.noticesIntoR).toHaveLength(1)
            expect(facts.noticesIntoR[0]).toContain("C-final-after-restart")
            expect(facts.claimsAfter).toMatchObject({ R: { claimed: false }, C: { claimed: false } })
            expect(facts.pendingAfter).toEqual([])
            // What the recovered child sees: its stored partial text only when shutdown was graceful.
            expect(facts.cRequest0.some((line) => line.includes("C-partial: working on it"))).toBe(mode === "graceful")
          }),
        ),
      90_000,
    )
  }

  it.live(
    "P4: cold depth-3 family R->C->G with G on a pending permission ask (abrupt image)",
    () =>
      probe("P4-cold-family", (t) =>
        Effect.gen(function* () {
          const r = yield* rig
          const controls = new Controls()
          const w = yield* newWorld({
            trace: t,
            controls,
            name: "rt1",
            dir: r.projectDir,
            db: r.liveDb,
            global: r.global,
            wake: true,
            agents: askerAgents,
            rootPrompt: "[[R]] delegate to child C in the foreground and use its answer",
            steps: {
              R: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "child C",
                    prompt: "[[C]] delegate the work to G and report",
                  }),
                () => say("R-never: runtime 1 must not get here"),
              ],
              C: [
                () =>
                  callTool("subagent", {
                    agent: "asker",
                    description: "grandchild G",
                    prompt: "[[G]] request a delegation that needs permission",
                  }),
                () => say("C-never: runtime 1 must not get here"),
              ],
              G: [
                () =>
                  callTool("subagent", {
                    agent: "reviewer",
                    description: "target H",
                    prompt: "[[H]] never started",
                  }),
              ],
            },
          })
          const asked = yield* until("G's permission ask is pending", () =>
            pendingPermissions(w.rt, w.location).pipe(
              Effect.map((pending) => (Array.isArray(pending) && pending.length > 0 ? pending : undefined)),
            ),
          )
          t.note("rt1-pending-permission-at-crash", asked)
          yield* quiesce(w.rt, 15_000, ["R", "C", "G"])
          yield* snap(w.rt, "CRASH MOMENT: R blocked on foreground C, C on foreground G, G on a pending permission ask")
          const image = path.join(r.root, "crash-p4.db")
          yield* vacuumInto(w.rt, image)

          const name = "p4-restart"
          const copy = path.join(r.root, `${name}.db`)
          yield* copyFile(image, copy)
          const b = yield* secondRuntime(
            t,
            r,
            name,
            copy,
            { R: [() => say("R-after-restart: R's first request after the restart")] },
            askerAgents,
          )
          const cold = yield* coldState(b.rt, b.location, ["R", "C", "G"])
          t.note("P4:cold", cold)
          const coldInterrupts = {
            interruptG: yield* b.rt.sessions.interrupt(t.idOf("G") as never),
            interruptC: yield* b.rt.sessions.interrupt(t.idOf("C") as never),
            interruptR: yield* b.rt.sessions.interrupt(t.idOf("R") as never),
          }
          t.note("P4:cold-interrupt-results", coldInterrupts)
          yield* snap(b.rt, "COLD, after the interrupt attempts, before any sweep")

          yield* b.rt.restart.resumeSuspendedSessions
          yield* until("P4: R's resumed turn", () =>
            Effect.sync(() => textsOf(t, "R", name).some((x) => x.startsWith("R-after-restart"))),
          )
          yield* wrapUp(b.rt, ["R", "C", "G"], { prefix: "P4:after-sweep" })
          const after = yield* coldState(b.rt, b.location, ["R", "C", "G"])
          t.note("P4:after-sweep-state", after)
          const afterInterrupts = {
            interruptG: yield* b.rt.sessions.interrupt(t.idOf("G") as never),
            interruptC: yield* b.rt.sessions.interrupt(t.idOf("C") as never),
            interruptR: yield* b.rt.sessions.interrupt(t.idOf("R") as never),
          }
          t.note("P4:after-sweep-interrupt-results", afterInterrupts)
          const facts = {
            rExecutionStarts: starts(t, "R", name),
            cExecutionStarts: starts(t, "C", name),
            gExecutionStarts: starts(t, "G", name),
            permissionAskedEventsInRt2: ev(t, "permission.asked", name).length,
            rRequest0ToolResult: requestOf(b.rt, "R", 0)?.rendered.find((line) => line.startsWith("tool: tool-result:subagent")),
            lastAssistantOfG: lastAssistant(after.transcripts.G),
            lastAssistantOfC: lastAssistant(after.transcripts.C),
          }
          t.note("P4:facts", facts)

          expect(asked).toEqual([{ session: "G", action: "subagent", resources: ["reviewer"] }])
          expect(cold.tree).toEqual(
            expect.arrayContaining([
              { id: "R", parent: null, agent: "build", title: "R" },
              { id: "C", parent: "R", agent: "reviewer", title: "child C" },
              { id: "G", parent: "C", agent: "asker", title: "grandchild G" },
            ]),
          )
          expect(cold.active).toEqual([])
          expect(cold.claims).toMatchObject({ R: { claimed: true }, C: { claimed: true }, G: { claimed: true } })
          expect(cold.inboxes).toEqual({ R: [], C: [], G: [] })
          expect(cold.jobRows).toEqual([])
          expect(cold.pendingPermissions).toEqual([])
          expect(coldInterrupts).toEqual({ interruptG: false, interruptC: false, interruptR: false })
          expect(facts.rExecutionStarts).toBe(1)
          expect(facts.cExecutionStarts).toBe(0)
          expect(facts.gExecutionStarts).toBe(0)
          expect(facts.permissionAskedEventsInRt2).toBe(0)
          expect(after.pendingPermissions).toEqual([])
          expect(after.claims).toMatchObject({ R: { claimed: false }, C: { claimed: false }, G: { claimed: false } })
          expect(facts.rRequest0ToolResult).toContain("Tool execution interrupted: subagent")
          // CP-ocp-065 C-6 (slice 3): named from the creating call; the pre-repair probe recorded no sessionID (U-11).
          expect(facts.rRequest0ToolResult).toContain("(sessionID: ses_")
          // CP-ocp-065 C-6 (slice 3): restart settles the released children's stale calls (before the repair this probe
          // recorded them as running forever, U-15); the enclosing assistant message stays incomplete, as specified.
          expect(facts.lastAssistantOfG).toMatchObject({ completed: false, content: [{ tool: "subagent", state: "error" }] })
          expect(facts.lastAssistantOfC).toMatchObject({ completed: false, content: [{ tool: "subagent", state: "error" }] })
          expect(afterInterrupts).toEqual({ interruptG: false, interruptC: false, interruptR: false })
        }),
      ),
    90_000,
  )
})
