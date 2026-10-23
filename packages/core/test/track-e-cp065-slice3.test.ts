// CP-ocp-065 slice 3: C-5 failure reports (one formatter, true causes, partial work with provenance) and C-6 crash
// truthfulness (crash naming, abandoned children). Tests are named after CP-065 8.2 (T-5b, T-3, T-7).
// Author: Partner-Opus 2026-10-22T19:18-05:00.
import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { LLMEvent } from "@opencode/ai"
import { TestLLM } from "@opencode/ai/testing"
import { SessionMessage } from "@opencode/core/session/message"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { testEffect } from "./lib/effect"
import {
  Controls,
  buildRuntime,
  callTool,
  gatedSay,
  globalAt,
  hangUntil,
  newDir,
  newWorld,
  probe,
  quiesce,
  ready,
  say,
  sayWithHook,
  textsOf,
  until,
  vacuumInto,
  type WorldType,
} from "./track-e-harness"

const it = testEffect(Layer.empty)
const ON = { experimental: { subagent_depth: 4, subagent_attached_return: true } }
const OFF = { experimental: { subagent_depth: 4 } }

// A text response cut off by the output limit (finish: length).
let k = 0
const truncated = (text: string): TestLLM.Response => {
  const id = `trunc-${k++}`
  return TestLLM.complete(
    { reason: { normalized: "length" } },
    LLMEvent.textStart({ id }),
    LLMEvent.textDelta({ id, text }),
    LLMEvent.textEnd({ id }),
  )
}

// A response the provider refused (finish: content-filter).
const refused = (text: string): TestLLM.Response => {
  const id = `refused-${k++}`
  return TestLLM.complete(
    { reason: { normalized: "content-filter" } },
    LLMEvent.textStart({ id }),
    LLMEvent.textDelta({ id, text }),
    LLMEvent.textEnd({ id }),
  )
}

// The subagent tool part of a session's transcript, by position: status, error message and result text.
const subagentPart = (w: { rt: WorldType["rt"] }, id: string, index = 0) =>
  w.rt.store.messages({ sessionID: id as never, order: "asc" }).pipe(
    Effect.orDie,
    Effect.map((messages: any[]) => {
      const part = messages
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .filter((part: any) => part.type === "tool" && part.name === "subagent")[index]
      return {
        status: part?.state?.status as string | undefined,
        error: String(part?.state?.error?.message ?? ""),
        text: (part?.state?.content ?? []).map((item: any) => item.text ?? "").join("\n"),
      }
    }),
  )
const synthetics = (rt: WorldType["rt"], id: string) =>
  Effect.gen(function* () {
    const rows: any[] = [...(yield* rt.sessions.inbox(id as never)), ...(yield* rt.store.messages({ sessionID: id as never, order: "asc" }))]
    return rows.filter((row) => row.type === "synthetic").map((row) => ({ text: String(row.text ?? row.payload?.text ?? ""), metadata: row.metadata ?? row.payload?.metadata }))
  }).pipe(Effect.orDie)

// ---------------------------------------------------------------------------------------------------------------------
// C-5 units
// ---------------------------------------------------------------------------------------------------------------------
const at = DateTime.makeUnsafe(1_000)
let n = 0
const mid = () => SessionMessage.ID.make(`msg_s3_${String(n++).padStart(4, "0")}`)
const user = (): any => ({ id: mid(), type: "user", text: "prompt", time: { created: at } })
const step = (text: string, extra: Record<string, unknown> = {}, content?: any[]): any => ({
  id: mid(),
  type: "assistant",
  finish: "stop",
  content: content ?? [{ type: "text", text }],
  time: { created: at, completed: at },
  ...extra,
})

