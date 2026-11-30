// ACF CP-ocp-057 T-5: a plugin's `permission.assert` carries its consent metadata and tool source to the
// Permission service unchanged. The real service's own handling of that input (request publication without
// undefined values, `once` resolving, `reject` failing) is upstream's packages/core/test/permission.test.ts
// ("resolves an asked permission once", "drops undefined metadata values…", "defects when … declined").
import { expect } from "bun:test"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import type { PermissionDomain } from "@opencode/plugin/promise/permission"
import { Session } from "@opencode/schema/session"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const asserted: Permission.AssertInput[] = []
const permission = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: (input) => {
      asserted.push(input)
      return Effect.void
    },
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    temporary: {
      list: () => Effect.die("unexpected temporary.list"),
      remove: () => Effect.die("unexpected temporary.remove"),
    },
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    // Upstream's nested-call rows (#66919).
    nested: () => Effect.void,
  }),
)

const it = testEffect(makePluginTestLayer(permission))

it.live("Promise plugins pass consent metadata and the tool source through assert unchanged", () =>
  Effect.gen(function* () {
    let assertPermission: PermissionDomain["assert"] = () => Promise.reject(new Error("Plugin did not start"))
    yield* PluginPromise.fromPromise({
      id: "promise-consent",
      async setup(context) {
        assertPermission = context.permission.assert
      },
    }).effect(yield* PluginHost.make(yield* Plugin.Service, "test"))

    const metadata = {
      reason: "Remove the duplicate entry 1742",
      operation: "DELETE",
      target_table: "state_entries",
      expected_rows: "1",
      query: "DELETE FROM state_entries WHERE id = ?",
      params: "[1742]",
      nested: { list: [1, { deep: true }] },
    }
    asserted.length = 0
    yield* Effect.promise(() =>
      assertPermission({
        sessionID: "ses_consent",
        action: "acf_consent_fixture",
        resources: ["acf_consent_fixture:c1"],
        save: ["acf_consent_fixture:c1"],
        metadata,
        source: { type: "tool", messageID: "msg_consent", id: "call_consent" },
      }),
    )
    expect(asserted).toEqual([
      {
        sessionID: Session.ID.make("ses_consent"),
        action: "acf_consent_fixture",
        resources: ["acf_consent_fixture:c1"],
        save: ["acf_consent_fixture:c1"],
        metadata,
        source: { type: "tool", messageID: "msg_consent", id: "call_consent" },
      },
    ])
  }),
)
