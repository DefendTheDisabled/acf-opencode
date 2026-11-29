// CP-ocp-123 U1, T4 and T5: the form of a User Task the call waits on (4.2), as Core and the terminal's call row both
// build it.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { AcfUserTasks } from "../src/acf-user-tasks.js"
import { Form } from "../src/form.js"

const prompt = "The printer is off.\n\nTurn it on so the bundle can print."
const option = (label: string) => ({ label, description: `${label}, explained` })

describe("CP-ocp-123: AcfUserTasks.fields", () => {
  test("T4: a field's title is its header, or else its question cut to 30 code points", () => {
    const long = "Which of the 😀 two merge orders should land first?"
    const [first, second, third] = AcfUserTasks.fields({
      subject: "Merge order",
      prompt,
      questions: [
        { question: "Which order?", header: "Order", options: [option("Core first")] },
        { question: long, options: [option("A")] },
        { question: "Short\n  question?", options: [] },
      ],
    })
    expect(first?.title).toBe("Order")
    // 29 code points of the question, then "…": the astral emoji counts as one.
    expect(second?.title).toBe([...long].slice(0, 29).join("") + "…")
    expect([...(second?.title ?? "")]).toHaveLength(AcfUserTasks.titleLimit)
    // A short question is the title whole, on one line.
    expect(third?.title).toBe("Short question?")
  })

  test("T5: no questions, or an empty list, give the one text field, with prompt as its description", () => {
    for (const questions of [undefined, []]) {
      const fields = AcfUserTasks.fields({ subject: "Turn on the printer", prompt, questions })
      expect(fields).toEqual([
        { key: "answer", type: "string", title: "Turn on the printer", description: prompt, required: true },
      ])
      expect(Schema.decodeUnknownSync(Form.Fields)(fields)).toEqual(fields)
    }
  })

  test("questions take upstream's field shape; prompt goes once, ahead of the first question", () => {
    const fields = AcfUserTasks.fields({
      subject: "Merge order",
      prompt,
      questions: [
        { question: "Which order?", header: "Order", options: [option("Core first"), option("TUI first")] },
        { question: "Which checks?", header: "Checks", options: [option("Fulls")], multiple: true },
      ],
    })
    expect(fields).toEqual([
      {
        key: "q0",
        title: "Order",
        description: `${prompt}\n\nWhich order?`,
        type: "string",
        options: [
          { value: "Core first", label: "Core first", description: "Core first, explained" },
          { value: "TUI first", label: "TUI first", description: "TUI first, explained" },
        ],
        custom: true,
      },
      {
        key: "q1",
        title: "Checks",
        description: "Which checks?",
        type: "multiselect",
        options: [{ value: "Fulls", label: "Fulls", description: "Fulls, explained" }],
        custom: true,
      },
    ])
    expect(Schema.decodeUnknownSync(Form.Fields)(fields)).toEqual(fields)
  })
})