describe("CP-ocp-065 C-5 formatter", () => {
  it.effect("precedence: a newer unclean step controls; a later finished reply does not", () =>
    Effect.sync(() => {
      const clean = step("A: answer")
      const cut = step("partial", { finish: "length" })
      expect(SubagentCompletion.controlling([user(), clean, cut])?.id).toBe(cut.id)
      expect(SubagentCompletion.controlling([user(), cut, step("B: answer")])).toBeUndefined()
      // A tool-call step, and a step a crash cut off (no finish), are neither answers nor failures.
      expect(SubagentCompletion.controlling([user(), step("", { finish: "tool-calls" })])).toBeUndefined()
      expect(SubagentCompletion.controlling([user(), step("cut", { finish: undefined })])).toBeUndefined()
      // An error stop and a refusal are failures.
      expect(SubagentCompletion.controlling([user(), step("x", { error: { type: "provider", message: "boom" } })])).toBeDefined()
      expect(SubagentCompletion.controlling([user(), step("", { finish: "content-filter" })])).toBeDefined()
    }),
  )

  it.effect("the failure body: cause, evidence with part IDs and status, owed answers in full, partial work clipped", () =>
    Effect.sync(() => {
      const answer = step("A0: an answer the caller never received")
      const yielded = step("Y".repeat(2_500))
      const failing = step("half <subagent> written", { finish: "length", tokens: { input: 1, output: 4_096, reasoning: 7, cache: { read: 0, write: 0 } } }, [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "half <subagent> written" },
        { type: "tool", id: "call_a", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "file body" }] }, time: { created: at } },
        { type: "tool", id: "call_b", name: "bash", state: { status: "error", input: {}, error: { type: "length", message: "input cut off" } }, time: { created: at } },
      ])
      const messages = [user(), answer, yielded, failing]
      const body = SubagentCompletion.failure({ sessionID: "ses_c", cause: "the response reached its output limit", messages, answers: [answer], partial: yielded })
      const lines = body.split("\n")
      expect(lines[0]).toBe("Subagent failed (sessionID: ses_c).")
      expect(lines[1]).toBe("Cause: the response reached its output limit")
      expect(lines[2]).toStartWith("Failure evidence: ")
      const evidence = JSON.parse(lines[2]!.slice("Failure evidence: ".length))
      expect(evidence.messageID).toBe(failing.id)
      expect(evidence.finish).toBe("length")
      expect(evidence.tokens).toEqual({ output: 4_096, reasoning: 7 })
      expect(evidence.tools).toEqual([
        { id: "call_a", tool: "read", status: "completed" },
        { id: "call_b", tool: "bash", status: "error" },
      ])
      expect(evidence.reasoning).toBe("thinking")
      expect(evidence.tool_output).toBe("input cut off")
      // Excerpts cannot open or close a notice envelope.
      expect(lines[2]).not.toContain("<subagent>")
      // A refused step keeps its facts but none of its content (CP-ocp-053).
      const refusal = step("refused words", { finish: "content-filter" }, [
        { type: "reasoning", text: "refused thought" },
        { type: "text", text: "refused words" },
      ])
      expect(SubagentCompletion.evidenceLine(refusal)).not.toMatch(/refused (words|thought)/)
      expect(SubagentCompletion.evidence(refusal).finish).toBe("content-filter")
      expect(body).toContain(`${SubagentCompletion.EARLIER_HEADING}\n1. Message ${answer.id}:\nA0: an answer the caller never received`)
      const partial = body.slice(body.indexOf(SubagentCompletion.EARLIER_WORK) + SubagentCompletion.EARLIER_WORK.length + 1)
      expect(partial).toContain("code points omitted")
      expect(Array.from(partial).length).toBeLessThan(2_100)
    }),
  )

  it.effect("a clean no-text reply after an earlier failure keeps the failure evidence; foreground wrapping", () =>
    Effect.sync(() => {
      const cut = step("partial", { finish: "length" })
      const empty = step("")
      const body = SubagentCompletion.compose({ result: empty, earlier: [], undelivered: [], sessionID: "ses_c", failure: cut })
      expect(body.split("\n")[0]).toBe(SubagentCompletion.NO_TEXT)
      expect(body).toContain(`${SubagentCompletion.EARLIER_FAILURE} {"messageID":"${cut.id}"`)
      // A reply with text is not annotated.
      expect(SubagentCompletion.compose({ result: step("done"), earlier: [], undelivered: [], sessionID: "ses_c", failure: cut })).toBe("done")
      const formatted = SubagentCompletion.failure({ sessionID: "ses_c", cause: "x", messages: [] })
      expect(SubagentCompletion.failed("ses_c", formatted)).toBe(formatted)
      expect(SubagentCompletion.failed("ses_c", "plain error")).toBe("Subagent failed (sessionID: ses_c).\nCause: plain error")
      expect(SubagentCompletion.failed("ses_d", formatted)).toStartWith("Subagent failed (sessionID: ses_d).\nCause: Subagent failed")
    }),
  )

  it.effect("a refusal in either stored form keeps no content in a report; CP-ocp-053's one check decides", () =>
    Effect.sync(() => {
      // The report path uses the same check as request conversion, kept text and titles, not a copy of it.
      expect(SubagentCompletion.refused).toBe(SessionRecentText.refused)
      const content = (words: string) => [
        { type: "reasoning", text: `${words} thought` },
        { type: "text", text: `${words} words` },
      ]
      const finished = step("finish", { finish: "content-filter" }, content("finish-refused"))
      // A stream that fails with the typed content-policy error after text is stored with finish `error`.
      const typed = step("typed", { finish: "error", error: { type: "provider.content-filter", message: "blocked" } }, content("typed-refused"))
      for (const [refusal, words] of [[finished, "finish-refused"], [typed, "typed-refused"]] as const) {
        expect(SubagentCompletion.refused(refusal)).toBe(true)
        expect(SubagentCompletion.controlling([user(), step("an older reply"), refusal])?.id).toBe(refusal.id)
        const line = SubagentCompletion.evidenceLine(refusal)
        expect(line).toContain(refusal.id)
        expect(line).not.toContain(words)
        expect(SessionRecentText.messageToText(refusal)).toBe("")
      }
      // Control: an ordinary provider error is a failure whose content stays in the report.
      const plain = step("plain", { finish: "error", error: { type: "provider", message: "boom" } }, content("plain-error"))
      expect(SubagentCompletion.refused(plain)).toBe(false)
      expect(SubagentCompletion.evidenceLine(plain)).toContain("plain-error words")
      expect(SubagentCompletion.evidenceLine(plain)).toContain("plain-error thought")
    }),
  )
})

