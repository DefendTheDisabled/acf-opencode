// CP-ocp-061 C-6: experimental permission_timeout and continue_loop_on_deny configuration, schema, normalizer, and doc verification.
import { describe, expect, test } from "bun:test"
import path from "path"
import { Schema } from "effect"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Info } from "@opencode/schema/config"
import { ConfigNormalize } from "@opencode/core/config/normalize"

const decodeInfo = Schema.decodeUnknownSync(Info, { errors: "all", onExcessProperty: "ignore" })
const decodeExperimental = Schema.decodeUnknownSync(ConfigExperimental.Info, {
  errors: "all",
  onExcessProperty: "ignore",
})

describe("CP-ocp-061 C-6: experimental permission configuration", () => {
  describe("ConfigExperimental.Info schema validation", () => {
    test("accepts valid positive integer minutes for permission_timeout", () => {
      expect(decodeExperimental({ permission_timeout: 10 }).permission_timeout).toBe(10)
      expect(decodeExperimental({ permission_timeout: 1 }).permission_timeout).toBe(1)
      expect(decodeExperimental({ permission_timeout: 60 }).permission_timeout).toBe(60)

      expect(decodeInfo({ experimental: { permission_timeout: 10 } }).experimental?.permission_timeout).toBe(10)
    })

    test("defaults permission_timeout to unset (undefined) when omitted", () => {
      expect(decodeExperimental({}).permission_timeout).toBeUndefined()
      expect(decodeInfo({}).experimental?.permission_timeout).toBeUndefined()
    })

    test("rejects 0, negative numbers, fractions, and non-numbers for permission_timeout", () => {
      for (const invalid of [0, -1, -10, 0.5, 1.5, -2.5, "10", true, false, null, {}, []]) {
        expect(() => decodeExperimental({ permission_timeout: invalid })).toThrow()
        expect(() => decodeInfo({ experimental: { permission_timeout: invalid } })).toThrow()
      }
    })

    test("accepts boolean true and false for continue_loop_on_deny", () => {
      expect(decodeExperimental({ continue_loop_on_deny: true }).continue_loop_on_deny).toBe(true)
      expect(decodeExperimental({ continue_loop_on_deny: false }).continue_loop_on_deny).toBe(false)

      expect(decodeInfo({ experimental: { continue_loop_on_deny: true } }).experimental?.continue_loop_on_deny).toBe(
        true,
      )
      expect(decodeInfo({ experimental: { continue_loop_on_deny: false } }).experimental?.continue_loop_on_deny).toBe(
        false,
      )
    })

    test("defaults continue_loop_on_deny to unset (undefined) when omitted", () => {
      expect(decodeExperimental({}).continue_loop_on_deny).toBeUndefined()
      expect(decodeInfo({}).experimental?.continue_loop_on_deny).toBeUndefined()
    })

    test("rejects non-boolean values for continue_loop_on_deny", () => {
      for (const invalid of ["true", "false", 1, 0, null, {}, []]) {
        expect(() => decodeExperimental({ continue_loop_on_deny: invalid })).toThrow()
        expect(() => decodeInfo({ experimental: { continue_loop_on_deny: invalid } })).toThrow()
      }
    })

    test("evaluates permission_timeout and continue_loop_on_deny independently", () => {
      // Timeout set, continue_loop_on_deny unset
      const timeoutOnly = decodeExperimental({ permission_timeout: 10 })
      expect(timeoutOnly.permission_timeout).toBe(10)
      expect(timeoutOnly.continue_loop_on_deny).toBeUndefined()

      // Continue_loop_on_deny set, timeout unset
      const continueOnly = decodeExperimental({ continue_loop_on_deny: true })
      expect(continueOnly.permission_timeout).toBeUndefined()
      expect(continueOnly.continue_loop_on_deny).toBe(true)

      // Both set
      const both = decodeExperimental({ permission_timeout: 10, continue_loop_on_deny: false })
      expect(both.permission_timeout).toBe(10)
      expect(both.continue_loop_on_deny).toBe(false)

      // Both unset
      const neither = decodeExperimental({})
      expect(neither.permission_timeout).toBeUndefined()
      expect(neither.continue_loop_on_deny).toBeUndefined()
    })
  })

  describe("ConfigNormalize.normalize experimental decoding", () => {
    test("normalizes valid permission_timeout integer", () => {
      const result = ConfigNormalize.normalize({ experimental: { permission_timeout: 10 } })
      expect(result.type).toBe("normalized")
      if (result.type === "normalized") {
        expect(result.encoded.experimental).toEqual({ permission_timeout: 10 })
        expect(result.diagnostics).toEqual([])
      }
    })

    test("normalizes valid continue_loop_on_deny boolean (true and false)", () => {
      const resultTrue = ConfigNormalize.normalize({ experimental: { continue_loop_on_deny: true } })
      expect(resultTrue.type).toBe("normalized")
      if (resultTrue.type === "normalized") {
        expect(resultTrue.encoded.experimental).toEqual({ continue_loop_on_deny: true })
        expect(resultTrue.diagnostics).toEqual([])
      }

      const resultFalse = ConfigNormalize.normalize({ experimental: { continue_loop_on_deny: false } })
      expect(resultFalse.type).toBe("normalized")
      if (resultFalse.type === "normalized") {
        expect(resultFalse.encoded.experimental).toEqual({ continue_loop_on_deny: false })
        expect(resultFalse.diagnostics).toEqual([])
      }
    })

    test("normalizes both options simultaneously with independence", () => {
      const result = ConfigNormalize.normalize({
        experimental: { permission_timeout: 10, continue_loop_on_deny: true },
      })
      expect(result.type).toBe("normalized")
      if (result.type === "normalized") {
        expect(result.encoded.experimental).toEqual({ permission_timeout: 10, continue_loop_on_deny: true })
        expect(result.diagnostics).toEqual([])
      }
    })

    test("does not flag continue_loop_on_deny as unsupported legacy setting", () => {
      const result = ConfigNormalize.normalize({ experimental: { continue_loop_on_deny: true } })
      if (result.type === "normalized") {
        const unsupportedDiag = result.diagnostics.find(
          (d) => d.kind === "unsupported" && d.path.join(".") === "experimental.continue_loop_on_deny",
        )
        expect(unsupportedDiag).toBeUndefined()
      }
    })

    test("records invalid diagnostic and excludes malformed permission_timeout (0, negative, fraction)", () => {
      for (const invalidValue of [0, -1, -10, 1.5, 0.5, "10"]) {
        const result = ConfigNormalize.normalize({ experimental: { permission_timeout: invalidValue } })
        expect(result.type).toBe("normalized")
        if (result.type === "normalized") {
          expect(result.encoded.experimental).toBeUndefined()
          expect(result.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["experimental", "permission_timeout"],
            message: "skipped malformed recognized value",
          })
        }
      }

      // Along with valid experimental keys: valid keys are preserved while invalid timeout is excluded
      const mixed = ConfigNormalize.normalize({
        experimental: { todo: true, permission_timeout: 0 },
      })
      expect(mixed.type).toBe("normalized")
      if (mixed.type === "normalized") {
        expect(mixed.encoded.experimental).toEqual({ todo: true })
        expect(mixed.diagnostics).toContainEqual({
          kind: "invalid",
          path: ["experimental", "permission_timeout"],
          message: "skipped malformed recognized value",
        })
      }
    })

    test("records invalid diagnostic and excludes malformed continue_loop_on_deny", () => {
      for (const invalidValue of ["true", 1, 0, null, {}]) {
        const result = ConfigNormalize.normalize({ experimental: { continue_loop_on_deny: invalidValue } })
        expect(result.type).toBe("normalized")
        if (result.type === "normalized") {
          expect(result.encoded.experimental).toBeUndefined()
          expect(result.diagnostics).toContainEqual({
            kind: "invalid",
            path: ["experimental", "continue_loop_on_deny"],
            message: "skipped malformed recognized value",
          })
        }
      }

      // Along with valid experimental keys: valid keys are preserved while invalid continue_loop_on_deny is excluded
      const mixed = ConfigNormalize.normalize({
        experimental: { todo: true, continue_loop_on_deny: "invalid" },
      })
      expect(mixed.type).toBe("normalized")
      if (mixed.type === "normalized") {
        expect(mixed.encoded.experimental).toEqual({ todo: true })
        expect(mixed.diagnostics).toContainEqual({
          kind: "invalid",
          path: ["experimental", "continue_loop_on_deny"],
          message: "skipped malformed recognized value",
        })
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
        expect(result.diagnostics).toContainEqual({
          kind: "unsupported",
          path: ["experimental", "batch_tool"],
          message: "omitted unsupported legacy setting",
        })
        expect(result.diagnostics).toContainEqual({
          kind: "unsupported",
          path: ["experimental", "openTelemetry"],
          message: "omitted unsupported legacy setting",
        })
        expect(result.diagnostics).toContainEqual({
          kind: "unsupported",
          path: ["experimental", "primary_tools"],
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
        expect(result.encoded.experimental).toEqual({ permission_timeout: 10 })
      }
    })
  })

  describe("Documentation source verification (config.mdx)", () => {
    test("verifies default unset, units, Always project persistence, and request_access guidance", async () => {
      // Find config.mdx relative to packages/core directory
      const docsPath = path.resolve(__dirname, "../../../services/www/src/docs/content/config.mdx")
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

      // Native Always project persistence check (per SAMS :1912)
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
