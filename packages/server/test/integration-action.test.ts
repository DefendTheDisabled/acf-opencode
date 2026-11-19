import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { OpenCode } from "@opencode/client"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

// CP-ocp-058 S1/S2 at the HTTP boundary: the action route's envelope and refusals, a Promise plugin's own
// ctx.integration.action.run, and the public credential endpoints keeping their authority and 204.

const integrationID = "cp058-actions"

it.live(
  "runs integration actions over HTTP: envelope, form, refusals and the plugin-facing invocation",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-integration-action-")))
      const directory = path.join(tmp.path, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await fs.mkdir(path.join(tmp.path, "config"))
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({ plugins: [{ package: path.join(import.meta.dir, "fixture/integration-actions-plugin") }] }),
        )
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const api = OpenCode.make({ baseUrl: server.base, headers: server.headers })
      const location = { directory }
      const post = (integration: string, action: string, body: unknown = {}) =>
        fetch(
          new URL(
            `/api/integration/${integration}/action/${action}?location[directory]=${encodeURIComponent(directory)}`,
            server.base,
          ),
          {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        )

      yield* Effect.promise(async () => {
        const listed = (await api.integration.list({ location })).data.find((item) => item.id === integrationID)
        expect(listed?.actions?.map((item) => item.id)).toEqual(["ok", "ask", "fail", "relay"])

        const ok = await api.integration.action.run({ integrationID, actionID: "ok", location })
        expect(ok.location.directory).toBe(directory)
        expect(ok.data).toEqual({ message: "done", title: "Fixture", report: "report text" })

        const raw = await post(integrationID, "ok")
        expect(raw.status).toBe(200)
        const envelope = (await raw.json()) as { location: { directory: string }; data: unknown }
        expect(envelope.location.directory).toBe(directory)
        expect(envelope.data).toEqual({ message: "done", title: "Fixture", report: "report text" })

        expect(
          (await api.integration.action.run({ integrationID, actionID: "ask", location, answer: { name: "Alex" } }))
            .data,
        ).toEqual({ message: "hello Alex" })

        const relayed = await api.integration.action.run({ integrationID, actionID: "relay", location })
        const inner = JSON.parse(relayed.data.message) as { location: { directory: string }; data: unknown }
        expect(inner.location.directory).toBe(directory)
        expect(inner.data).toEqual({ message: "done", title: "Fixture", report: "report text" })

        const refused = await post(integrationID, "fail")
        expect(refused.status).toBe(400)
        expect(await refused.json()).toMatchObject({
          _tag: "InvalidRequestError",
          message: "account store unreadable",
          kind: "integration_action",
        })

        const invalid = await post(integrationID, "ask", { answer: { other: "x" } })
        expect(invalid.status).toBe(400)
        expect(await invalid.json()).toMatchObject({ _tag: "InvalidRequestError", kind: "integration_action" })

        const missingAction = await post(integrationID, "nope")
        expect(missingAction.status).toBe(400)
        expect(await missingAction.json()).toMatchObject({
          _tag: "InvalidRequestError",
          message: `Integration action not found: ${integrationID}/nope`,
          kind: "integration_action_not_found",
        })

        const missingIntegration = await post("cp058-missing", "ok")
        expect(missingIntegration.status).toBe(404)
        expect(await missingIntegration.json()).toMatchObject({ _tag: "IntegrationNotFoundError" })

        expect((await api.credential.list()).filter((item) => item.integrationID === integrationID)).toEqual([])
      })
    }),
  30_000,
)

