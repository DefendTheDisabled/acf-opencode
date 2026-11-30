// ACF: session_search and session_read are model-facing readers (upstream's sqlite_fts tools). A user-only note
// (ACF-CHANGES "User-only notes": left out of every model request) and a stored refused response ("Content-filter
// recovery": never sent to a model again) must never come back through them. The guards are in
// packages/core/src/session/search.ts: `modelVisible`, a SQL condition on every row query (hits, read windows, anchors,
// cursors), and the `decodeWindowRows` check at the shared formatter boundary (read windows and search snippets).
//
// What each path can show, so each assertion discriminates what it claims:
//   - search finds text the index holds: user, assistant and compaction text, NOT synthetic
//     (`MessageTypes.synthetic` is false). A user-only note is therefore reachable only through read; a refused
//     response through both.
//   - a refusal has two stored forms (SessionRecentText.refused): the `content-filter` finish, and the typed
//     `provider.content-filter` error a stream fails with after text (finish `error`). Both are fixtures here.
//   - the two guards overlap for what a window shows, so removing only one of them leaves the other hiding the row. The
//     SQL guard alone also decides what can be an anchor, how many messages a page holds and which messages cursors
//     name: those assertions (anchor, page fill, cursors) are what fail when only that guard is gone. Nothing observable
//     is left for the decode check alone: the SQL guard has already excluded its rows, so no assertion can fail when
//     only the decode check is removed (by mutation; it is a second layer, not a second behavior).
// Controls that must stay returned: an ordinary synthetic, a note-shaped mark that is not exactly the boolean `true`
// (string "true", number 1: json_extract alone would conflate 1 with true), an ordinary reply and an ordinary provider
// error that is not a refusal.
import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { SessionSearchTools } from "@opencode/core/tool/plugin/session-search"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { drain } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const it = testEffect(SessionSearch.layer.pipe(Layer.provideMerge(makePluginTestLayer())))

const encode = Schema.encodeSync(SessionMessage.Info)
const NOW = Date.parse("2026-11-20T12:00:00Z")
const created = DateTime.makeUnsafe(NOW)
const SESSION = Session.ID.make("ses_visibility")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const msg = (value: string) => SessionMessage.ID.make(`msg_${value}`)

const user = (id: SessionMessage.ID, text: string) =>
  SessionMessage.User.make({ id, type: "user", text, time: { created } })

const synthetic = (id: SessionMessage.ID, text: string, metadata?: Record<string, unknown>) =>
  SessionMessage.Synthetic.make({
    id,
    type: "synthetic",
    text,
    time: { created },
    ...(metadata ? { metadata } : {}),
  })

const assistant = (id: SessionMessage.ID, text: string, end: Pick<SessionMessage.Assistant, "finish" | "error">) =>
  SessionMessage.Assistant.make({
    id,
    type: "assistant",
    agent: Agent.defaultID,
    model,
    content: [SessionMessage.AssistantText.make({ type: "text", text })],
    ...end,
    time: { created, completed: created },
  })

const ids = {
  question: msg("question"),
  note: msg("note"),
  plain: msg("plain"),
  refusedFinish: msg("refused_finish"),
  stringTrue: msg("string_true"),
  refusedError: msg("refused_error"),
  numberOne: msg("number_one"),
  answer: msg("answer"),
  apiError: msg("api_error"),
}

