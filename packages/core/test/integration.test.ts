import { describe, expect, test } from "bun:test"
import path from "path"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Logger, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { State } from "@opencode/core/state"
import { withEnv } from "./fixture/env"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { trackSleeps } from "./lib/clock"
import { eventually } from "./lib/eventually"
import { testEffect } from "./lib/effect"

const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/integration-test") })),
)
const it = testEffect(
  // ACF: Database is listed so custody tests can store a row the credential service cannot decode.
  AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, Bus.node, Database.node]), [
    Location.node.replace(locationLayer),
  ]),
)
const failingCredentialNode = makeGlobalNode({
  service: Credential.Service,
  layer: Layer.succeed(
    Credential.Service,
    Credential.Service.of({
      refresh: () => Effect.die("unused Credential.refresh"),
      all: () => Effect.succeed([]),
      list: () => Effect.succeed([]),
      get: () => Effect.undefined,
      create: () => Effect.die(new Error("credential persistence failed")),
      activate: () => Effect.void,
      update: () => Effect.succeed("absent" as const),
      remove: () => Effect.succeed("absent" as const),
    }),
  ),
  deps: [],
})
const failingIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([Integration.node, Bus.node]), [
    Credential.node.replace(failingCredentialNode),
    Location.node.replace(locationLayer),
  ]),
)

