// ACF: managed policy's `tool.use` statements veto a permission request through an evaluate hook. Where file rules fold
// case (file rules on macOS, a Windows machine's paths), the hook takes the last case-sensitive and the last folded
// match separately, and either one's Deny denies, as PermissionPolicy.evaluate takes the stricter of its two
// evaluations. A later Allow differing only in case can't undo a Deny that B enforced; a later Allow for the same
// spelling still does, by ordinary last-match precedence. The platform is injected for each case.
import { describe, expect, test } from "bun:test"
import { ConfigPolicyPlugin } from "@opencode/core/config/plugin/policy"

const as = <A>(platform: NodeJS.Platform, body: () => A) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
  try {
    return body()
  } finally {
    Object.defineProperty(process, "platform", original)
  }
}

const statement = (resource: string, effect: "allow" | "deny") => ({
  action: "tool.use",
  resource,
  effect,
  message: `${effect} ${resource}`,
})
const vetoes = (statements: ReturnType<typeof statement>[], resource: string) =>
  ConfigPolicyPlugin.denying(statements, "external_directory", [resource])?.message

describe("ACF: the managed-policy hook's case folding never undoes a Deny", () => {
  test("macOS: a Deny followed by a case-differing Allow still denies", () => {
    const statements = [
      statement("external_directory:/w/secret/*", "deny"),
      statement("external_directory:/w/SECRET/*", "allow"),
    ]
    expect(as("darwin", () => vetoes(statements, "/w/secret/*"))).toBe("deny external_directory:/w/secret/*")
  })

  test("macOS: an exact Allow after a Deny for another folder allows, and so does one for the same spelling", () => {
    const other = [statement("external_directory:/w/secret/*", "deny"), statement("external_directory:/w/open/*", "allow")]
    expect(as("darwin", () => vetoes(other, "/w/open/*"))).toBeUndefined()
    const same = [statement("external_directory:/w/secret/*", "deny"), statement("external_directory:/w/secret/*", "allow")]
    expect(as("darwin", () => vetoes(same, "/w/secret/*"))).toBeUndefined()
  })

  test("macOS: an unopposed Deny still applies to another spelling", () => {
    const statements = [statement("external_directory:/w/.opencode/*", "deny")]
    expect(as("darwin", () => vetoes(statements, "/w/.OPENCODE/*"))).toBe("deny external_directory:/w/.opencode/*")
  })

  test("Linux matches case-sensitively; Windows folds both passes, as at B", () => {
    const statements = [
      statement("external_directory:/w/secret/*", "deny"),
      statement("external_directory:/w/SECRET/*", "allow"),
    ]
    expect(as("linux", () => vetoes(statements, "/w/secret/*"))).toBe("deny external_directory:/w/secret/*")
    expect(as("linux", () => vetoes([statement("external_directory:/w/.opencode/*", "deny")], "/w/.OPENCODE/*"))).toBe(
      undefined,
    )
    // Both spellings name the same folder on Windows, so the later Allow governs it there, as at B.
    expect(as("win32", () => vetoes(statements, "/w/secret/*"))).toBeUndefined()
  })
})

// ACF: upstream #65682 renamed the media tools. A managed statement written under an old exact action name applies to
// the renamed tool, as native rules do (PermissionPolicy.fromRules), keeping its order, scope and message. An old
// wildcard name, such as `experimental_*`, is not carried over.
describe("ACF: managed statements under the old media action names", () => {
  const use = (action: string, resource: string) => ConfigPolicyPlugin.denying(media, action, [resource])?.message
  const media = [
    statement("experimental_image_generate:*", "deny"),
    statement("experimental_video_generate:test/director", "deny"),
  ]

  test("an old-name Deny vetoes the renamed tool, within its scope; a new-name Deny still works", () => {
    expect(use("generate_image", "test/painter")).toBe("deny experimental_image_generate:*")
    expect(use("generate_video", "test/director")).toBe("deny experimental_video_generate:test/director")
    expect(use("generate_video", "test/other")).toBeUndefined()
    expect(ConfigPolicyPlugin.denying([statement("generate_image:*", "deny")], "generate_image", ["x/y"])?.message).toBe(
      "deny generate_image:*",
    )
  })

  test("unrelated names are unaffected, and order still decides", () => {
    expect(use("webfetch", "https://example.test")).toBeUndefined()
    const near = [statement("experimental_image_generator:*", "deny"), statement("experimental_*:*", "deny")]
    expect(ConfigPolicyPlugin.denying(near, "generate_image", ["x/y"])).toBeUndefined()
    const allowed = [statement("experimental_image_generate:*", "deny"), statement("generate_image:x/y", "allow")]
    expect(ConfigPolicyPlugin.denying(allowed, "generate_image", ["x/y"])).toBeUndefined()
    const denied = [statement("generate_image:x/y", "allow"), statement("experimental_image_generate:*", "deny")]
    expect(ConfigPolicyPlugin.denying(denied, "generate_image", ["x/y"])?.message).toBe(
      "deny experimental_image_generate:*",
    )
  })
})