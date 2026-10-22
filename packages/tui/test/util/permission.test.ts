import { describe, expect, test } from "bun:test"
import { permissionAlwaysLines, permissionPetition, permissionPresentation } from "../../src/util/permission"

test("preserves permission roots and self-contained metadata", () => {
  expect(permissionPresentation({ action: "external_directory", resources: ["/*"] }).title).toBe(
    "Access external directory /",
  )
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/*"] }).title).toBe(
    "Access external directory C:/",
  )
  expect(
    permissionPresentation({ action: "webfetch", resources: [], metadata: { url: "https://example.com" } }),
  ).toMatchObject({
    title: "WebFetch https://example.com",
    lines: ["URL: https://example.com"],
  })
  expect(permissionPresentation({ action: "websearch", resources: [], metadata: { query: "releases" } })).toMatchObject(
    {
      title: 'Web Search "releases"',
      lines: ["Query: releases"],
    },
  )
})

test("named path title, pattern lines and Always preview agree instead of trimming the first wildcard", () => {
  for (const pattern of [
    "C:/ai-work/DTD/opencode-pr/Artifacts_*",
    "C:/outside/*/bin",
    "C:/outside/a?",
    "C:/outside/a[12]",
  ]) {
    expect(permissionPresentation({ action: "external_directory", resources: [pattern] })).toMatchObject({
      title: `Access external directory ${pattern}`,
      lines: [`- ${pattern}`],
    })
    expect(permissionAlwaysLines({ action: "external_directory", save: [pattern] })).toEqual([
      "This will always allow the following patterns for this project.",
      `- ${pattern}`,
    ])
  }
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/outside/a[1]/*"] }).title).toBe(
    "Access external directory C:/outside/a[1]",
  )
})

// ACF CP-ocp-061: `request_access` re-raises a request declined for no reply as an ordinary permission request with
// `metadata.petition` beside the original request's own metadata.
describe("access petition", () => {
  const label = "Access petition: the agent will wait for your answer"
  const declined = { type: "tool", messageID: "msg_declined", id: "call_declined" }
  const raised = {
    reason: "The stale build output blocks the retry.",
    originalRequestID: "per_declined",
    originalSource: declined,
  }

  // What both callers do: parse the metadata once, then pass the typed petition beside it.
  function petitioned(input: Parameters<typeof permissionPresentation>[0]) {
    return permissionPresentation({ ...input, petition: permissionPetition(input.metadata) })
  }

  test("reads the metadata the request_access tool raises", () => {
    expect(permissionPetition({ petition: raised, command: "git push" })).toStrictEqual({
      label,
      reason: "The stale build output blocks the retry.",
      originalSource: { messageID: "msg_declined", id: "call_declined" },
    })
    // The declined call is optional: absent, not undefined.
    expect(permissionPetition({ petition: { reason: "Needed.", originalRequestID: "per_declined" } })).toStrictEqual({
      label,
      reason: "Needed.",
    })
  })

  test.each([
    [undefined],
    [null],
    ["petition"],
    [7],
    [[]],
    [[raised]],
    [{}],
    [{ petition: undefined }],
    [{ petition: null }],
    [{ petition: "plugin text" }],
    [{ petition: 7 }],
    [{ petition: false }],
    [{ petition: [raised] }],
  ])("%j is not a petition", (metadata) => {
    expect(permissionPetition(metadata)).toBeUndefined()
  })

  // Anything but the shape `request_access` raises is a plugin's own `petition` key: no petition is read from it, and
  // it stays one visible row among that plugin's rows, with no label and nothing stripped.
  test.each([
    ["plugin text", "petition: plugin text"],
    [{}, "petition: {}"],
    [{ reason: "Needed." }, 'petition: {"reason":"Needed."}'],
    [{ originalRequestID: "per_declined" }, 'petition: {"originalRequestID":"per_declined"}'],
    [{ reason: "Needed.", originalRequestID: "" }, 'petition: {"reason":"Needed.","originalRequestID":""}'],
    [{ reason: "Needed.", originalRequestID: 7 }, 'petition: {"reason":"Needed.","originalRequestID":7}'],
    [{ reason: 42, originalRequestID: "per_declined" }, 'petition: {"reason":42,"originalRequestID":"per_declined"}'],
    [
      { reason: null, originalRequestID: "per_declined" },
      'petition: {"reason":null,"originalRequestID":"per_declined"}',
    ],
    [
      { reason: "Needed.", originalRequestID: "per_declined", originalSource: "msg_declined" },
      'petition: {"reason":"Needed.","originalRequestID":"per_declined","originalSource":"msg_declined"}',
    ],
  ])("%j is a plugin's own metadata row, not a petition", (petition, row) => {
    const metadata = { reason: "Archive the note", petition }
    expect(permissionPetition(metadata)).toBeUndefined()
    const out = petitioned({ action: "plugin_tool", resources: [], metadata })
    expect(out.lines).toEqual(["Archive the note", row])
    expect(out).not.toHaveProperty("petition")
  })

  test.each([
    [null],
    ["msg_declined"],
    [[]],
    [{}],
    [{ type: "tool", messageID: "msg_declined" }],
    [{ type: "tool", id: "call_declined" }],
    [{ type: "file", messageID: "msg_declined", id: "call_declined" }],
    [{ type: "tool", messageID: 1, id: "call_declined" }],
    [{ type: "tool", messageID: "msg_declined", id: {} }],
  ])("a declined-call source of %j is not the shape request_access raises", (originalSource) => {
    expect(permissionPetition({ petition: { ...raised, originalSource } })).toBeUndefined()
  })

  test("a blank reason is a petition that shows the label alone, and a source naming no call is dropped", () => {
    for (const blank of ["", "   \n "])
      expect(permissionPetition({ petition: { ...raised, reason: blank, originalSource: undefined } })).toStrictEqual({
        label,
      })
    // Schema-valid but empty ids name no call: the petition and its reason stay, the lookup does not.
    for (const originalSource of [
      { type: "tool", messageID: "", id: "call_declined" },
      { type: "tool", messageID: "msg_declined", id: "" },
    ])
      expect(permissionPetition({ petition: { ...raised, originalSource } })).toStrictEqual({
        label,
        reason: "The stale build output blocks the retry.",
      })
  })

  test("the reason is literal consent text: escaped, capped and never markdown", () => {
    const reason = (value: unknown) =>
      permissionPetition({ petition: { ...raised, originalSource: undefined, reason: value } })?.reason
    expect(reason("wipe \x1b[2J \u202e then **ask** _x_ `y`")).toBe("wipe \\x1b[2J \\u202e then **ask** _x_ `y`")
    expect(reason("a".repeat(700))).toBe(`${"a".repeat(600)} … (truncated: 600 of 700 chars)`)
    expect(reason("x\n".repeat(10))).toBe("x\nx\nx\nx\nx\nx\n… (4 more lines)")
    expect(reason("   \n ")).toBeUndefined()
    // A multi-megabyte relayed reason is clamped before it is scanned.
    expect(reason("a".repeat(2_000_000))).toContain("(truncated: 600 of 100000 chars)")
  })

  test("a shell petition shows the declined command, or the request's own resources when that call is gone", () => {
    const request = { action: "shell", resources: ["git push *"], metadata: { petition: raised } }
    expect(petitioned({ ...request, input: { command: "git push --force origin main" } })).toMatchObject({
      title: "Shell command",
      lines: ["$ git push --force origin main"],
      petition: { label, reason: "The stale build output blocks the retry." },
    })
    const gone = petitioned(request)
    expect(gone.lines).toEqual(["- git push *"])
    expect(gone.title).toBe("Shell command")
    expect(gone.petition?.label).toBe(label)
  })

  test("specialized bodies stay the original request's own, with the petition beside them", () => {
    expect(
      petitioned({
        action: "edit",
        resources: ["src/auth.ts"],
        metadata: { diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n", petition: raised },
      }),
    ).toMatchObject({
      title: "Edit src/auth.ts",
      diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n",
      petition: { label },
    })
    expect(
      petitioned({
        action: "external_directory",
        resources: ["/srv/data/*"],
        metadata: { parentDir: "/srv/data", petition: raised },
      }),
    ).toMatchObject({
      title: "Access external directory /srv/data",
      lines: ["- /srv/data/*"],
      petition: { label },
    })
  })

  test("the internal key is left out of the plugin's own rows, whose order and reason are kept", () => {
    const out = petitioned({
      action: "sams_sql:maintenance",
      resources: ["sams_sql:maintenance:ses_x"],
      metadata: {
        petition: raised,
        query: "DELETE FROM t",
        note: "kept",
        reason: "Remove the duplicate",
        operation: "DELETE",
      },
    })
    expect(out.lines).toEqual(["Remove the duplicate", "operation: DELETE", "query: DELETE FROM t", "note: kept"])
    expect(out.metadata?.rows.map((row) => row.label)).toEqual(["operation", "query", "note"])
    expect(JSON.stringify(out.metadata)).not.toContain("petition")
    expect(JSON.stringify(out.lines)).not.toContain("originalRequestID")
  })

  test("the petition's reason stands in for a missing original reason", () => {
    const metadata = { input: { query: "x" } }
    // Control: the same request without a petition announces the missing reason.
    expect(permissionPresentation({ action: "docs_search", resources: [], metadata }).lines).toEqual([
      "(no reason provided)",
      'input: {"query":"x"}',
    ])
    const out = petitioned({ action: "docs_search", resources: [], metadata: { ...metadata, petition: raised } })
    expect(out.lines).toEqual(['input: {"query":"x"}'])
    expect(out.metadata?.reasonMissing).toBe(false)
  })

  test("a petition with no other metadata keeps the Tool line", () => {
    expect(petitioned({ action: "compress", resources: ["*"], metadata: { petition: raised } })).toStrictEqual({
      icon: "⚙",
      title: "Call tool compress",
      lines: ["Tool: compress"],
      petition: permissionPetition({ petition: raised }),
    })
  })

  test("ordinary requests carry no petition", () => {
    const out = permissionPresentation({
      action: "shell",
      resources: ["ls"],
      input: { command: "ls" },
      metadata: { description: "list" },
    })
    expect(out).toStrictEqual({ icon: "#", title: "Shell command", lines: ["$ ls"] })
  })
})
