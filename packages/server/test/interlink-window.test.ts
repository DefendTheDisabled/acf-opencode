import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { expect } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { HttpServer } from "effect/http"
import { OpenCode } from "@opencode/client"
import { ServerProcess } from "../src/process"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

const managed = { onListen: () => Effect.succeed(Effect.void) }

for (const mode of ["managed-on", "managed-off", "standalone"] as const)
  it.live(`B5 HTTP ${mode}: generated SDK, native root normalization, empty disabled view and native 404`, () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-b5-http-")).path
      const directory = path.join(root, "project")
      yield* Effect.promise(async () => {
        await mkdir(directory, { recursive: true })
        await mkdir(path.join(root, "global"), { recursive: true })
        await writeFile(
          path.join(directory, "opencode.json"),
          JSON.stringify({ experimental: { interlink: { enabled: mode === "managed-on" } } }),
        )
      })
      const scope = yield* Scope.make()
      const server = yield* ServerProcess.start<never, never>(
        {
          hostname: "127.0.0.1",
          port: 0,
          password: "b5-fixture-only",
          app: { version: "b5-test" },
          database: { path: path.join(root, "native.db") },
          config: { directory: path.join(root, "global"), project: true, claude: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        mode === "standalone" ? undefined : managed,
      ).pipe(Scope.provide(scope))
      yield* Effect.promise(async () => {
        const baseUrl = HttpServer.formatAddress(server.address)
        const headers = { authorization: `Basic ${btoa("opencode:b5-fixture-only")}` }
        const client = OpenCode.make({
          baseUrl,
          fetch: Object.assign(
            (input: string | URL | Request, init?: RequestInit) => {
              const combined = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
              combined.set("authorization", headers.authorization)
              return fetch(input, { ...init, headers: combined })
            },
            { preconnect: fetch.preconnect },
          ),
        })
        const session = await client.session.create({ location: { directory } })
        const child = await client.session.create({ location: { directory }, parentID: session.id })
        const cold = await client.experimental.interlink.view({ sessionID: child.id })
        expect(cold).toEqual({ root: session.id, counts: {}, tasks: [] })
        // The contact map's reads share the gate: empty while cold, and they leave the Location cold too.
        expect(await client.experimental.interlink.contacts({ sessionID: child.id })).toEqual({
          root: session.id,
          contacts: [],
        })
        expect(await client.experimental.interlink.headers({ sessionID: child.id, ids: [session.id] })).toEqual({
          root: session.id,
          headers: [],
        })
        expect(await client.experimental.interlink.view({ sessionID: child.id })).toEqual(cold)
        // Only this explicit native catalog read activates the Location; B5 itself must not do so.
        expect((await client.agent.list({ location: { directory } })).data.length).toBeGreaterThan(0)
        const view = await client.experimental.interlink.view({ sessionID: child.id })
        expect(view.root).toBe(session.id)
        expect(view.tasks).toEqual([])
        if (mode === "managed-on") expect(view.counts[session.id]?.open).toBe(0)
        if (mode !== "managed-on") expect(view.counts).toEqual({})
        const missing = await fetch(`${baseUrl}/api/experimental/interlink/session/ses_b5_missing`, { headers })
        expect(missing.status).toBe(404)

        // No send has happened, so there is no contact; headers are read only where the root's switch is on.
        expect(await client.experimental.interlink.contacts({ sessionID: child.id })).toEqual({
          root: session.id,
          contacts: [],
        })
        const read = await client.experimental.interlink.headers({
          sessionID: child.id,
          ids: [session.id, child.id, "ses_b5_missing"],
        })
        expect(read.root).toBe(session.id)
        expect(read.headers.map((item) => [item.sessionID, item.projectID, item.time.created])).toEqual(
          mode === "managed-on" ? [[session.id, session.projectID, session.time.created]] : [],
        )
        const route = `${baseUrl}/api/experimental/interlink/session/${session.id}/contact-headers`
        // A single `ids` value decodes as a one-element array; a value that is not a session ID is the native 400.
        const single = await fetch(`${route}?ids=${session.id}`, { headers })
        expect(single.status).toBe(200)
        expect(((await single.json()) as { headers: unknown[] }).headers).toHaveLength(mode === "managed-on" ? 1 : 0)
        expect((await fetch(`${route}?ids=not-a-session`, { headers })).status).toBe(400)
        for (const path of ["contacts", "contact-headers"])
          expect(
            (await fetch(`${baseUrl}/api/experimental/interlink/session/ses_b5_missing/${path}`, { headers })).status,
          ).toBe(404)
      }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
    }),
  )