// In stored order. Hidden rows sit between visible ones so a page of two cannot avoid them.
const stored: ReadonlyArray<{
  readonly message: SessionMessage.Info
  readonly text: string
  readonly hidden: boolean
}> = [
  { message: user(ids.question, "okapi question"), text: "okapi question", hidden: false },
  // A user-only note, an ICM receipt for instance: never model-visible.
  {
    message: synthetic(ids.note, "okapi receiptword body", { acf: { userOnly: true } }),
    text: "okapi receiptword body",
    hidden: true,
  },
  // Control: an ordinary synthetic.
  { message: synthetic(ids.plain, "okapi plainword text"), text: "okapi plainword text", hidden: false },
  // A refusal, first stored form: the content-filter finish.
  {
    message: assistant(ids.refusedFinish, "okapi refusedfinishword text", { finish: "content-filter" }),
    text: "okapi refusedfinishword text",
    hidden: true,
  },
  // Controls: only the boolean true marks a note user-only.
  {
    message: synthetic(ids.stringTrue, "okapi stringword text", { acf: { userOnly: "true" } }),
    text: "okapi stringword text",
    hidden: false,
  },
  // A refusal, second stored form: the typed content-filter error, with finish `error`.
  {
    message: assistant(ids.refusedError, "okapi refusederrorword text", {
      finish: "error",
      error: { type: "provider.content-filter", message: "blocked" },
    }),
    text: "okapi refusederrorword text",
    hidden: true,
  },
  {
    message: synthetic(ids.numberOne, "okapi numberword text", { acf: { userOnly: 1 } }),
    text: "okapi numberword text",
    hidden: false,
  },
  // Controls: an ordinary reply, and a provider error that is not a refusal.
  {
    message: assistant(ids.answer, "okapi answerword text", { finish: "stop" }),
    text: "okapi answerword text",
    hidden: false,
  },
  {
    message: assistant(ids.apiError, "okapi apierrorword text", {
      finish: "error",
      error: { type: "provider.api", message: "failed" },
    }),
    text: "okapi apierrorword text",
    hidden: false,
  },
]

const visible = stored.filter((row) => !row.hidden)
const hiddenIDs = stored.filter((row) => row.hidden).map((row) => row.message.id)
const hiddenWords = ["receiptword", "refusedfinishword", "refusederrorword"]
const visibleRead = visible.map((row) => [row.message.id, row.text])

const seed = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const location = yield* Location.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: location.project.id, worktree: AbsolutePath.make(location.directory), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: SESSION,
      project_id: location.project.id,
      parent_id: null,
      slug: "visibility",
      directory: "/project",
      title: "Visibility",
      version: "test",
      time_created: NOW,
      time_updated: NOW,
    })
    .run()
    .pipe(Effect.orDie)
  yield* Effect.forEach(stored, (row, index) => {
    const { id: _, type, ...data } = encode(row.message)
    return db
      .insert(SessionMessageTable)
      .values({
        id: row.message.id,
        session_id: SESSION,
        type,
        seq: index + 1,
        time_created: NOW,
        time_updated: NOW,
        data,
      })
      .run()
      .pipe(Effect.orDie)
  })
  yield* SessionSearchIndex.ensure(db)
  while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}
  return yield* SessionSearch.Service
})

const hits = (output: SessionSearch.SearchOutput) =>
  (output.results ?? []).flatMap((result) => result.matches.map((match) => match.messageID))

const find = (search: SessionSearch.Interface, query: string) =>
  search.search({ query, sessionID: SESSION }).pipe(Effect.map(hits))

const read = (search: SessionSearch.Interface, input: Partial<SessionSearch.ReadInput>) =>
  search.read({ sessionID: SESSION, ...input })

const entries = (page: SessionSearch.ReadOutput) => page.messages.map((message) => [message.messageID, message.text])

// Pages of two, following each page's own cursor until it has none.
const walk = (
  search: SessionSearch.Interface,
  direction: "before" | "after",
  anchor?: SessionMessage.ID,
  remaining = 10,
): Effect.Effect<
  ReadonlyArray<SessionSearch.ReadOutput>,
  SessionSearch.SessionNotFoundError | SessionSearch.MessageNotFoundError
> =>
  Effect.gen(function* () {
    if (remaining === 0) return yield* Effect.die(new Error("a read walk did not end"))
    const page = yield* read(search, { direction, limit: 2, ...(anchor ? { messageID: anchor } : {}) })
    const next = direction === "after" ? page.newer : page.older
    return next ? [page, ...(yield* walk(search, direction, next, remaining - 1))] : [page]
  })