// ---------------------------------------------------------------------------------------------------------------------
// C-5 end to end
// ---------------------------------------------------------------------------------------------------------------------
describe("CP-ocp-065 C-5 failure reports", () => {
  // T-5b: an output-limit failure is reported with its cause and evidence (a global repair: switch off).
  it.live("T-5b: an output-limit failure carries its cause and evidence", () =>
    probe("T-5b-limit", (t) =>
      Effect.gen(function* () {
        const w: WorldType = yield* newWorld({
          trace: t,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] write" }), () => say("R-final")],
            C: [() => truncated("one"), () => truncated("two"), () => truncated("three")],
          },
        })
        yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
        yield* quiesce(w.rt)
        const C = t.idOf("C")!
        const part = yield* subagentPart(w, w.root.id)
        expect(part.status).toBe("error")
        expect(part.error).toStartWith(`Subagent failed (sessionID: ${C}).\nCause: Response still truncated`)
        expect(part.error).toContain(`Failure evidence: {"messageID":"msg_`)
        expect(part.error).toContain(`"finish":"length"`)
        expect(part.error).toContain(`"text":"three"`)
        // No finished reply in the run: no partial work.
        expect(part.error).not.toContain(SubagentCompletion.EARLIER_WORK)
      }),
    ), 60_000)

  // T-5b: a newer failure controls over an older clean reply. With the switch on, a sync caller's unsent earlier
  // answer is owed in full; with it off, the older reply is partial work.
  for (const mode of ["on", "off"] as const)
    it.live(`T-5b: a newer failure controls over an older clean answer (switch ${mode})`, () =>
      probe(`T-5b-newer-${mode}`, (t) =>
        Effect.gen(function* () {
          const w: WorldType = yield* newWorld({
            trace: t,
            config: mode === "on" ? ON : OFF,
            wake: true,
            rootPrompt: "[[R]] delegate",
            steps: {
              R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] task" }), () => say("R-final")],
              C: [
                () =>
                  sayWithHook(
                    "A0: first answer",
                    Effect.gen(function* () {
                      yield* w.rt.sessions.prompt({ sessionID: t.idOf("C") as never, text: "[[C]] a follow-up" }).pipe(Effect.orDie, Effect.asVoid)
                    }),
                  ),
                () => truncated("x1"),
                () => truncated("x2"),
                () => truncated("x3"),
              ],
            },
          })
          yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
          yield* quiesce(w.rt)
          const part = yield* subagentPart(w, w.root.id)
          expect(part.status).toBe("error")
          expect(part.error).toContain("Cause: Response still truncated")
          const heading = mode === "on" ? SubagentCompletion.EARLIER_HEADING : SubagentCompletion.EARLIER_WORK
          const other = mode === "on" ? SubagentCompletion.EARLIER_WORK : SubagentCompletion.EARLIER_HEADING
          expect(part.error.indexOf(heading)).toBeGreaterThan(part.error.indexOf("Failure evidence"))
          expect(part.error.indexOf("A0: first answer")).toBeGreaterThan(part.error.indexOf(heading))
          expect(part.error).not.toContain(other)
        }),
      ), 60_000)

  // T-5b: a run whose drain completes on a refused step is a failure: a newer unclean step controls over the older
  // clean reply, which stays partial work (switch off), and the refused content is evidence only.
  it.live("T-5b: a completed run that ends refused reports the refusal, not the older reply", () =>
    probe("T-5b-refused", (t) =>
      Effect.gen(function* () {
        const w: WorldType = yield* newWorld({
          trace: t,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] task" }), () => say("R-final")],
            C: [
              () =>
                sayWithHook(
                  "A0: older clean reply",
                  Effect.gen(function* () {
                    yield* w.rt.sessions.prompt({ sessionID: t.idOf("C") as never, text: "[[C]] a follow-up" }).pipe(Effect.orDie, Effect.asVoid)
                  }),
                ),
              () => refused("REFUSED-CONTENT"),
            ],
          },
        })
        yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
        yield* quiesce(w.rt)
        const part = yield* subagentPart(w, w.root.id)
        expect(part.status).toBe("error")
        expect(part.error).toContain(`"finish":"content-filter"`)
        expect(part.error.indexOf(SubagentCompletion.EARLIER_WORK)).toBeGreaterThan(part.error.indexOf("Failure evidence"))
        expect(part.error).toContain("A0: older clean reply")
        // Refused content is never replayed (CP-ocp-053).
        expect(part.error).not.toContain("REFUSED-CONTENT")
      }),
    ), 60_000)

  // T-5b: an `error` finish with no failure attached ends the step without the drain failing; the run's newest
  // unclean step still controls (the only path where `controlling` alone decides; mutation s3-controlling).
  it.live("T-5b: a drain that completes on an error finish is reported as failed", () =>
    probe("T-5b-errorfinish", (t) =>
      Effect.gen(function* () {
        const w: WorldType = yield* newWorld({
          trace: t,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] task" }), () => say("R-final")],
            C: [
              () =>
                sayWithHook(
                  "A0: older clean reply",
                  Effect.gen(function* () {
                    yield* w.rt.sessions.prompt({ sessionID: t.idOf("C") as never, text: "[[C]] a follow-up" }).pipe(Effect.orDie, Effect.asVoid)
                  }),
                ),
              () => {
                const id = `errfin-${k++}`
                return TestLLM.complete(
                  { reason: { normalized: "error" } },
                  LLMEvent.textStart({ id }),
                  LLMEvent.textDelta({ id, text: "ERROR-FINISH-TEXT" }),
                  LLMEvent.textEnd({ id }),
                )
              },
            ],
          },
        })
        yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
        yield* quiesce(w.rt)
        const part = yield* subagentPart(w, w.root.id)
        expect(part.status).toBe("error")
        expect(part.error).toContain("Cause: the response ended with an error")
        expect(part.error).toContain(`"finish":"error"`)
        expect(part.error.indexOf(SubagentCompletion.EARLIER_WORK)).toBeGreaterThan(part.error.indexOf("Failure evidence"))
        expect(part.error).toContain("A0: older clean reply")
      }),
    ), 60_000)

  // T-5b: a clean no-text reply after an earlier failure keeps the failure evidence (completed).
  it.live("T-5b: a clean no-text reply keeps the earlier failure's evidence", () =>
    probe("T-5b-notext", (t) =>
      Effect.gen(function* () {
        const w: WorldType = yield* newWorld({
          trace: t,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] write" }), () => say("R-final")],
            C: [() => truncated("cut short"), () => say("")],
          },
        })
        yield* until("R final", () => Effect.sync(() => textsOf(t, "R").includes("R-final")))
        yield* quiesce(w.rt)
        const part = yield* subagentPart(w, w.root.id)
        expect(part.status).toBe("completed")
        expect(part.text).toContain(SubagentCompletion.NO_TEXT)
        expect(part.text).toContain(`${SubagentCompletion.EARLIER_FAILURE} {"messageID":"msg_`)
        expect(part.text).toContain(`"text":"cut short"`)
      }),
    ), 60_000)

  // T-5b, background carrier: an async child's failure reaches its caller as an error notice with the same body.
  it.live("T-5b: an async failure is an error notice with the formatted body", () =>
    probe("T-5b-async", (t) =>
      Effect.gen(function* () {
        const w: WorldType = yield* newWorld({
          trace: t,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [
              () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] write", background: true }),
              () => say("R-launched"),
              () => say("R-saw-result"),
            ],
            C: [() => truncated("a"), () => truncated("b"), () => truncated("c")],
          },
        })
        yield* until("R saw the result", () => Effect.sync(() => textsOf(t, "R").includes("R-saw-result")))
        yield* quiesce(w.rt)
        const C = t.idOf("C")!
        const notice = (yield* synthetics(w.rt, w.root.id)).find((row) => row.metadata?.source === "subagent")
        expect(notice?.metadata?.state).toBe("error")
        expect(notice?.text).toContain(`state="error"`)
        expect(notice?.text).toContain(`Subagent failed (sessionID: ${C}).\nCause: Response still truncated`)
      }),
    ), 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// C-6 crash truthfulness
