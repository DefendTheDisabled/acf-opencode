// ACF: CP-ocp-113 slice 8, CP 2.20 (the producer, frozen for 1a): what an outbox item's tool success publishes for the
// CLI collector, through the real tool registry on a linked home. A remote task and a remote start carry native's
// fields, `kind: "task"` with `id` and `task` both the item's ID, and `service`; `recipient` is left out, and
// `delivery` ties nothing. A message keeps its kind and cites with `task`; a return names the task it closes. A
// re-executed call that finds its row (L-076) publishes the same identity fields, and `delivery` as the row holds it
// then. Byte pins, with native's local task beside them. Which records the collector counts as launches is the
// collector's own test (slice C), not restated here. Synthetic IDs only.
import { expect } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import type { TransportObservation } from "@opencode/core/acf/interlink/network/contract"
import { call, location, party, step, withDir } from "../harness"
import { peerRow, receipt, scope } from "./harness"
import { A } from "./receive.fixtures"
import { REMOTE, doubles, home, linkedUp, outbox } from "./remote.fixtures"

type Metadata = Record<string, unknown>
const metadataOf = (result: { readonly metadata?: unknown }) => (result.metadata ?? {}) as Metadata

/** The metadata's bytes with its generated IDs masked, so a pin compares the rest exactly. */
const bytes = (metadata: Metadata, names: Record<string, string>) =>
  Object.entries(names).reduce((text, [value, name]) => text.replaceAll(value, name), JSON.stringify(metadata))

/** Everything but `delivery`: the fields a re-executed call publishes unchanged. */
const identity = ({ delivery: _delivery, ...rest }: Metadata) => rest

const HELD = "msg_000000000000FixtureHeld01"
const linked = doubles()
home(linked.network).live(
  "CP 2.20 pins: a remote task and start publish native's task fields with `service`, a message and a return their own; a re-executed call publishes the same; a local task keeps `recipient`",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        expect(yield* linkedUp).toBe("linked")
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const caller = a.session.id

        // A remote task to a session there.
        const messageID = yield* step(caller, "principal")
        const input = { kind: "task", sessionID: REMOTE, service: A, prompt: "do it there" }
        const first = metadataOf(yield* call(a, "interlink", input, { messageID, id: "call_fixture_task" }))
        const [task] = yield* outbox
        const names = { [task!.id]: "<task>", [caller]: "<caller>" }
        expect(bytes(first, names)).toBe(
          `{"title":"Interlink task <task>","acf_interlink":{"sessions":["<caller>"]},"id":"<task>","kind":"task","task":"<task>","service":"${A}","delivery":"owed"}`,
        )
        // L-076: the same call executed again finds its row and publishes the same metadata; nothing new is written.
        // Its delivery has not moved here (N's double defers); the next test moves it.
        const again = metadataOf(yield* call(a, "interlink", input, { messageID, id: "call_fixture_task" }))
        expect(JSON.stringify(again)).toBe(JSON.stringify(first))
        expect(yield* outbox).toHaveLength(1)

        // A remote start: native's task fields too, its title naming the start.
        const started = metadataOf(
          yield* call(a, "interlink", {
            kind: "task",
            target_project: "fixture",
            agent: "principal",
            service: A,
            prompt: "start there",
          }),
        )
        const start = (yield* outbox).find((row) => row.kind === "start")!
        expect(bytes(started, { [start.id]: "<start>", [caller]: "<caller>" })).toBe(
          `{"title":"Interlink start <start>","acf_interlink":{"sessions":["<caller>"]},"id":"<start>","kind":"task","task":"<start>","service":"${A}","delivery":"owed"}`,
        )

        // A plain message: no launch, so its own kind and no `task`.
        const said = metadataOf(
          yield* call(a, "interlink", { kind: "message", sessionID: REMOTE, service: A, prompt: "hi" }),
        )
        const message = (yield* outbox).find((row) => row.kind === "message" && row.task === null)!
        expect(bytes(said, { [message.id]: "<message>", [caller]: "<caller>" })).toBe(
          `{"title":"Interlink message <message>","acf_interlink":{"sessions":["<caller>"]},"id":"<message>","kind":"message","service":"${A}","delivery":"owed"}`,
        )

        // A message citing the remote task: `task` is the task it cites, never its own ID.
        const cited = metadataOf(yield* call(a, "interlink", { kind: "message", task: task!.id, prompt: "about it" }))
        const citing = (yield* outbox).find((row) => row.kind === "message" && row.task === task!.id)!
        expect(bytes(cited, { [citing.id]: "<citing>", [task!.id]: "<task>", [caller]: "<caller>" })).toBe(
          `{"title":"Interlink message <citing>","acf_interlink":{"sessions":["<caller>"]},"id":"<citing>","kind":"message","task":"<task>","service":"${A}","delivery":"owed"}`,
        )

        // The holder's return on a peer task it holds: the task it closes.
        const db = (yield* Database.Service).db
        const base = { db } as never
        yield* scope(base)
        yield* peerRow(base, { id: HELD, kind: "task", recipient: b.session.id, admitted: "read" })
        yield* receipt(base, { id: HELD, kind: "task", decision: "accepted", sessionID: b.session.id })
        const returned = metadataOf(yield* call(b, "interlink", { kind: "return", task: HELD, prompt: "done" }))
        const back = (yield* outbox).find((row) => row.kind === "return")!
        expect(
          bytes(returned, { [back.id]: "<return>", [b.session.id]: "<holder>", [back.peer_service]: "<peer>" }),
        ).toBe(
          `{"title":"Interlink return <return>","acf_interlink":{"sessions":["<holder>"]},"id":"<return>","kind":"return","task":"${HELD}","service":"<peer>","delivery":"owed"}`,
        )

        // Native's local task, beside them: its `recipient`, and no `service`.
        const local = metadataOf(yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "here" }))
        expect([local.kind, typeof local.id, local.recipient, "service" in local]).toEqual([
          "task",
          "string",
          b.session.id,
          false,
        ])
      }),
    ),
)

// N's double accepts here, so the worker moves the row from `owed` to `accepted` between the two executions.
const accepting = doubles()
const accept: typeof accepting.network.deliver = () =>
  Effect.succeed<TransportObservation>({
    type: "decided",
    decision: {
      type: "accepted",
      result: {
        kind: "task-input",
        sessionID: REMOTE,
        started: false,
        inputState: "admitted",
        activity: null,
        observedAt: new Date().toISOString(),
        taskState: { state: "open" },
      } as never,
    },
  })
home({ ...accepting.network, deliver: accept }).live(
  "CP 2.20, L-076 after a delivery transition: the re-executed call publishes the same identity fields and the row's current delivery",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        expect(yield* linkedUp).toBe("linked")
        const a = yield* party(yield* location(dir), "principal")
        const messageID = yield* step(a.session.id, "principal")
        const input = { kind: "task", sessionID: REMOTE, service: A, prompt: "do it there" }
        const first = metadataOf(yield* call(a, "interlink", input, { messageID, id: "call_fixture_moved" }))
        let rows = yield* outbox
        for (let wait = 0; rows[0]?.delivery !== "accepted" && wait < 200; wait++) {
          yield* Effect.sleep("10 millis")
          rows = yield* outbox
        }
        expect(rows.map((row) => row.delivery)).toEqual(["accepted"])
        const again = metadataOf(yield* call(a, "interlink", input, { messageID, id: "call_fixture_moved" }))
        expect(identity(again)).toEqual(identity(first))
        expect(again.delivery).toBe("accepted")
        expect(yield* outbox).toHaveLength(1)
      }),
    ),
)
