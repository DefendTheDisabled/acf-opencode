// CP-ocp-121 §14 (v0.8): the explanation travels in the call. `prompt` carries the explanation word for word in the
// call's stored input; `description`, or the first line of `prompt` with text, is the subject the task is listed by,
// cut rather than refused. Through the real graph; every case has a confusable control.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { Session } from "@opencode/core/session"
import { enabled, location, party, step, text, withDir } from "./harness"
import { config, rows, userTask } from "./user-tasks-harness"

describe("CP-ocp-121 §14: the explanation travels in the call", () => {
  test("the subject rule: description, else the first line with text; collapsed; cut at 200 code points", () => {
    expect(AcfUserTasks.subject({ prompt: "The whole explanation.", description: "A short title" })).toBe(
      "A short title",
    )
    // A description with no text falls back to prompt, as an absent one does.
    expect(AcfUserTasks.subject({ prompt: "\n  \n  First line here  \nSecond line", description: "  \t " })).toBe(
      "First line here",
    )
    expect(AcfUserTasks.subject({ prompt: "\r\n\r\nWindows first line\r\nnext" })).toBe("Windows first line")
    expect(AcfUserTasks.subject({ prompt: "x", description: "a  b\t\tc\n d " })).toBe("a b c d")
    // At the limit it is kept whole; past it, 199 code points and "…".
    expect(AcfUserTasks.subject({ prompt: "x", description: "y".repeat(200) })).toBe("y".repeat(200))
    const cut = AcfUserTasks.subject({ prompt: "x", description: "y".repeat(201) })
    expect(cut).toBe("y".repeat(199) + "…")
    expect([...cut]).toHaveLength(200)
    // Code points, not UTF-16 units: an emoji is one.
    const emoji = AcfUserTasks.subject({ prompt: "\u{1F600}".repeat(201) })
    expect([...emoji]).toHaveLength(200)
    expect(emoji.endsWith("…")).toBe(true)
    expect(AcfUserTasks.subject({ prompt: "\u{1F600}".repeat(200) })).toBe("\u{1F600}".repeat(200))
  })

  test("the removed strings are gone: no subject refusal, no separate prompt text for User Tasks", () => {
    expect("userSubject" in InterlinkText.refusal).toBe(false)
    expect("userPrompt" in InterlinkText.field).toBe(false)
    // CP-ocp-123 4.13's wording of the same two facts.
    expect(InterlinkText.field.user).toContain("by its subject, `description` or else `prompt`'s first non-blank line")
    expect(InterlinkText.field.user).toContain("which carries `prompt`, your full explanation, word for word")
  })

  enabled.live("description is stored as the subject; without one, the first line of prompt with text", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        expect(
          text(yield* userTask(principal, "The full explanation.", { description: "Pick a backup day" })),
        ).toContain("Accepted User Task")
        expect(text(yield* userTask(principal, "\n\n  Which table layout?  \nThe two layouts differ in…"))).toContain(
          "Accepted User Task",
        )
        expect((yield* rows()).map((row) => row.subject)).toEqual(["Pick a backup day", "Which table layout?"])
      }),
    ),
  )

  enabled.live("a long subject is cut with an ellipsis, not refused", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        expect(text(yield* userTask(principal, "body", { description: "d".repeat(260) }))).toContain(
          "Accepted User Task",
        )
        expect(text(yield* userTask(principal, "p".repeat(300)))).toContain("Accepted User Task")
        expect((yield* rows()).map((row) => row.subject)).toEqual(["d".repeat(199) + "…", "p".repeat(199) + "…"])
      }),
    ),
  )

  enabled.live("a 5,000-character prompt is accepted, and the call's stored input keeps it unchanged", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const sessions = yield* Session.Service
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const prompt =
          "# Decision needed\n\nThe two options differ in **cost** and *risk*:\n\n- one\n- two\n\n" +
          "e".repeat(4_900) +
          "\n\nEnd of explanation."
        expect(prompt.length).toBeGreaterThanOrEqual(5_000)
        const input = { kind: "task", user: true, prompt, description: "Choose an option" }
        // The runner records the call's input on its tool part before it runs the tool (`session.tool.called`).
        const messageID = yield* step(principal.session.id, principal.agent)
        const tool = { sessionID: principal.session.id, assistantMessageID: messageID, id: "call_long" }
        yield* bus.publish(SessionEvent.Tool.Input.Started, { ...tool, name: InterlinkText.name })
        yield* bus.publish(SessionEvent.Tool.Input.Ended, { ...tool, text: JSON.stringify(input) })
        yield* bus.publish(SessionEvent.Tool.Called, { ...tool, input, executed: true })
        const result = yield* userTask(
          principal,
          prompt,
          { description: "Choose an option" },
          { messageID, id: "call_long" },
        )
        // §14.4: no duplicated text. The output is the receipt alone; the explanation exists once, in the input.
        const id = (yield* rows())[0]!.id
        expect(text(result)).toBe(InterlinkText.receipt.userTask(id))
        expect(text(result)).not.toContain("Decision needed")
        yield* bus.publish(SessionEvent.Tool.Success, {
          ...tool,
          content: [{ type: "text", text: text(result) }],
          metadata: result.metadata as Record<string, never>,
          executed: true,
        })
        const stored = (yield* sessions.context(principal.session.id)).find((message) => message.id === messageID)
        const part =
          stored?.type === "assistant"
            ? stored.content.find((item) => item.type === "tool" && item.id === "call_long")
            : undefined
        expect(part?.type).toBe("tool")
        const state = part?.type === "tool" ? part.state : undefined
        expect(state && "input" in state ? state.input : undefined).toEqual(input)
        // The subject is the description; the explanation is not copied into the task's row.
        expect((yield* rows()).map((row) => row.subject)).toEqual(["Choose an option"])
      }),
    ),
  )
})
