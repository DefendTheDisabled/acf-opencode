import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { AcfInterlinkView } from "../src/acf-interlink-view.js"
import { Model } from "../src/model.js"

const decode = Schema.decodeUnknownSync(AcfInterlinkView.Contact)
const encode = Schema.encodeSync(AcfInterlinkView.Contact)
const contact = decode({ sessionID: "ses_contact", projectID: "project-contact", created: 1, updated: 2 })

describe("AcfInterlinkView.Contact", () => {
  test("a stored model selection is optional and keeps its variant verbatim; a contact without one keeps the c72 shape", () => {
    const model = Model.Ref.parse("anthropic/opus-5-5#xhigh")
    expect(decode({ ...contact, model })).toEqual({ ...contact, model })
    expect(encode(decode({ ...contact, model }))).toEqual({ ...contact, model })
    const bare = decode(contact)
    expect(Object.hasOwn(bare, "model")).toBe(false)
    expect(Object.hasOwn(encode(bare), "model")).toBe(false)
    // A selection without a variant is as valid as one with it, and publishes none.
    const plain = decode({ ...contact, model: { providerID: "openai", id: "gpt-6.1-sol" } })
    expect(Object.hasOwn(plain.model ?? {}, "variant")).toBe(false)
  })

  test("the selection must be a whole model reference: a bare model ID or a missing provider does not decode", () => {
    expect(() => decode({ ...contact, model: "opus-5-5" })).toThrow()
    expect(() => decode({ ...contact, model: { id: "opus-5-5" } })).toThrow()
    expect(() => decode({ ...contact, model: { providerID: "anthropic" } })).toThrow()
  })
})
