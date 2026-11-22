// ACF: CP-ocp-113 (K 3.4; E2 S5's guard). The rules for starting a session exist twice: native `startSession`
// (`il/plugin.ts`) and B's remote start (`il/peer/receive.ts`). One table of cases runs through both, so a later change
// to native's rules that K's copy does not follow fails here. The one intended difference is named in the table: a
// profiled agent with no alias named, which native starts on its default profile and K refuses with the typed list
// (F3 M7). Synthetic IDs in N's shapes only.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import type { FinalRefusal } from "@opencode/core/acf/interlink/network/contract"
import { allow, call, configuration, location, party, withDir } from "../harness"
import { located } from "./harness"
import { decision, holder, member, offer, setup } from "./receive.fixtures"

/** Both projects' configuration: a caller that may start sessions elsewhere, and the agents the cases name. */
const config = {
  ...configuration,
  providers: { test: { models: { parent: {}, other: {} } } },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "external_directory", resource: "*", effect: "allow" }],
    },
    profiled: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "two", model: "test/other" },
        { alias: "gone", model: "test/missing" },
      ],
    },
  },
}

type Outcome = "started" | "refused"

interface Case {
  readonly name: string
  readonly agent: string
  readonly profile?: string
  readonly model?: { readonly providerID: string; readonly modelID: string }
  /** The target project: the loaded one, one Interlink is off in, or a name no project has. */
  readonly project?: "other" | "off" | "unknown"
  /** The resources B would assert for the case, so K's own resource match never decides it. */
  readonly resources: readonly string[]
  readonly native: Outcome
  readonly kernel: Outcome
}

const cases: readonly Case[] = [
  { name: "an unprofiled agent", agent: "principal", resources: ["principal"], native: "started", kernel: "started" },
  {
    name: "a profiled agent with its alias named",
    agent: "profiled",
    profile: "two",
    resources: ["profiled", "profiled#two"],
    native: "started",
    kernel: "started",
  },
  {
    name: "no project by that name",
    agent: "principal",
    project: "unknown",
    resources: ["principal"],
    native: "refused",
    kernel: "refused",
  },
  {
    name: "Interlink off in the project",
    agent: "principal",
    project: "off",
    resources: ["principal"],
    native: "refused",
    kernel: "refused",
  },
  { name: "an agent the project lacks", agent: "ghost", resources: ["ghost"], native: "refused", kernel: "refused" },
  { name: "a hidden agent", agent: "secret", resources: ["secret"], native: "refused", kernel: "refused" },
  {
    name: "an agent with no return tool",
    agent: "plain",
    resources: ["plain"],
    native: "refused",
    kernel: "refused",
  },
  {
    name: "an alias for an unprofiled agent",
    agent: "principal",
    profile: "one",
    resources: ["principal", "principal#one"],
    native: "refused",
    kernel: "refused",
  },
  // With its alias named, so that no later rule (the alias's absence) decides it.
  {
    name: "a raw model for a profiled agent",
    agent: "profiled",
    profile: "one",
    model: { providerID: "test", modelID: "parent" },
    resources: ["profiled", "profiled#one"],
    native: "refused",
    kernel: "refused",
  },
  {
    name: "an alias the agent does not offer",
    agent: "profiled",
    profile: "old",
    resources: ["profiled", "profiled#old"],
    native: "refused",
    kernel: "refused",
  },
  {
    name: "an alias whose model is not served",
    agent: "profiled",
    profile: "gone",
    resources: ["profiled", "profiled#gone"],
    native: "refused",
    kernel: "refused",
  },
  // The intended difference (F3 M7): native chooses the default silently; K names it and the aliases, typed.
  {
    name: "a profiled agent with no alias named",
    agent: "profiled",
    resources: ["profiled"],
    native: "started",
    kernel: "refused",
  },
]

describe("the start rules, native and remote (K 3.4; E2 S5)", () => {
  located.live(
    "one table of start cases gives the same outcome through native `startSession` and B's remote start",
    () =>
      withDir((home) =>
        withDir((other) =>
          withDir((off) =>
            Effect.gen(function* () {
              const made = yield* setup()
              const caller = yield* party(yield* location(home, config), "principal")
              yield* holder(other, config)
              yield* holder(off, { ...config, interlink: { enabled: false } })
              const target = (item: Case) =>
                item.project === "unknown" ? "no-such-project" : item.project === "off" ? off : other
              for (const item of cases) {
                const native = yield* call(caller, "interlink", {
                  kind: "task",
                  target_project: target(item),
                  agent: item.agent,
                  ...(item.profile === undefined ? {} : { model_profile: item.profile }),
                  ...(item.model === undefined ? {} : { model: `${item.model.providerID}/${item.model.modelID}` }),
                  prompt: `parity: ${item.name}`,
                })
                const offered = offer(
                  {
                    kind: "start",
                    payload: {
                      targetProject:
                        item.project === "unknown"
                          ? { kind: "name", value: "no-such-project" }
                          : { kind: "directory", value: target(item) },
                      agentID: item.agent,
                      ...(item.profile === undefined ? {} : { modelProfile: item.profile }),
                      ...(item.model === undefined ? {} : { model: item.model }),
                      text: `parity: ${item.name}`,
                    },
                  },
                  { resources: [...item.resources] },
                )
                const remote = decision(yield* made.receivePart.receive(member, offered.attempt, offered.frozen))
                expect({ case: item.name, native: native.status === "completed" ? "started" : "refused" }).toEqual({
                  case: item.name,
                  native: item.native,
                })
                expect({ case: item.name, kernel: remote?.type === "accepted" ? "started" : remote?.type }).toEqual({
                  case: item.name,
                  kernel: item.kernel === "started" ? "started" : "refused",
                })
                // K's own resource match must never be what decided a case: the table gives B's own resources.
                if (remote?.type === "refused") expect((remote as FinalRefusal).reason).not.toContain("changed")
              }
            }),
          ),
        ),
      ),
  )
})
