import { describe, expect, test } from "bun:test"
import { errorFormat, errorMessage } from "../../src/util/error"

describe("util.error", () => {
  test("formats native Error instances", () => {
    const err = new Error("boom")
    expect(errorMessage(err)).toBe("boom")
    expect(errorFormat(err)).toContain("boom")
  })

  test("extracts message from record-like values", () => {
    const err = { message: "bad input", code: "E_BAD" }
    expect(errorMessage(err)).toBe("bad input")
  })

  // ACF CP-ocp-070 (UI-13): the promise client rejects with the server's typed error bodies
  // (client/src/promise/generated/types.ts ConflictError, SessionBusyError); their message is what is shown.
  test("shows the message of typed conflict and busy errors", () => {
    expect(errorMessage({ _tag: "ConflictError", message: "Session already has a staged revert" })).toBe(
      "Session already has a staged revert",
    )
    expect(errorMessage({ _tag: "SessionBusyError", sessionID: "ses_1", message: "Session is busy" })).toBe(
      "Session is busy",
    )
  })

  test("never returns bare {} for opaque object errors", () => {
    expect(errorFormat({})).not.toBe("{}")
    expect(errorFormat({})).toContain("no message")

    class OpaqueError {}
    const opaque = new OpaqueError()
    Object.defineProperty(opaque, "secret", { value: "hidden", enumerable: false })
    expect(errorFormat(opaque)).not.toBe("{}")
    expect(errorFormat(opaque)).toContain("OpaqueError")
  })

  test("handles opaque throwables with custom toString", () => {
    const err = {
      toString() {
        return "ResolveMessage: Cannot resolve module"
      },
    }

    expect(errorMessage(err)).toBe("ResolveMessage: Cannot resolve module")
  })
})
