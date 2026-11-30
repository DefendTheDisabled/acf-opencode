// CP-ocp-061 C-6: permission_timeout and continue_loop_on_deny configuration, schema, normalizer, and doc verification.
// CP-ocp-117: both settings moved to the top level; their experimental names remain deprecated aliases.
import { describe, expect, test } from "bun:test"
import path from "path"
import { Schema } from "effect"
import { Info } from "@opencode/schema/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"

const decodeInfo = Schema.decodeUnknownSync(Info, { errors: "all", onExcessProperty: "ignore" })

describe("CP-ocp-061 C-6: permission configuration", () => {
  describe("Info schema validation", () => {
    test("accepts valid positive integer minutes for permission_timeout", () => {
      expect(decodeInfo({ permission_timeout: 10 }).permission_timeout).toBe(10)
      expect(decodeInfo({ permission_timeout: 1 }).permission_timeout).toBe(1)
      expect(decodeInfo({ permission_timeout: 60 }).permission_timeout).toBe(60)
    })

    test("defaults permission_timeout to unset (undefined) when omitted", () => {
      expect(decodeInfo({}).permission_timeout).toBeUndefined()
    })

    test("rejects 0, negative numbers, fractions, and non-numbers for permission_timeout", () => {
      for (const invalid of [0, -1, -10, 0.5, 1.5, -2.5, "10", true, false, null, {}, []]) {
        expect(() => decodeInfo({ permission_timeout: invalid })).toThrow()
      }
    })

    test("accepts boolean true and false for continue_loop_on_deny", () => {
      expect(decodeInfo({ continue_loop_on_deny: true }).continue_loop_on_deny).toBe(true)
      expect(decodeInfo({ continue_loop_on_deny: false }).continue_loop_on_deny).toBe(false)
    })

    test("defaults continue_loop_on_deny to unset (undefined) when omitted", () => {
      expect(decodeInfo({}).continue_loop_on_deny).toBeUndefined()
    })

    test("rejects non-boolean values for continue_loop_on_deny", () => {
      for (const invalid of ["true", "false", 1, 0, null, {}, []]) {
        expect(() => decodeInfo({ continue_loop_on_deny: invalid })).toThrow()
      }
    })

    test("evaluates permission_timeout and continue_loop_on_deny independently", () => {
      const timeoutOnly = decodeInfo({ permission_timeout: 10 })
      expect(timeoutOnly.permission_timeout).toBe(10)
      expect(timeoutOnly.continue_loop_on_deny).toBeUndefined()

      const continueOnly = decodeInfo({ continue_loop_on_deny: true })
      expect(continueOnly.permission_timeout).toBeUndefined()
      expect(continueOnly.continue_loop_on_deny).toBe(true)

      const both = decodeInfo({ permission_timeout: 10, continue_loop_on_deny: false })
      expect(both.permission_timeout).toBe(10)
      expect(both.continue_loop_on_deny).toBe(false)
    })
  })

  describe("ConfigNormalize.normalize decoding", () => {
    test("normalizes top-level permission_timeout and continue_loop_on_deny without diagnostics", () => {
      const result = ConfigNormalize.normalize({ permission_timeout: 10, continue_loop_on_deny: true })
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") return
      expect(result.encoded).toEqual({ permission_timeout: 10, continue_loop_on_deny: true })
      expect(result.diagnostics).toEqual([])
    })

    test("reads the experimental names as deprecated aliases of the top-level settings", () => {
      for (const value of [true, false]) {
        const result = ConfigNormalize.normalize({
          experimental: { permission_timeout: 10, continue_loop_on_deny: value },
        })
        expect(result.type).toBe("normalized")
        if (result.type !== "normalized") continue
        expect(result.encoded).toEqual({ permission_timeout: 10, continue_loop_on_deny: value })
        expect(result.diagnostics).toEqual([
          {
            kind: "deprecated",
            path: ["experimental", "permission_timeout"],
            message: "deprecated setting: use top-level permission_timeout",
          },
          {
            kind: "deprecated",
            path: ["experimental", "continue_loop_on_deny"],
            message: "deprecated setting: use top-level continue_loop_on_deny",
          },
        ])
      }
    })

    test("a top-level value wins over its deprecated alias and reports the conflict", () => {
      const result = ConfigNormalize.normalize({ permission_timeout: 5, experimental: { permission_timeout: 10 } })
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") return
      expect(result.encoded.permission_timeout).toBe(5)
      expect(result.diagnostics).toContainEqual({
        kind: "conflict",
        path: ["permission_timeout"],
        message: "retained native value over legacy value",
      })
    })

    test("records invalid diagnostic and excludes malformed permission_timeout (0, negative, fraction)", () => {
      for (const invalidValue of [0, -1, -10, 1.5, 0.5, "10"]) {
        const top = ConfigNormalize.normalize({ permission_timeout: invalidValue })
        expect(top.type).toBe("normalized")
        if (top.type === "normalized") {
          expect(top.encoded.permission_timeout).toBeUndefined()
          expect(top.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["permission_timeout"],
            message: "skipped malformed recognized value",
          })
        }
        const alias = ConfigNormalize.normalize({ experimental: { todo: true, permission_timeout: invalidValue } })
        expect(alias.type).toBe("normalized")
        if (alias.type === "normalized") {
          expect(alias.encoded.permission_timeout).toBeUndefined()
          expect(alias.encoded.experimental).toEqual({ todo: true })
          expect(alias.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["experimental", "permission_timeout"],
            message: "skipped malformed recognized value",
          })
        }
      }
    })

    test("records invalid diagnostic and excludes malformed continue_loop_on_deny", () => {
      for (const invalidValue of ["true", 1, 0, null, {}]) {
        const top = ConfigNormalize.normalize({ continue_loop_on_deny: invalidValue })
        expect(top.type).toBe("normalized")
        if (top.type === "normalized") {
          expect(top.encoded.continue_loop_on_deny).toBeUndefined()
          expect(top.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["continue_loop_on_deny"],
            message: "skipped malformed recognized value",
          })
        }
        const alias = ConfigNormalize.normalize({ experimental: { todo: true, continue_loop_on_deny: invalidValue } })
        expect(alias.type).toBe("normalized")
        if (alias.type === "normalized") {
          expect(alias.encoded.continue_loop_on_deny).toBeUndefined()
          expect(alias.encoded.experimental).toEqual({ todo: true })
          expect(alias.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["experimental", "continue_loop_on_deny"],
            message: "skipped malformed recognized value",
          })
        }
      }
    })

    test("preserves unsupported diagnostics for remaining legacy experimental keys", () => {
      const result = ConfigNormalize.normalize({
        experimental: {
          batch_tool: true,
          openTelemetry: true,
          primary_tools: ["bash"],
        },
      })
      expect(result.type).toBe("normalized")
      if (result.type === "normalized") {
        for (const key of ["batch_tool", "openTelemetry", "primary_tools"])
          expect(result.diagnostics).toContainEqual({
            kind: "unsupported",
            path: ["experimental", key],
            message: "omitted unsupported legacy setting",
          })
      }
    })

    test("ignores unknown experimental keys without rejecting recognized settings", () => {
      const result = ConfigNormalize.normalize({
        experimental: {
          unknown_experimental_flag: "any-value",
          permission_timeout: 10,
        },
      })
      expect(result.type).toBe("normalized")
      if (result.type === "normalized") {
        expect(result.encoded.permission_timeout).toBe(10)
      }
    })
  })
  describe("Documentation source verification (config.mdx)", () => {
    test("verifies default unset, units, Always project persistence, and request_access guidance", async () => {
      // Find config.mdx relative to packages/core directory
      // ACF: upstream moved its docs from services/www to services/site (v2.3+); the page's ACF sections moved with it.
      const docsPath = path.resolve(__dirname, "../../../services/site/src/docs/content/config.mdx")
      const content = await Bun.file(docsPath).text()

      // permission_timeout documentation checks
      expect(content).toContain("### Permission timeout")
      expect(content).toContain("`permission_timeout` sets the number of minutes")
      expect(content).toContain("positive integer in minutes")
      expect(content).toContain("Fractions, zero, and negative values are rejected")
      expect(content).toContain("Defaults to unset, meaning requests wait indefinitely until answered")
      expect(content).not.toContain("Defaults to 10")

      // request_access and indefinite petition checks
      expect(content).toContain("`request_access` tool with")
      expect(content).toContain("stated reason")
      expect(content).toContain("waits indefinitely without a time limit")

      // Native Always project persistence check
      expect(content).toContain("saved per project across restarts until removed")
      expect(content).not.toContain("saved until OpenCode restarts")
      expect(content).not.toContain("session-only")

      // continue_loop_on_deny documentation checks
      expect(content).toContain("### Continue loop on deny")
      expect(content).toContain("`continue_loop_on_deny` controls whether an agent continues its workflow")
      expect(content).toContain("Defaults to `false` (unset)")
      expect(content).toContain("This setting is independent of `permission_timeout`")
      expect(content).toContain("when a request times out from no reply, the agent continues")
      expect(content).toContain("unconditionally regardless of whether `continue_loop_on_deny` is enabled")
    })
  })
})