describe("ACF: session_search and session_read never show the model what it may not see", () => {
  it.effect("a refused response is not a search hit in either stored form; an ordinary reply and error are", () =>
    Effect.gen(function* () {
      const search = yield* seed
      expect(yield* find(search, "refusedfinishword")).toEqual([])
      expect(yield* find(search, "refusederrorword")).toEqual([])
      // Synthetic text is not indexed, so this cannot fail today; it holds the contract for the day it is.
      expect(yield* find(search, "receiptword")).toEqual([])
      expect(yield* find(search, "answerword")).toEqual([ids.answer])
      expect(yield* find(search, "apierrorword")).toEqual([ids.apiError])
    }),
  )

  it.effect("a read window lists exactly the model-visible messages and their text, in summary and full form", () =>
    Effect.gen(function* () {
      const search = yield* seed
      for (const full of [false, true]) {
        const page = yield* read(search, { direction: "after", limit: 50, full })
        expect(entries(page)).toEqual(visibleRead)
        for (const word of hiddenWords) expect(JSON.stringify(page)).not.toContain(word)
      }
      // The other directions, and a window around a visible message, hold the same rows.
      expect(entries(yield* read(search, { direction: "before", limit: 50 }))).toEqual(visibleRead)
      expect(entries(yield* read(search, { messageID: ids.stringTrue, limit: 50 }))).toEqual(visibleRead)
    }),
  )

  it.effect("a hidden message cannot be an anchor, and a visible one can", () =>
    Effect.gen(function* () {
      const search = yield* seed
      for (const id of hiddenIDs) {
        for (const direction of ["around", "before", "after"] as const) {
          const error = yield* read(search, { messageID: id, direction }).pipe(Effect.flip)
          expect(error).toBeInstanceOf(SessionSearch.MessageNotFoundError)
        }
      }
      const around = yield* read(search, { messageID: ids.plain, limit: 3 })
      expect(entries(around)).toEqual([
        [ids.question, "okapi question"],
        [ids.plain, "okapi plainword text"],
        [ids.stringTrue, "okapi stringword text"],
      ])
    }),
  )

  it.effect("paging fills every page with visible messages, visits each once and never names a hidden cursor", () =>
    Effect.gen(function* () {
      const search = yield* seed
      const forward = yield* walk(search, "after")
      const backward = yield* walk(search, "before")
      // Six visible messages, two per page: a hidden row between two visible ones costs no page slot.
      for (const pages of [forward, backward]) {
        expect(pages.map((page) => page.messages.length)).toEqual([2, 2, 2])
        const cursors = pages.flatMap((page) => [page.older, page.newer]).filter((id) => id !== undefined)
        expect(cursors.length).toBeGreaterThan(0)
        for (const cursor of cursors) expect(hiddenIDs).not.toContain(cursor)
        for (const word of hiddenWords) expect(JSON.stringify(pages)).not.toContain(word)
      }
      expect(forward.flatMap(entries)).toEqual(visibleRead)
      expect(backward.toReversed().flatMap(entries)).toEqual(visibleRead)
    }),
  )

  // The tools are registered only while sqlite_fts is on, so this turns it on, as tool-session-search.test.ts does.
  it.effect("the model-facing tools return the visible messages and never the hidden ones, with sqlite_fts on", () =>
    Effect.gen(function* () {
      yield* seed
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const tools = yield* Tool.Service
      const bus = yield* Bus.Service
      yield* config.setEntries([
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ sqlite_fts: true }) }),
        }),
      ])
      yield* bus.publish(Event.Updated, {})
      yield* drain
      yield* SessionSearchTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const run = Effect.fnUntraced(function* (code: string) {
        const result = yield* executeTool(tools, {
          sessionID: Session.ID.make("ses_caller"),
          ...toolIdentity,
          call: { type: "tool-call", id: `call-${code.length}`, name: "execute", input: { code } },
        })
        expect(result.status).toBe("completed")
        const first = result.content?.[0]
        return first?.type === "text" ? first.text : ""
      })
      const sessionID = JSON.stringify(SESSION)
      const searched = (query: string) =>
        run(
          `return await tools.opencode.session.search({ query: ${JSON.stringify(query)}, sessionID: ${sessionID} })`,
        ).pipe(Effect.map((text) => hits(Schema.decodeUnknownSync(SessionSearch.SearchOutput)(JSON.parse(text)))))

      // Both refusal forms, and the control reply, through session_search.
      expect(yield* searched("refusedfinishword")).toEqual([])
      expect(yield* searched("refusederrorword")).toEqual([])
      expect(yield* searched("answerword")).toEqual([ids.answer])

      // Everything else through session_read: the note, both refusals and nothing of theirs.
      const text = yield* run(
        `return await tools.opencode.session.read({ sessionID: ${sessionID}, direction: "after", limit: 50 })`,
      )
      expect(entries(Schema.decodeUnknownSync(SessionSearch.ReadOutput)(JSON.parse(text)))).toEqual(visibleRead)
      for (const word of hiddenWords) expect(text).not.toContain(word)
    }),
  )
})
