// ACF delegation governance (CP-ocp-055 §7, T-15): the approved model-visible text, written out literally so a change
// to any word of it fails here. The other tests use DelegationText as their expectation and so cannot catch a text
// change; this file is the independent oracle. Update it only together with the CP's §7.
import { describe, expect, test } from "bun:test"
import { DelegationText } from "@opencode/core/acf/delegation/text"

const description = `Launch a new agent to handle complex, multistep tasks autonomously.

When using the subagent tool, you must specify an agent parameter to select which agent type to use.

When NOT to use the subagent tool:
- If you want to read a specific file path, use the read or glob tool instead of the subagent tool, to find the match more quickly
- If you are searching for a specific class definition like "class Foo", use the grep tool instead, to find the match more quickly
- If you are searching for code within a specific file or set of 2-3 files, use the read tool instead of the subagent tool, to find the match more quickly
- If no available agent is a good fit for the task, use other tools directly


Usage notes:
1. Launch multiple agents concurrently whenever possible, to maximize performance; to do that, use a single message with multiple tool uses
2. Once you have delegated work to an agent, do not duplicate that work yourself unless otherwise warranted. Continue with non-overlapping tasks, or wait for the result. If the subagent tool returns a running receipt, the result will be automatically delivered when ready.
3. When the agent is done, it will return a single message back to you for each answer it completes. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result. The output includes a sessionID you can reuse later to continue the same subagent session.
4. Each agent invocation starts with a fresh context unless you provide sessionID to resume the same session (which continues with its previous messages and tool outputs). When starting fresh, your prompt should contain a highly detailed task description for the agent to perform autonomously and you should specify exactly what information the agent should return back to you in its A2A return.
5. Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, web fetches, etc.), since it is not aware of the user's intent. Tell it how to verify its work if possible (e.g., relevant test commands).
6. If the agent description mentions that it should be used proactively, then you should try your best to use it without the user having to ask for it first. Use your judgement.
7. Use async only for independent work that can run while you continue elsewhere.

**Async Subagent Protocol**

Usage:

\`async: true\` starts the agent asynchronously; the subagent tool produces a running receipt without waiting for the agent's A2A return. When \`async\` is omitted, the subagent tool waits for the A2A return.

A prompt sent with a running subagent's \`sessionID\` joins that subagent's conversation as a supplemental prompt. It is registered and queued for admission immediately. Once admitted, the model incorporates it at the next history reload; if the turn has already ended, it starts a new one.

Because async subagent results and errors are delivered automatically, sleeping, polling for progress, or requesting status is unnecessary.

Continue with non-overlapping tasks, or yield/wait for the result.

Returning to Caller:

A called-agent cannot A2A-return to its caller-agent while any async subagent attached to that subagent invocation remains outstanding.
While attached async subagents remain, a turn-end response is a yield and does not return to caller.

After a subagent invocation has had attached async subagents and none remain attached, the system will report to the subagent invocation's agent \`[attached async subagents: 0]\`. When no attached subagents remain, a called-agent's next turn-end response is relayed as the A2A-return to its caller-agent.

The A2A-return must be a complete, self-contained answer to the caller's task, based on the task, relevant results and context, and the agent(s) reasoning.`

