import { describe, expect, test } from "bun:test"
import type { IntegrationInfo } from "@opencode/client"
import {
  connectionSummary,
  connectMethods,
  credentialConnections,
  integrationOptions,
} from "../../../../src/component/dialog-integration"

const integration = (value: Partial<IntegrationInfo> & Pick<IntegrationInfo, "id" | "name">): IntegrationInfo => ({
  methods: [],
  connections: [],
  ...value,
})

describe("integrationOptions", () => {
  test("keeps popular integrations first and sorts the rest alphabetically", () => {
    expect(
      integrationOptions([
        integration({ id: "mistral", name: "Mistral" }),
        integration({ id: "github-copilot", name: "GitHub Copilot" }),
        integration({ id: "openai", name: "OpenAI" }),
        integration({ id: "custom-z", name: "Zebra" }),
        integration({ id: "claude-agent", name: "Claude Agent" }),
        integration({ id: "anthropic", name: "Anthropic" }),
        integration({ id: "opencode", name: "OpenCode Zen" }),
        integration({
          id: "opencode-go",
          name: "OpenCode Go",
          connections: [{ type: "credential", id: "go", label: "Go", method: "key" }],
        }),
      ]).map((item) => item.id),
    ).toEqual([
      "opencode",
      "opencode-go",
      "openai",
      "anthropic",
      "claude-agent",
      "github-copilot",
      "mistral",
      "custom-z",
    ])
  })

  test("hides OpenCode Go until a Go key is saved", () => {
    expect(
      integrationOptions([
        integration({ id: "opencode", name: "OpenCode Zen" }),
        integration({
          id: "opencode-go",
          name: "OpenCode Go",
          connections: [{ type: "env", name: "OPENCODE_API_KEY" }],
        }),
      ]).map((item) => item.id),
    ).toEqual(["opencode"])
  })
})

describe("connectMethods", () => {
  test("offers key and OAuth methods but not environment discovery", () => {
    expect(
      connectMethods(
        integration({
          id: "example",
          name: "Example",
          methods: [
            { type: "env", names: ["EXAMPLE_KEY"] },
            { type: "key", label: "API key" },
            { type: "oauth", id: "account", label: "Account" },
          ],
        }),
      ).map((method) => method.type),
    ).toEqual(["oauth", "key"])
  })
})

describe("credentialConnections", () => {
  test("returns removable credential connections only", () => {
    expect(
      credentialConnections(
        integration({
          id: "example",
          name: "Example",
          connections: [
            { type: "env", name: "EXAMPLE_KEY" },
            { type: "credential", method: "key", id: "cred_1", label: "Work" },
          ],
        }),
      ),
    ).toEqual([{ type: "credential", method: "key", id: "cred_1", label: "Work" }])
  })
})

describe("connectionSummary", () => {
  test("counts several connections", () => {
    expect(
      connectionSummary(
        integration({
          id: "example",
          name: "Example",
          connections: [
            { type: "credential", method: "key", id: "cred_1", label: "Work" },
            { type: "env", name: "EXAMPLE_KEY" },
          ],
        }),
      ),
    ).toBe("2 connections")
  })

  // CP-ocp-058 S4: while a method's rows are grouped on the integration's screen, they count as one connection there.
  const subscription = {
    id: "subscription",
    type: "oauth" as const,
    label: "Sign in",
    group: { label: "Acme subscription" },
  }
  const row = (id: string, methodID = "subscription") => ({
    type: "credential" as const,
    method: "oauth" as const,
    methodID,
    id,
    label: `Claude ${id}`,
  })
  const key = { type: "credential" as const, method: "key" as const, id: "cred_key", label: "Work key" }
  const grouped = (value: Partial<IntegrationInfo>) =>
    integration({
      id: "acme",
      name: "Acme",
      methods: [subscription, { type: "key", label: "Key" }],
      actions: [{ id: "manage", label: "Manage" }],
      ...value,
    })

  test("counts a grouped method's saved sign-ins as one connection", () => {
    expect(connectionSummary(grouped({ connections: [row("one"), row("again"), row("two"), key] }))).toBe(
      "2 connections",
    )
  })

  test("names the group when it is the only connection", () => {
    expect(connectionSummary(grouped({ connections: [row("one"), row("again")] }))).toBe("Acme subscription")
  })

  test("counts every saved sign-in as before when grouping is not active", () => {
    const connections = [row("one"), row("again"), row("two"), key]
    // No action offered: Connect lists the rows one by one, so the summary counts them.
    expect(connectionSummary(grouped({ connections, actions: undefined }))).toBe("4 connections")
    // No group declared.
    expect(connectionSummary(grouped({ connections, methods: [{ ...subscription, group: undefined }] }))).toBe(
      "4 connections",
    )
    // Rows of another method are not part of the group.
    expect(connectionSummary(grouped({ connections: [row("one"), row("other", "elsewhere"), key] }))).toBe(
      "3 connections",
    )
  })
})