it.live(
  "public credential edits keep unrestricted authority and answer 204, including a plugin's row and an absent row",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-integration-credential-")))
      const directory = path.join(tmp.path, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await fs.mkdir(path.join(tmp.path, "config"))
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({ plugins: [{ package: path.join(import.meta.dir, "fixture/integration-actions-plugin") }] }),
        )
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const api = OpenCode.make({ baseUrl: server.base, headers: server.headers })
      const send = (method: "PATCH" | "DELETE", id: string, body?: unknown) =>
        fetch(new URL(`/api/credential/${id}`, server.base), {
          method,
          headers: { ...server.headers, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })

      yield* Effect.promise(async () => {
        // Boot the plugin, so its sign-in method is registered while the public edits run.
        await api.integration.list({ location: { directory } })
        const key = await api.credential.create({
          integrationID: "cp058-other",
          label: "Key",
          value: { type: "key", key: "not-a-secret" },
        })
        const owned = await api.credential.create({
          integrationID,
          label: "Plugin row",
          value: { type: "oauth", methodID: "sign-in", refresh: "r", access: "a", expires: 0 },
        })
        for (const row of [key, owned]) {
          const renamed = await send("PATCH", row.id, { label: `${row.label} renamed` })
          expect(renamed.status).toBe(204)
          expect((await api.credential.list()).find((item) => item.id === row.id)?.label).toBe(`${row.label} renamed`)
          const removed = await send("DELETE", row.id)
          expect(removed.status).toBe(204)
          expect((await api.credential.list()).find((item) => item.id === row.id)).toBeUndefined()
        }
        expect((await send("DELETE", key.id)).status).toBe(204)
        expect((await send("PATCH", key.id, { label: "Gone" })).status).toBe(204)
      })
    }),
  30_000,
)

// CP-ocp-058 S4 at the HTTP boundary: a plugin's method `group` and each sign-in row's `methodID` reach clients.
it.live(
  "lists a grouped sign-in method with its group, and each saved sign-in row with the method that made it",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-integration-group-")))
      const directory = path.join(tmp.path, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await fs.mkdir(path.join(tmp.path, "config"))
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({ plugins: [{ package: path.join(import.meta.dir, "fixture/integration-actions-plugin") }] }),
        )
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const api = OpenCode.make({ baseUrl: server.base, headers: server.headers })
      const location = { directory }
      const groupedID = "cp058-grouped"

      yield* Effect.promise(async () => {
        await api.integration.list({ location })
        const first = await api.credential.create({
          integrationID: groupedID,
          label: "Account one",
          value: { type: "oauth", methodID: "subscription", refresh: "r", access: "a", expires: 0 },
        })
        const again = await api.credential.create({
          integrationID: groupedID,
          label: "Account one",
          value: { type: "oauth", methodID: "subscription", refresh: "r2", access: "a2", expires: 0 },
        })
        const key = await api.credential.create({
          integrationID: groupedID,
          label: "Key",
          value: { type: "key", key: "not-a-secret" },
        })
        const listed = (await api.integration.list({ location })).data.find((item) => item.id === groupedID)
        expect(listed?.methods.find((method) => method.type === "oauth")).toEqual({
          id: "subscription",
          type: "oauth",
          label: "Sign in",
          group: { label: "Fixture subscription" },
        })
        // The key method carries no group; only OAuth methods can ask for one.
        expect(listed?.methods.find((method) => method.type === "key")).toEqual({ type: "key", label: "Paste key" })
        const rows = new Map(
          (listed?.connections ?? []).flatMap((item) => (item.type === "credential" ? [[item.id, item]] : [])),
        )
        expect(rows.get(first.id)).toMatchObject({ method: "oauth", methodID: "subscription" })
        expect(rows.get(again.id)).toMatchObject({ method: "oauth", methodID: "subscription" })
        expect(rows.get(key.id)?.method).toBe("key")
        expect(rows.get(key.id) && "methodID" in rows.get(key.id)!).toBe(false)
        // Integrations without a group keep their payload: no group key on their methods.
        const plain = (await api.integration.list({ location })).data.find((item) => item.id === integrationID)
        expect(plain?.methods.some((method) => "group" in method)).toBe(false)
      })
    }),
  30_000,
)