describe("DelegationText approved wording (T-15)", () => {
  test("tool description and catalog", () => {
    expect(DelegationText.description).toBe(description)
    expect(
      DelegationText.withCatalog([
        {
          id: "partner-gpt",
          description: "Partner",
          profiles: [
            { alias: "gpt-6.1-sol", modelID: "gpt-6.1-sol" },
            { alias: "astra", modelID: "gpt-6-astra" },
          ],
        },
        { id: "plain", modelID: "child" },
        { id: "inherit" },
      ]),
    ).toBe(
      description +
        `

Available agent types and the tools they have access to:
Set \`model_profile\` only for a target whose entry below includes \`model_profile aliases:\`; omit it for all other targets.
- partner-gpt: Partner
  model_profile aliases: gpt-6.1-sol (default), astra → gpt-6-astra
- plain: This subagent should only be called when explicitly requested.
  model: child
- inherit: This subagent should only be called when explicitly requested.
  model: the caller's model`,
    )
    expect(DelegationText.withCatalog([])).toBe(description)
  })

  test("field descriptions", () => {
    expect(DelegationText.field).toEqual({
      agent:
        "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead. For a target that lists `model_profile aliases:`, pass a listed alias through `model_profile` instead.",
      model:
        'NEVER set this unless the user explicitly asks for a particular model or variant. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first. Refused for a target whose entry lists `model_profile aliases:`; use `model_profile` for those targets.',
      sessionID:
        "Continue a previous subagent session. If sessionID names a session this caller owns, a running subagent takes your prompt as a supplemental prompt in the same conversation, and a finished one resumes in a new turn. A sessionID that is not your own direct child is rejected.",
      async:
        "Start the agent asynchronously; the subagent tool produces a running receipt without waiting for the agent's A2A return.",
      model_profile:
        "Optional target-owned model profile alias. Use an exact alias listed under `model_profile aliases` for the selected `agent`; matching is case-sensitive and aliases are not trimmed or normalized. For a new subagent, omit this field to use that target's first/default alias; omit it for a target with no listed aliases. For a resumed subagent (`sessionID`), omit this field to continue as it is: on its current profile as currently configured. Name an alias, including its current one, to run it on that profile from this turn on; this is refused while it is running, and for an alias on a different provider.",
    })
  })

  test("refusals", () => {
    const r = DelegationText.refusal
    const all = ["one", "two"]
    // The caller's alias is JSON-quoted, as v1 did.
    expect(r.invalidAlias('a"b', "p", all)).toBe(
      'Invalid model_profile "a\\"b" for target "p". Valid aliases: one (default), two.',
    )
    // With no listed aliases (a removed list under a running recorded child) the remedy is omitted.
    expect(r.rawModel("p", [])).toBe('Target "p" uses model profiles; the model parameter is not accepted for it.')
    expect([
      r.background,
      r.rawModel("p", all),
      r.unprofiled("p"),
      r.invalidAlias("x", "p", all),
      r.unavailable("p", "one"),
      r.running("ses_c"),
      r.drift("p", "one"),
      r.removed("p", "one", all),
      r.removedNoProvider("p", "one"),
      r.providerNamed("p", "one"),
      r.providerOmitted("p", "one"),
      r.unrecorded("p", all),
      r.invalidRecord("p"),
      r.target("ses_c", "p"),
      r.budgetZero("lead"),
      r.budgetExhausted(2, 2),
      r.turn,
    ]).toEqual([
      "`background` is not accepted. Use `async: true` for asynchronous execution; omit it or use `async: false` for synchronous execution.",
      'Target "p" uses model profiles; the model parameter is not accepted for it. Use model_profile with one of: one, two.',
      'Target "p" has no model profiles; omit model_profile for it.',
      'Invalid model_profile "x" for target "p". Valid aliases: one (default), two.',
      'Target "p" model profile "one" is unavailable. Ask an operator to verify its model and variant configuration, or select another listed alias.',
      'Subagent "ses_c" is still running, so its model profile cannot change now. Omit model_profile to add this prompt to its current turn, or name it again after the subagent finishes.',
      'Cannot resume subagent for target "p": the Session model no longer matches profile alias "one". Name model_profile to select a profile again, or start a new subagent.',
      'Cannot resume subagent for target "p": its profile alias "one" is no longer listed. Name one of: one, two, or start a new subagent.',
      'Cannot resume subagent for target "p": its profile alias "one" is no longer listed, and no listed alias uses this subagent\'s provider. Start a new subagent.',
      'Cannot resume subagent for target "p" with model_profile "one": it uses a different provider from this subagent\'s current model. Start a new subagent for that profile.',
      'Cannot resume subagent for target "p": its profile alias "one" now uses a different provider from this subagent\'s current model. Name another alias on the same provider, or start a new subagent.',
      'Cannot resume subagent for target "p": its model profile is not recorded. Name one of: one, two, or start a new subagent.',
      'Cannot resume subagent for target "p": its stored model profile is invalid. Start a new subagent.',
      'Cannot resume session: "ses_c" belongs to a different target agent. Start a new subagent for "p".',
      'Caller "lead" has task_budget set to 0 (nested delegation explicitly disabled). Omit task_budget for unlimited, or set it > 0 to cap fan-out per turn.',
      "Task budget exhausted (2/2 delegations this turn). Return control to your caller now. To continue delegating, the caller can resume you — your task_budget resets each turn you're re-prompted.",
      "Cannot enforce task_budget: the current subagent call is not linked to a user prompt or subagent result in the caller session.",
    ])
  })
})
