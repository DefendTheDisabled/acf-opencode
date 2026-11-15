// CP-ocp-056 B1: a refused undo or redo reaches HTTP clients as a typed 409 whose message is safe to show, the
// session keeps its revert state and is not woken, and every other restore failure keeps the generic 500.
// The refusal itself comes from real Git in core's git-restore and session-revert tests; here the snapshot
// service raises the same Snapshot.Error so the server mapping, HTTP encoding and both client codecs are exercised.
import { expect, setDefaultTimeout } from "bun:test"
import { OpenCode } from "@opencode/client"
import { OpenCode as EffectOpenCode } from "@opencode/client/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { Snapshot } from "@opencode/core/snapshot"
import { RelativePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

setDefaultTimeout(30_000)

it.live("encodes a refused undo and redo as a typed 409 through both generated clients", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-revert-refusal-")))
    const ids = { user: SessionMessage.ID.create(), assistant: SessionMessage.ID.create() }
    const outcome: { next: Snapshot.Refusal | "failure" | undefined } = { next: undefined }
    const restored: Array<ReadonlyMap<RelativePath, Snapshot.ID>> = []
    const wakes = { count: 0 }
    const snapshots = Snapshot.Service.of({
      transform: () => Effect.succeed({ dispose: Effect.void }),
      reload: () => Effect.void,
      scopeKey: "server-refusal-fixture",
      isEnabled: () => true,
      capture: () => Effect.succeed(Snapshot.ID.make("tree-current")),
      files: () => Effect.succeed([]),
      diff: () =>
        Effect.succeed([
          { file: "nested/inner.txt", patch: "", additions: 1, deletions: 0, status: "modified" as const },
        ]),
      restore: (input) => {
        const next = outcome.next
        if (next === "failure") return Effect.fail(new Snapshot.Error({ operation: "restore", message: "Git failed" }))
        if (next)
          return Effect.fail(new Snapshot.Error({ operation: "restore", message: "Restore refused", refusal: next }))
        return Effect.sync(() => {
          restored.push(input.files)
        })
      },
    })
    // Deliver the prompt and one snapshotted step the way the runner would, without a model.
    const execution = Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        return SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          isStopping: () => Effect.succeed(false),
          closing: () => Effect.succeed(Effect.void),
          resume: () => Effect.void,
          wake: (sessionID) =>
            Effect.gen(function* () {
              wakes.count++
              if (wakes.count > 1) return
              yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: ids.user })
              yield* bus.publish(SessionEvent.Step.Started, {
                sessionID,
                assistantMessageID: ids.assistant,
                agent: Agent.defaultID,
                model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
                snapshot: Snapshot.ID.make("tree-start"),
                started: 0,
              })
              yield* bus.publish(SessionEvent.Step.Ended, {
                sessionID,
                assistantMessageID: ids.assistant,
                finish: "stop",
                cost: Money.USD.zero,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                snapshot: Snapshot.ID.make("tree-end"),
                files: [RelativePath.make("nested/inner.txt")],
                snapshotCoverage: { status: "covered" },
              })
            }),
          interrupt: () => Effect.succeed(false),
          awaitIdle: () => Effect.void,
        })
      }),
    )
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test-version" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          SessionExecution.node.replace(
            makeGlobalNode({ service: SessionExecution.Service, layer: execution, deps: [Bus.node] }),
          ),
          Snapshot.node.replace(Layer.succeed(Snapshot.Service, snapshots)),
        ],
      },
    )
    const fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)),
      {
        preconnect: globalThis.fetch.preconnect,
      },
    )
    const api = OpenCode.make({ baseUrl: "http://opencode.local", fetch })
    const raw = (method: string, path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method,
            headers: body === undefined ? undefined : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json().catch(() => undefined)) as unknown }
      })
    // The generated Effect client over the same in-process handler, through the standard fetch-backed HttpClient.
    const viaEffect = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      effect.pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))
    const revision = () =>
      raw("GET", `/api/session/${sessionID}`).pipe(
        Effect.map((result) => (result.body as { data: { revert?: { messageID: string } } }).data.revert),
      )

    const created = yield* raw("POST", "/api/session", { location: { directory: tmp.path } })
    const sessionID = Session.ID.make((created.body as { data: { id: string } }).data.id)
    expect((yield* raw("POST", `/api/session/${sessionID}/prompt`, { id: ids.user, text: "prompt" })).status).toBe(200)
    expect(wakes.count).toBe(1)
    const stage = `/api/session/${sessionID}/revert/stage`

    // Undo refused at a nested repository: the exact wire body, then the promise client's thrown Error.
    outcome.next = { reason: "nested_repository_boundary", path: "nested/" }
    const message =
      "Undo refused: nested/ is inside a separate Git repository, which is never changed. No files were changed."
    expect(yield* raw("POST", stage, { messageID: ids.user })).toEqual({
      status: 409,
      body: { _tag: "SnapshotRefusalError", reason: "nested_repository_boundary", path: "nested/", sessionID, message },
    })
    const thrown = yield* Effect.promise(() =>
      api.session.revert.stage({ sessionID, messageID: ids.user }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    )
    // The TUI and app both show `error.message` from this Error and run no success-side effect.
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ name: "SnapshotRefusalError", message, reason: "nested_repository_boundary" })
    const decoded = yield* viaEffect(
      Effect.gen(function* () {
        const client = yield* EffectOpenCode.make({ baseUrl: "http://opencode.local" })
        return yield* client.session.revert.stage({ sessionID, messageID: ids.user }).pipe(Effect.flip)
      }),
    )
    expect(decoded).toMatchObject({
      _tag: "SnapshotRefusalError",
      reason: "nested_repository_boundary",
      path: "nested/",
    })
    expect(yield* revision()).toBeUndefined()

    outcome.next = { reason: "imported_history_files" }
    expect(yield* raw("POST", stage, { messageID: ids.user })).toEqual({
      status: 409,
      body: {
        _tag: "SnapshotRefusalError",
        reason: "imported_history_files",
        sessionID,
        message:
          "Undo refused: imported v1 history cannot restore files. Choose messages-only revert (files: false); files will not be restored. No files or messages were changed.",
      },
    })
    expect(yield* revision()).toBeUndefined()

    // A path that is unsafe to show, or longer than 512 code points, is omitted, never echoed. 512 still shows.
    for (const unsafe of [
      "bell\u0007.txt",
      "rtl\u200e.txt",
      "joiner\u2060.txt",
      "bom\ufeff.txt",
      "\u00e9".repeat(513),
    ]) {
      outcome.next = { reason: "invalid_restore_target", path: unsafe }
      expect(yield* raw("POST", stage, { messageID: ids.user })).toEqual({
        status: 409,
        body: {
          _tag: "SnapshotRefusalError",
          reason: "invalid_restore_target",
          sessionID,
          message:
            "Undo refused: a selected path is not a plain file that can be safely restored (for example, it is a directory or a link). No files were changed.",
        },
      })
    }
    outcome.next = { reason: "invalid_restore_target", path: "\u00e9".repeat(512) }
    expect((yield* raw("POST", stage, { messageID: ids.user })).body).toMatchObject({ path: "\u00e9".repeat(512) })
    for (const file of ["\u{1f469}\u200d\u{1f4bb}.txt", "نامه\u200cها.txt"]) {
      outcome.next = { reason: "invalid_restore_target", path: file }
      expect((yield* raw("POST", stage, { messageID: ids.user })).body).toMatchObject({
        path: file,
        message: expect.stringContaining(file),
      })
    }

    // Any other restore failure keeps the generic response and its log reference.
    outcome.next = "failure"
    expect(yield* raw("POST", stage, { messageID: ids.user })).toMatchObject({
      status: 500,
      body: { _tag: "UnknownError", message: "Unexpected server error. Check server logs for details." },
    })

    // A successful undo stages the revert; a refused redo then keeps it staged and does not wake the session.
    outcome.next = undefined
    expect((yield* raw("POST", stage, { messageID: ids.user })).status).toBe(200)
    expect([...restored[0]!.keys()]).toEqual<string[]>(["nested/inner.txt"])
    const staged = yield* revision()
    expect(staged?.messageID).toBe(ids.user)
    outcome.next = { reason: "gitlink_pointer", path: "nested/" }
    expect(yield* raw("DELETE", `/api/session/${sessionID}/revert`)).toEqual({
      status: 409,
      body: {
        _tag: "SnapshotRefusalError",
        reason: "gitlink_pointer",
        path: "nested/",
        sessionID,
        message:
          "Redo refused: the snapshot records nested/ as a pointer to a separate Git repository, not as file content. No files were changed.",
      },
    })
    const cleared = yield* viaEffect(
      Effect.gen(function* () {
        const client = yield* EffectOpenCode.make({ baseUrl: "http://opencode.local" })
        return yield* client.session.revert.clear({ sessionID }).pipe(Effect.flip)
      }),
    )
    expect(cleared).toMatchObject({ _tag: "SnapshotRefusalError", reason: "gitlink_pointer" })
    expect(yield* revision()).toEqual(staged)
    expect(wakes.count).toBe(1)

    // The redo succeeds once restore does, and only then wakes the session.
    outcome.next = undefined
    yield* Effect.promise(() => api.session.revert.clear({ sessionID }))
    expect(yield* revision()).toBeUndefined()
    expect(wakes.count).toBe(2)
  }),
)