describe("Integration", () => {
  it.effect("registers integrations through the editor", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const scope = yield* Scope.fork(yield* Scope.Scope)
      const openai = Integration.ID.make("openai")

      yield* integrations
        .transform((editor) =>
          editor.update(openai, (integration) => {
            integration.name = "OpenAI"
            integration.metadata = { source: "plugin", featured: true }
          }),
        )
        .pipe(Scope.provide(scope))
      expect(yield* integrations.get(openai)).toEqual(
        Integration.Info.make({
          id: openai,
          name: "OpenAI",
          metadata: { source: "plugin", featured: true },
          methods: [],
          connections: [],
        }),
      )

      yield* Scope.close(scope, Exit.void)
      expect(yield* integrations.get(openai)).toBeUndefined()
    }),
  )

  it.effect("reveals the previous registration when an override closes", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const id = Integration.ID.make("openai")
      const first = yield* Scope.fork(yield* Scope.Scope)
      const second = yield* Scope.fork(yield* Scope.Scope)

      yield* integrations
        .transform((editor) => editor.update(id, (integration) => (integration.name = "OpenAI")))
        .pipe(Scope.provide(first))
      yield* integrations
        .transform((editor) => editor.update(id, (integration) => (integration.name = "OpenAI Override")))
        .pipe(Scope.provide(second))
      expect((yield* integrations.get(id))?.name).toBe("OpenAI Override")

      yield* Scope.close(second, Exit.void)
      expect((yield* integrations.get(id))?.name).toBe("OpenAI")
      expect((yield* integrations.list()).map((integration) => integration.id)).toEqual([id])
    }),
  )

  it.effect("registers and overrides methods independently", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const first = yield* Scope.fork(yield* Scope.Scope)
      const second = yield* Scope.fork(yield* Scope.Scope)
      const authorize = () =>
        Effect.succeed({
          mode: "auto" as const,
          url: "https://example.com/authorize",
          instructions: "Sign in",
          callback: Effect.never,
        })

      yield* integrations
        .transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "ChatGPT" },
            authorize,
          }),
        )
        .pipe(Scope.provide(first))
      yield* integrations
        .transform((editor) => {
          expect(editor.get(integrationID)).toEqual({ id: integrationID, name: "openai" })
          expect(editor.list()).toEqual([{ id: integrationID, name: "openai" }])
          expect(editor.method.list(integrationID)).toEqual([
            expect.objectContaining({ id: methodID, label: "ChatGPT" }),
          ])
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "ChatGPT Override" },
            authorize,
          })
        })
        .pipe(Scope.provide(second))

      expect((yield* integrations.get(integrationID))?.name).toBe("openai")
      expect((yield* integrations.get(integrationID))?.methods[0]).toMatchObject({ label: "ChatGPT Override" })

      yield* Scope.close(second, Exit.void)
      expect((yield* integrations.get(integrationID))?.methods[0]).toMatchObject({ label: "ChatGPT" })
      expect((yield* integrations.get(integrationID))?.methods).toEqual([expect.objectContaining({ id: methodID })])
    }),
  )

  it.effect("connects with a key and stores the credential", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const bus = yield* Bus.Service
      const integrationID = Integration.ID.make("openai")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: {
            type: "key",
            label: "API key",
            form: [{ type: "string", key: "accountId", title: "Account ID", required: true }],
          },
        }),
      )
      const created = yield* bus
        .subscribe([Credential.Event.Updated, Credential.Event.Switched])
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      expect(
        yield* integrations.connection.key({ integrationID, key: "secret" }).pipe(
          Effect.flip,
          Effect.map((error) => error.cause),
        ),
      ).toEqual(expect.objectContaining({ message: "Missing required form field: accountId" }))

      yield* integrations.connection.key({
        integrationID,
        key: "secret",
        answer: { accountId: "account" },
        label: "Work",
      })

      const stored = yield* credentials.list(integrationID)
      expect(stored).toEqual([
        expect.objectContaining({
          integrationID,
          label: "Work",
          value: Credential.Key.make({ type: "key", key: "secret", metadata: { accountId: "account" } }),
        }),
      ])
      expect((yield* Fiber.join(created)).map((event) => ({ type: event.type, data: event.data }))).toEqual([
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: stored[0]?.id } },
        { type: Credential.Event.Switched.type, data: { credentialID: stored[0]?.id, integrationID } },
      ])
    }),
  )

  it.effect("names unlabeled credentials after the integration", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      yield* integrations.transform((editor) => {
        editor.update(integrationID, (integration) => (integration.name = "OpenAI"))
        editor.method.update({ integrationID, method: { type: "key", label: "API key" } })
      })

      yield* integrations.connection.key({ integrationID, key: "first" })
      yield* integrations.connection.key({ integrationID, key: "second" })
      yield* integrations.connection.key({ integrationID, key: "work", label: "Work" })
      yield* integrations.connection.key({ integrationID, key: "third" })

      expect((yield* credentials.list(integrationID)).map((credential) => credential.label)).toEqual([
        "OpenAI",
        "OpenAI 2",
        "Work",
        "OpenAI 3",
      ])
    }),
  )

  it.live("runs command authentication and stores the final output line", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("company")
      const methodID = Integration.MethodID.make("login")
      // The command prints its secret only after the test has seen it pending, however slow the machine is.
      const release = path.join((yield* tmpdirScoped()).path, "release")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: {
            id: methodID,
            type: "command",
            label: "Log in",
            command: [
              process.execPath,
              "-e",
              `console.error("https://example.com/login"); while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(10); console.log("secret")`,
            ],
          },
        }),
      )

      const attempt = yield* integrations.command.connect({ integrationID, methodID, label: "Work" })
      const pending = yield* eventually(
        integrations.command.status({ integrationID, attemptID: attempt.attemptID }),
        (status) => status.status === "pending" && status.message?.includes("https://example.com/login") === true,
      )
      expect(pending).toMatchObject({ status: "pending", message: "https://example.com/login\n" })
      yield* Effect.promise(() => Bun.write(release, ""))

      expect(
        yield* eventually(
          integrations.command.status({ integrationID, attemptID: attempt.attemptID }),
          (status) => status.status === "complete",
        ),
      ).toEqual({ status: "complete", time: attempt.time })
      expect(yield* credentials.list(integrationID)).toEqual([
        expect.objectContaining({
          integrationID,
          label: "Work",
          value: Credential.Key.make({ type: "key", key: "secret" }),
        }),
      ])
    }),
  )

  it.effect("completes code OAuth once and stores the credential", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () =>
            Effect.succeed({
              mode: "code" as const,
              url: "https://example.com/authorize",
              instructions: "Paste the code",
              callback: (code: string) =>
                Effect.succeed(
                  Credential.OAuth.make({
                    type: "oauth",
                    methodID,
                    access: "access",
                    refresh: "refresh",
                    expires: 1,
                    metadata: { code },
                  }),
                ),
            }),
        }),
      )

      const attempt = yield* integrations.oauth.connect({
        integrationID,
        methodID,
        label: "Personal",
      })
      expect(attempt.mode).toBe("code")
      yield* integrations.oauth.complete({ integrationID, attemptID: attempt.attemptID, code: "1234" })

      expect((yield* credentials.list(integrationID))[0]).toEqual(
        expect.objectContaining({
          integrationID,
          label: "Personal",
          value: Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: "access",
            refresh: "refresh",
            expires: 1,
            metadata: { code: "1234" },
          }),
        }),
      )
    }),
  )

  // ACF (V2-8 S2): upstream revokes before removing; ACF removes (custody-checked) first, then revokes what was removed.
  it.effect("revokes a removed OAuth credential, and still removes it when revocation fails", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const revoked = new Array<string>()
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () => Effect.die("unused authorize"),
          revoke: (credential) =>
            Effect.sync(() => revoked.push(credential.refresh)).pipe(
              Effect.andThen(credential.refresh === "broken" ? Effect.fail(new Error("offline")) : Effect.void),
            ),
        }),
      )
      const create = (refresh: string) =>
        credentials.create({
          integrationID,
          value: Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh, expires: 1 }),
        })
      const working = yield* create("working")
      const broken = yield* create("broken")
      const key = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "sk-test" }),
      })

      yield* integrations.connection.remove(working.id)
      yield* integrations.connection.remove(broken.id)
      yield* integrations.connection.remove(key.id)

      expect(revoked).toEqual(["working", "broken"])
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  // ACF (V2-8 S2): a removal refused by custody (`ifInactive` on the active row, or a foreign owner) keeps the row and
  // never signs it out at the issuer; the same row is revoked once a removal actually succeeds.
  it.effect("does not revoke an OAuth credential whose removal is refused", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const revoked = new Array<string>()
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () => Effect.die("unused authorize"),
          revoke: (credential) => Effect.sync(() => revoked.push(credential.refresh)),
        }),
      )
      const active = yield* credentials.create({
        integrationID,
        value: Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh: "active", expires: 1 }),
      })
      expect(yield* integrations.connection.remove(active.id, { ifInactive: true })).toBe("active")
      expect(revoked).toEqual([])
      expect((yield* credentials.list(integrationID)).map((item) => item.id)).toEqual([active.id])
      expect(yield* integrations.connection.remove(active.id)).toBe("removed")
      expect(revoked).toEqual(["active"])
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  // ACF (V2-8 S2): logout reads nothing before the custody-checked removal. A row whose stored value cannot be decoded
  // is refused to a plugin owner as `foreign` and still deleted by an operator, neither revoked; a decodable row of
  // another owner is refused too.
  it.effect("refuses an undecodable or foreign row to a plugin owner, and lets an operator delete it unrevoked", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const db = (yield* Database.Service).db
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const owner = {}
      const revoked = new Array<string>()
      yield* integrations.transform((editor) =>
        editor.method.update(
          {
            integrationID,
            method: { id: methodID, type: "oauth", label: "ChatGPT" },
            authorize: () => Effect.die("unused authorize"),
            revoke: (credential) => Effect.sync(() => revoked.push(credential.refresh)),
          },
          owner,
        ),
      )
      const malformed = Credential.ID.create()
      yield* db
        .insert(CredentialTable)
        .values({
          id: malformed,
          integration_id: integrationID,
          label: "malformed",
          // An OAuth row without its tokens cannot be decoded.
          value: { type: "oauth", methodID } as unknown as Credential.Value,
          active: false,
        })
        .run()
      const stored = () => db.select({ id: CredentialTable.id }).from(CredentialTable).all()
      expect(yield* integrations.connection.remove(malformed, { owner })).toBe("foreign")
      expect((yield* stored()).map((row) => row.id)).toEqual([malformed])
      const foreign = yield* credentials.create({
        integrationID,
        value: Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh: "foreign", expires: 1 }),
      })
      expect(yield* integrations.connection.remove(foreign.id, { owner: {} })).toBe("foreign")
      expect(yield* integrations.connection.remove(malformed)).toBe("removed")
      expect((yield* stored()).map((row) => row.id)).toEqual([foreign.id])
      expect(revoked).toEqual([])
    }),
  )

  // ACF: logout before the sign-in method registers (plugins still activating, as for a cold operator route) still
  // removes the row, and says remote sign-out was not attempted; a registered method without revoke says nothing.
  it.effect("removes an OAuth row whose method is not registered and reports that sign-out was not attempted", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const logged: unknown[] = []
      const logger = Logger.layer([
        Logger.map(Logger.formatStructured, (entry) => {
          if (Array.isArray(entry.message) && String(entry.message[0]).startsWith("remote sign-out was not attempted"))
            logged.push(entry.message[1])
        }),
      ])
      const create = (methodID: string) =>
        credentials.create({
          integrationID,
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make(methodID),
            access: "access",
            refresh: methodID,
            expires: 1,
          }),
        })
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: Integration.MethodID.make("no-revoke"), type: "oauth", label: "No revoke" },
          authorize: () => Effect.die("unused authorize"),
        }),
      )
      const unregistered = yield* create("unregistered")
      const quiet = yield* create("no-revoke")
      expect(yield* integrations.connection.remove(unregistered.id).pipe(Effect.provide(logger))).toBe("removed")
      expect(yield* integrations.connection.remove(quiet.id).pipe(Effect.provide(logger))).toBe("removed")
      expect(logged).toEqual([{ integrationID, methodID: "unregistered" }])
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  // ACF (V2-8 S2): the token revoked is the one the deleted row held, and the revoke runs after the row is gone.
  it.effect("revokes the row the removal deleted, after it is gone", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      const observed = new Array<{ refresh: string; present: boolean }>()
      const row = { id: undefined as Credential.ID | undefined }
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () => Effect.die("unused authorize"),
          revoke: (credential) =>
            Effect.gen(function* () {
              const present = row.id ? (yield* credentials.get(row.id)) !== undefined : true
              observed.push({ refresh: credential.refresh, present })
            }),
        }),
      )
      const created = yield* credentials.create({
        integrationID,
        value: Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh: "first", expires: 1 }),
      })
      row.id = created.id
      // A refresh that completed before the logout replaced the tokens; the revoke must use the replacement.
      yield* credentials.update(created.id, {
        value: Credential.OAuth.make({ type: "oauth", methodID, access: "access-2", refresh: "rotated", expires: 2 }),
      })
      expect(yield* integrations.connection.remove(created.id)).toBe("removed")
      expect(observed).toEqual([{ refresh: "rotated", present: false }])
    }),
  )

  it.effect("keeps code attempts open when the code is missing and closes them on cancel", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      let closed = false
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () =>
            Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
              Effect.as({
                mode: "code" as const,
                url: "https://example.com/authorize",
                instructions: "Paste the code",
                callback: () => Effect.die("unexpected callback"),
              }),
            ),
        }),
      )

      const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
      expect(
        yield* integrations.oauth.complete({ integrationID, attemptID: attempt.attemptID }).pipe(Effect.flip),
      ).toBeInstanceOf(Integration.CodeRequiredError)
      expect(closed).toBe(false)
      yield* integrations.oauth.cancel({
        integrationID: Integration.ID.make("other"),
        attemptID: attempt.attemptID,
      })
      expect(closed).toBe(false)
      yield* integrations.oauth.cancel({ integrationID, attemptID: attempt.attemptID })
      expect(closed).toBe(true)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  it.effect("completes auto OAuth in the background", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("browser")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Browser" },
          authorize: () =>
            Effect.succeed({
              mode: "auto" as const,
              url: "https://example.com/authorize",
              instructions: "Sign in",
              callback: Effect.succeed(
                Credential.OAuth.make({ type: "oauth", methodID, access: "access", refresh: "refresh", expires: 1 }),
              ),
            }),
        }),
      )

      const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
      yield* Effect.yieldNow
      expect(yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID })).toEqual({
        status: "complete",
        time: attempt.time,
      })
      expect(yield* credentials.list(integrationID)).toHaveLength(1)
    }),
  )

  failingIt.effect("fails the attempt when credential persistence fails", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("chatgpt")
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "ChatGPT" },
          authorize: () =>
            Effect.succeed({
              mode: "code" as const,
              url: "https://example.com/authorize",
              instructions: "Paste the code",
              callback: () =>
                Effect.succeed(
                  Credential.OAuth.make({
                    type: "oauth",
                    methodID,
                    access: "access",
                    refresh: "refresh",
                    expires: 1,
                  }),
                ),
            }),
        }),
      )

      const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
      const exit = yield* integrations.oauth
        .complete({ integrationID, attemptID: attempt.attemptID, code: "1234" })
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
      expect(yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID })).toEqual({
        status: "failed",
        message: "credential persistence failed",
        time: attempt.time,
      })
    }),
  )

  it.effect("fails and closes OAuth attempts when a pending transform throws during persistence", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("replay-fixture")
      const methodID = Integration.MethodID.make("code")
      let closed = false
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Fixture" },
          authorize: () =>
            Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
              Effect.as({
                mode: "code" as const,
                url: "https://example.com/authorize",
                instructions: "Enter the fixture code",
                callback: () =>
                  Effect.succeed(
                    Credential.OAuth.make({
                      type: "oauth",
                      methodID,
                      access: "fixture-access",
                      refresh: "fixture-refresh",
                      expires: 1,
                    }),
                  ),
              }),
            ),
        }),
      )
      const attempt = yield* integrations.oauth.connect({ integrationID, methodID })

      yield* State.batch(
        Effect.gen(function* () {
          const failure = new Error("integration transform failed")
          yield* integrations.transform(() => {
            throw failure
          })
          const exit = yield* integrations.oauth
            .complete({ integrationID, attemptID: attempt.attemptID, code: "fixture-code" })
            .pipe(Effect.exit)

          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
          expect(yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID })).toEqual({
            status: "failed",
            message: failure.message,
            time: attempt.time,
          })
          expect(closed).toBe(true)
          expect(yield* credentials.list(integrationID)).toEqual([])
        }).pipe(Effect.scoped),
      )
    }),
  )

  it.effect("expires abandoned OAuth attempts", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const methodID = Integration.MethodID.make("browser")
      let closed = false
      yield* integrations.transform((editor) =>
        editor.method.update({
          integrationID,
          method: { id: methodID, type: "oauth", label: "Browser" },
          authorize: () =>
            Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
              Effect.as({
                mode: "auto" as const,
                url: "https://example.com/authorize",
                instructions: "Sign in",
                callback: Effect.never,
              }),
            ),
        }),
      )

      const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
      expect(attempt.time.expires - attempt.time.created).toBe(Duration.toMillis(Duration.minutes(10)))
      yield* TestClock.adjust(Duration.minutes(10))
      yield* Effect.yieldNow
      expect(yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID })).toEqual({
        status: "expired",
        time: attempt.time,
      })
      expect(closed).toBe(true)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }),
  )

  testEffect(Layer.empty).effect("stops scrubbing once OAuth attempts drain", () =>
    Effect.gen(function* () {
      const sleeps = yield* trackSleeps
      // ACF (V2-8 located updates): Integration stamps its Location on Updated events, so it needs one.
      const layer = AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, Bus.node]), [
        Location.node.replace(locationLayer),
      ])
      yield* Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const integrationID = Integration.ID.make("openai")
        const methodID = Integration.MethodID.make("browser")
        yield* Effect.yieldNow
        expect(sleeps.pending()).toBe(0)
        expect(sleeps.total()).toBe(0)

        yield* TestClock.adjust("2 minutes")
        expect(sleeps.total()).toBe(0)

        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID,
            method: { id: methodID, type: "oauth", label: "Browser" },
            authorize: () =>
              Effect.succeed({
                mode: "auto" as const,
                url: "https://example.com/authorize",
                instructions: "Sign in",
                callback: Effect.never,
              }),
          }),
        )

        const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
        yield* Effect.yieldNow
        expect(sleeps.pending()).toBe(1)

        yield* TestClock.adjust(Duration.minutes(10))
        yield* Effect.yieldNow
        expect(yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID })).toEqual({
          status: "expired",
          time: attempt.time,
        })

        // After terminal retention (1m), the scrubber removes the entry and parks with zero pending timers.
        yield* TestClock.adjust(Duration.minutes(1))
        yield* Effect.yieldNow
        expect(
          yield* integrations.oauth.status({ integrationID, attemptID: attempt.attemptID }).pipe(Effect.flip),
        ).toBeInstanceOf(Integration.AttemptNotFoundError)
        expect(sleeps.pending()).toBe(0)

        const before = sleeps.total()
        yield* TestClock.adjust(Duration.minutes(5))
        expect(sleeps.pending()).toBe(0)
        expect(sleeps.total()).toBe(before)
      }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, sleeps.clock))
    }),
  )

  it.effect("uses provider-defined OAuth attempt expirations", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const integrationID = Integration.ID.make("openai")
      const created = yield* Clock.currentTimeMillis
      const expirations = [
        created + Duration.toMillis(Duration.minutes(5)),
        created + Duration.toMillis(Duration.minutes(20)),
      ]

      yield* Effect.forEach(expirations, (expiresAt, index) => {
        const methodID = Integration.MethodID.make(`browser-${index}`)
        return Effect.gen(function* () {
          yield* integrations.transform((editor) =>
            editor.method.update({
              integrationID,
              method: { id: methodID, type: "oauth", label: "Browser" },
              authorize: () =>
                Effect.succeed({
                  mode: "auto" as const,
                  url: "https://example.com/authorize",
                  instructions: "Sign in",
                  expiresAt,
                  callback: Effect.never,
                }),
            }),
          )

          const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
          expect(attempt.time).toEqual({ created, expires: expiresAt })
        })
      })
    }),
  )

  it.effect("projects credential and env connections", () => {
    const integrationID = Integration.ID.make("acme")
    return withEnv({ INTEGRATION_TEST_ACME_KEY: "secret", INTEGRATION_TEST_ACME_MISSING: undefined }, () =>
      Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const credentials = yield* Credential.Service
        yield* integrations.transform((editor) =>
          editor.method.update({
            integrationID,
            method: {
              type: "env",
              names: ["INTEGRATION_TEST_ACME_KEY", "INTEGRATION_TEST_ACME_MISSING"],
            },
          }),
        )
        const archived = yield* credentials.create({
          integrationID,
          label: "Archived",
          value: Credential.Key.make({ type: "key", key: "c" }),
        })
        const work = yield* credentials.create({
          integrationID,
          label: "Work",
          value: Credential.Key.make({ type: "key", key: "a" }),
        })
        const personal = yield* credentials.create({
          integrationID,
          label: "Personal",
          value: Credential.Key.make({ type: "key", key: "b" }),
        })

        // Stored credentials and detected env vars appear as connections.
        expect((yield* integrations.get(integrationID))?.connections).toEqual([
          {
            type: "credential",
            method: "key",
            id: personal.id,
            label: "Personal",
          },
          {
            type: "credential",
            method: "key",
            id: work.id,
            label: "Work",
          },
          {
            type: "credential",
            method: "key",
            id: archived.id,
            label: "Archived",
          },
          { type: "env", name: "INTEGRATION_TEST_ACME_KEY" },
        ])
        expect(yield* integrations.connection.active(integrationID)).toEqual({
          type: "credential",
          method: "key",
          id: personal.id,
          label: "Personal",
        })

        const bus = yield* Bus.Service
        const events = new Array<{ type: string; data: unknown }>()
        yield* bus.listen((event) => Effect.sync(() => events.push({ type: event.type, data: event.data })))
        yield* integrations.connection.activate(work.id)

        expect(yield* integrations.connection.active(integrationID)).toEqual({
          type: "credential",
          method: "key",
          id: work.id,
          label: "Work",
        })
        expect((yield* integrations.get(integrationID))?.connections.map((connection) => connection.type)).toEqual([
          "credential",
          "credential",
          "credential",
          "env",
        ])
        expect(events).toEqual([
          { type: Credential.Event.Switched.type, data: { credentialID: work.id, integrationID } },
        ])

        yield* integrations.connection.remove(archived.id)
        expect(events).toEqual([
          { type: Credential.Event.Switched.type, data: { credentialID: work.id, integrationID } },
          { type: Credential.Event.Updated.type, data: { integrationID, credentialID: archived.id } },
        ])

        yield* integrations.connection.remove(work.id)
        expect(yield* integrations.connection.active(integrationID)).toEqual({
          type: "credential",
          method: "key",
          id: personal.id,
          label: "Personal",
        })
        yield* integrations.connection.remove(personal.id)
        expect(yield* integrations.connection.active(integrationID)).toEqual({
          type: "env",
          name: "INTEGRATION_TEST_ACME_KEY",
        })
        expect(events).toEqual([
          { type: Credential.Event.Switched.type, data: { credentialID: work.id, integrationID } },
          { type: Credential.Event.Updated.type, data: { integrationID, credentialID: archived.id } },
          { type: Credential.Event.Updated.type, data: { integrationID, credentialID: work.id } },
          { type: Credential.Event.Switched.type, data: { credentialID: personal.id, integrationID } },
          { type: Credential.Event.Updated.type, data: { integrationID, credentialID: personal.id } },
          { type: Credential.Event.Switched.type, data: { credentialID: null, integrationID } },
        ])
      }),
    )
  })
})

describe("AuthorizationError", () => {
  test("reports the underlying cause message", () => {
    expect(new Integration.AuthorizationError({ cause: new Error("Request failed: 401") }).message).toBe(
      "Request failed: 401",
    )
  })

  test("falls back when the cause carries no message", () => {
    expect(new Integration.AuthorizationError({ cause: new Error() }).message).toBe("Authorization failed")
    expect(new Integration.AuthorizationError({ cause: undefined }).message).toBe("Authorization failed")
  })
})