// ---------------------------------------------------------------------------------------------------------------------
describe("CP-ocp-065 C-6 crash truthfulness", () => {
  // T-7: the abrupt-crash image names the foreground child, and the released child has no running tool part.
  it.live("T-7: an abrupt crash names the foreground child; its stale calls are settled", () =>
    probe("T-7-abrupt", (t) =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w: WorldType = yield* newWorld({
          trace: t,
          controls,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] work" })],
            C: [() => callTool("probe_wait", { label: "c-tool" })],
          },
        })
        yield* controls.reached("c-tool")
        const C = t.idOf("C")!
        const dir = yield* newDir("s3-abrupt-")
        yield* vacuumInto(w.rt, `${dir.path}/image.db`)
        const rt2 = yield* buildRuntime({ name: "rt2", trace: t, controls: new Controls(), global: globalAt(`${dir.path}/home`), db: `${dir.path}/image.db`, steps: {
          R: [() => say("R-after-restart")],
        } })
        yield* Effect.addFinalizer(() => controls.release("c-tool"))
        yield* ready(rt2, w.location)
        yield* rt2.restart.resumeSuspendedSessions
        yield* until("R resumed", () => Effect.sync(() => textsOf(t, "R", "rt2").includes("R-after-restart")))
        yield* quiesce(rt2)
        const rendered = rt2.script.requests.find((request) => request.key === "R")?.rendered.join("\n") ?? ""
        expect(rendered).toContain(`Tool execution interrupted: subagent (sessionID: ${C})`)
        // The released child's own call is settled, though nothing resumed it.
        const running = (yield* rt2.store.messages({ sessionID: C as never, order: "asc" }).pipe(Effect.orDie)).flatMap((message: any) =>
          message.type === "assistant" ? message.content.filter((part: any) => part.type === "tool" && ["running", "streaming"].includes(part.state.status)) : [],
        )
        expect(running).toEqual([])
        expect(rt2.script.count("C")).toBe(0)
      }),
    ), 60_000)

  // T-7: a continuation's stale call is named from its input (the child's creating call is another one), and the
  // creating-call lookup matches message and call IDs and only direct children.
  it.live("T-7: a continuation is named from its input; the lookup needs both IDs and a direct child", () =>
    probe("T-7-lookup", (t) =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w: WorldType = yield* newWorld({
          trace: t,
          controls,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [
              () => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] first" }),
              () => callTool("subagent", { agent: "reviewer", description: "child C", sessionID: t.idOf("C"), prompt: "again" }),
            ],
            C: [() => say("C-first"), () => hangUntil(controls, "c-second")],
          },
        })
        yield* controls.reached("c-second")
        const C = t.idOf("C")!
        const root = w.root.id
        // The creating call is recorded on C; a grandchild inherits it unless its own call replaces it.
        const created = (yield* w.rt.store.get(C as never))?.metadata?.subagent_call as { messageID: string; callID: string }
        expect(created?.messageID).toStartWith("msg_")
        expect(yield* w.rt.store.childOf(root as never, created as never)).toBe(C as never)
        expect(yield* w.rt.store.childOf(root as never, { ...created, messageID: "msg_other" } as never)).toBeUndefined()
        expect(yield* w.rt.store.childOf(root as never, { ...created, callID: "call_other" } as never)).toBeUndefined()
        const grandchild = yield* w.rt.sessions.create({ parentID: C as never, title: "inherits" })
        expect(grandchild.metadata?.subagent_call).toEqual(created)
        expect(yield* w.rt.store.childOf(root as never, created as never)).toBe(C as never)
        const dir = yield* newDir("s3-continue-")
        yield* vacuumInto(w.rt, `${dir.path}/image.db`)
        const rt2 = yield* buildRuntime({ name: "rt2", trace: t, controls: new Controls(), global: globalAt(`${dir.path}/home`), db: `${dir.path}/image.db`, steps: {
          R: [() => say("R-after-restart")],
        } })
        yield* Effect.addFinalizer(() => controls.release("c-second"))
        yield* ready(rt2, w.location)
        yield* rt2.restart.resumeSuspendedSessions
        yield* until("R resumed", () => Effect.sync(() => textsOf(t, "R", "rt2").includes("R-after-restart")))
        const rendered = rt2.script.requests.find((request) => request.key === "R")?.rendered.join("\n") ?? ""
        expect(rendered).toContain(`Tool execution interrupted: subagent (sessionID: ${C})`)
      }),
    ), 60_000)

  // T-3: after a crash, an async grandchild's result owed to an abandoned foreground child is evidence: it never
  // starts an orphan turn there (global repair: switch off).
  it.live("T-3: a result owed to an abandoned child is evidence, not a turn", () =>
    probe("T-3-abandoned", (t) =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w: WorldType = yield* newWorld({
          trace: t,
          controls,
          config: OFF,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" })],
            C: [
              () => callTool("subagent", { agent: "reviewer", description: "grandchild G", prompt: "[[G]] work", background: true }),
              () => callTool("probe_wait", { label: "c-wait" }),
            ],
            G: [() => hangUntil(controls, "g-run")],
          },
        })
        yield* controls.reached("c-wait")
        yield* controls.reached("g-run")
        const C = t.idOf("C")!
        const dir = yield* newDir("s3-abandoned-")
        yield* vacuumInto(w.rt, `${dir.path}/image.db`)
        const after = new Controls()
        const rt2 = yield* buildRuntime({ name: "rt2", trace: t, controls: after, global: globalAt(`${dir.path}/home`), db: `${dir.path}/image.db`, steps: {
          R: [() => say("R-after-restart")],
          G: [() => gatedSay(after, "g2", "G-RESULT")],
        } })
        yield* Effect.addFinalizer(() => controls.release("c-wait").pipe(Effect.andThen(controls.release("g-run")), Effect.andThen(after.release("g2"))))
        yield* ready(rt2, w.location)
        yield* rt2.restart.resumeSuspendedSessions
        yield* after.reached("g2")
        yield* after.release("g2")
        yield* until("G's result reached C", () =>
          synthetics(rt2, C).pipe(Effect.map((rows) => rows.some((row) => row.text.includes("G-RESULT")))),
        )
        yield* quiesce(rt2)
        const notice = (yield* synthetics(rt2, C)).find((row) => row.text.includes("G-RESULT"))
        expect(notice?.metadata?.stored_notice).toBeDefined()
        expect(rt2.script.count("C")).toBe(0)
      }),
    ), 60_000)

  // T-3c: the abandoned child continued by its caller before the result arrives holds for it, and the result
  // reaches the caller in the child's answer (switch on).
  it.live("T-3c: an abandoned child its caller continues receives the result as an ordinary input", () =>
    probe("T-3c", (t) =>
      Effect.gen(function* () {
        const controls = new Controls()
        const w: WorldType = yield* newWorld({
          trace: t,
          controls,
          config: ON,
          wake: true,
          rootPrompt: "[[R]] delegate",
          steps: {
            R: [() => callTool("subagent", { agent: "reviewer", description: "child C", prompt: "[[C]] use G" })],
            C: [
              () => callTool("subagent", { agent: "reviewer", description: "grandchild G", prompt: "[[G]] work", background: true }),
              () => callTool("probe_wait", { label: "c-wait" }),
            ],
            G: [() => hangUntil(controls, "g-run")],
          },
        })
        yield* controls.reached("c-wait")
        yield* controls.reached("g-run")
        const C = t.idOf("C")!
        const dir = yield* newDir("s3-continued-")
        yield* vacuumInto(w.rt, `${dir.path}/image.db`)
        const after = new Controls()
        const rt2 = yield* buildRuntime({ name: "rt2", trace: t, controls: after, global: globalAt(`${dir.path}/home`), db: `${dir.path}/image.db`, steps: {
          R: [
            () => callTool("subagent", { agent: "reviewer", description: "child C", sessionID: C, prompt: "continue" }),
            () => say("R-final"),
          ],
          C: [() => say("C: waiting for G"), () => say("C-FINAL with G")],
          G: [() => gatedSay(after, "g2", "G-RESULT")],
        } })
        yield* Effect.addFinalizer(() => controls.release("c-wait").pipe(Effect.andThen(controls.release("g-run")), Effect.andThen(after.release("g2"))))
        yield* ready(rt2, w.location)
        yield* rt2.restart.resumeSuspendedSessions
        yield* until("C waiting", () => Effect.sync(() => textsOf(t, "C", "rt2").includes("C: waiting for G")))
        yield* after.reached("g2")
        yield* after.release("g2")
        yield* until("R final", () => Effect.sync(() => textsOf(t, "R", "rt2").includes("R-final")))
        yield* quiesce(rt2)
        const part = yield* subagentPart({ rt: rt2 }, w.root.id, 1)
        expect(part.text).toContain("C-FINAL with G")
        const notice = (yield* synthetics(rt2, C)).find((row) => row.text.includes("G-RESULT"))
        expect(notice?.metadata?.stored_notice).toBeUndefined()
      }),
    ), 60_000)
})
