import type { FormField } from "@opencode/client"
import type { FormWithLocation } from "../context/data"
import { formLabel } from "./form"
import { stringWidth } from "./string-width"

/**
 * CP-ocp-123 4.12h: a User Task's form carries the agent's explanation in its first field's description (the one text
 * field's, or the first question's ahead of the question's own text). In the root view that text is shown only as far
 * as the space the layout leaves: an excerpt and a pointer to the call, which holds it in full, or nothing.
 */

/**
 * The transcript box's least reading. When the region below overflows, the box reads one row though the layout gives
 * it none (witnessed: the row after it starts where it does), and a larger overflow changes nothing in the reading;
 * so one row may mean none.
 */
export const USER_TASK_TRANSCRIPT_FLOOR = 1
/** Transcript rows the copy always leaves: one more than the floor, so an overflow always shows in the reading. */
export const USER_TASK_FORM_RESERVE = USER_TASK_TRANSCRIPT_FLOOR + 1
/** The most explanation rows an excerpt shows. */
export const USER_TASK_EXCERPT_ROWS = 6
export const USER_TASK_EXCERPT_POINTER = "… The full explanation is in the User Task call above."
/** form.tsx's columns around a field's description: its left border, the body's padding (1 and 3), the field's (1). */
export const FORM_DESCRIPTION_INSET = 6

/** `text` as the rows it takes at `width` display columns: each line word-wrapped, a word too wide cut. */
export function wrapRows(text: string, width: number) {
  const limit = Math.max(1, width)
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .flatMap((line) => {
      const rows: string[] = []
      const row = { text: "" }
      for (const word of line.replace(/\t/gu, "    ").split(" ")) {
        const joined = row.text === "" ? word : `${row.text} ${word}`
        if (stringWidth(joined) <= limit) {
          row.text = joined
          continue
        }
        if (row.text !== "") rows.push(row.text.trimEnd())
        row.text = ""
        const chars = Array.from(word)
        for (const char of chars) {
          if (stringWidth(row.text + char) > limit && row.text !== "") {
            rows.push(row.text)
            row.text = ""
          }
          row.text += char
        }
      }
      rows.push(row.text.trimEnd())
      return rows
    })
}

/** A User Task form's explanation and first question, split from its first field; undefined for any other form. */
export function userTaskFormParts(form: FormWithLocation) {
  if (typeof form.metadata?.["user_task"] !== "string") return
  const field = form.fields[0]
  if (!field || field.type === "external" || field.description === undefined) return
  const question = form.metadata["user_task_question"]
  if (typeof question !== "string") return { field, explanation: field.description }
  const suffix = `\n\n${question}`
  if (!field.description.endsWith(suffix)) return
  return { field, explanation: field.description.slice(0, -suffix.length), question }
}

/**
 * The form to show and the rows its explanation adds over the form without one. `space` is how many rows it may add
 * (the transcript's measured height, plus the rows the shown copy adds, less the reserve), `width` the form's measured
 * width; until both are known it adds none. A short explanation that fits is shown whole; a longer one shows its
 * first rows, at most six, then the pointer; when even one row and the pointer don't fit, none. Rows are counted as
 * the text wraps at the field's width, the pointer and the blank before a question included.
 */
export function userTaskFormCopy(form: FormWithLocation, budget: { space?: number; width?: number }) {
  const parts = userTaskFormParts(form)
  if (!parts) return { form, added: 0 }
  const described = (description: string | undefined): FormWithLocation => ({
    ...form,
    // The same field, its description alone changed (or removed, so the one text field shows its label).
    fields: [{ ...parts.field, description } as FormField, ...form.fields.slice(1)],
  })
  const none = { form: described(parts.question), added: 0 }
  if (budget.space === undefined || budget.width === undefined || parts.explanation.trim() === "") return none
  const width = Math.max(1, budget.width - FORM_DESCRIPTION_INSET)
  // Without a description the one text field shows its label instead; with one, the label's rows are replaced.
  const label = parts.question === undefined ? wrapRows(formLabel(parts.field), width).length : 0
  const cost = (rows: number) => rows + (parts.question === undefined ? 0 : 1) - label
  const text = (rows: string[]) => rows.join("\n") + (parts.question === undefined ? "" : `\n\n${parts.question}`)
  const explanation = wrapRows(parts.explanation.trim(), width)
  if (explanation.length <= USER_TASK_EXCERPT_ROWS && cost(explanation.length) <= budget.space)
    return { form: described(text(explanation)), added: cost(explanation.length) }
  const pointer = wrapRows(USER_TASK_EXCERPT_POINTER, width)
  const rows = Math.min(USER_TASK_EXCERPT_ROWS, explanation.length - 1, budget.space - cost(pointer.length))
  if (rows < 1) return none
  return { form: described(text([...explanation.slice(0, rows), ...pointer])), added: cost(rows + pointer.length) }
}
