import { expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Hash } from "@opencode/util/hash"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { Money } from "@opencode/schema/money"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Skill } from "@opencode/schema/skill"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextContent } from "@opencode/core/acf/context/content"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextRecordTable } from "@opencode/core/acf/context/tables"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture"
import { fixtureRows } from "./suite"
import { testEffect } from "../../lib/effect"

const it = testEffect(ContextFixture.layer)
const assistant = () => {
  const row = fixtureRows().find((row) => row.message.id === "msg_text")
  if (!row || row.message.type !== "assistant") throw new Error("Missing assistant fixture")
  return { ...row, message: row.message }
}
const user = () => {
  const row = fixtureRows().find((row) => row.message.type === "user")
  if (!row || row.message.type !== "user") throw new Error("Missing user fixture")
  return { ...row, message: row.message }
}
const setup = Effect.fn(function* (row: ReturnType<typeof assistant> | ReturnType<typeof user>) {
  const fixture = yield* ContextFixture.seed()
  yield* ContextFixture.rows(fixture.id, [{ ...row, seq: 100 }])
  const state = yield* ContextFixture.enroll(fixture)
  const commits = yield* ContextCommit.make(() => Effect.void).pipe(
    Effect.provideService(ContextOwners.Service, fixture.owners),
  )
  const result = yield* commits.commit("icm", fixture.id, {
    base: state.revision,
    author: { kind: "operator" },
    records: [{ id: "whole", kind: "omit", intervals: [{ lo: 100, hi: 100 }] }],
  })
  if (!result.ok) throw new Error("Expected whole-row commit")
  return { ...fixture, messageID: row.message.id }
})
const current = Effect.fn(function* (fixture: Effect.Success<ReturnType<typeof setup>>) {
  const row = yield* fixture.db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, fixture.messageID))
    .get()
  if (!row) throw new Error("Missing raw row")
  const [parts] = yield* SessionHistory.withParts(fixture.db, [row])
  return ContextContent.decode(parts!)
})
// Test-local hash-check dispatch: M1c owns the production update hook, which is not merged into M1a.
// Both results pass through the same real committed hash, native row updates and existing retirement projector.
const check = Effect.fn(function* (fixture: Effect.Success<ReturnType<typeof setup>>) {
  const record = yield* fixture.db.select().from(ContextRecordTable).where(eq(ContextRecordTable.id, "whole")).get()
  const expected = record?.content_hash?.[0]
  if (!expected) throw new Error("Missing committed target hash")
  const actual = ContextContent.hash(yield* current(fixture), expected.target)
  if (actual !== expected.hash)
    yield* fixture.bus.publish(AcfContextEvent.Retired, {
      sessionID: fixture.id,
      ids: ["whole"],
      reason: "content-changed",
    })
  return { expected: expected.hash, actual, record: (yield* fixture.store.records(fixture.id))[0]! }
})

it.effect("settle-only native update keeps the committed whole-row hash and record", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(assistant())
    const before = yield* current(fixture)
    if (before.type !== "assistant") throw new Error("Missing assistant")
    yield* fixture.bus.publish(SessionEvent.Step.Ended, {
      sessionID: fixture.id,
      assistantMessageID: fixture.messageID,
      finish: "stop",
      cost: Money.USD.make(1),
      tokens: { input: 11, output: 12, reasoning: 0, cache: { read: 1, write: 2 } },
    })
    const result = yield* check(fixture)
    const after = yield* current(fixture)
    if (after.type !== "assistant") throw new Error("Missing settled assistant")
    expect(after.content).toEqual(before.content)
    // Opposite old-rule control: the native event really changed the envelope, not the content.
    expect(Schema.encodeSync(SessionMessage.Info)(after)).not.toEqual(Schema.encodeSync(SessionMessage.Info)(before))
    expect(result.actual).toBe(result.expected)
    expect(result.record.retired).toBeUndefined()
  }),
)

it.effect("reused native Step.Started keeps the record; real content change still retires it", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(assistant())
    const before = yield* current(fixture)
    if (before.type !== "assistant") throw new Error("Missing assistant")
    yield* fixture.bus.publish(SessionEvent.Step.Started, {
      sessionID: fixture.id,
      assistantMessageID: fixture.messageID,
      agent: ContextFixture.agent,
      model: ContextFixture.model,
      started: 1000,
    })
    const stable = yield* check(fixture)
    const reopened = yield* current(fixture)
    if (reopened.type !== "assistant") throw new Error("Missing reopened assistant")
    expect(reopened.time.completed).toBeUndefined()
    expect(reopened.content).toEqual(before.content)
    expect(Schema.encodeSync(SessionMessage.Info)(reopened)).not.toEqual(Schema.encodeSync(SessionMessage.Info)(before))
    expect(stable.actual).toBe(stable.expected)
    expect(stable.record.retired).toBeUndefined()
    yield* fixture.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: fixture.id,
      messageID: fixture.messageID,
      content: [{ type: "text", text: "different model-visible content" }],
    })
    const changed = yield* check(fixture)
    expect(changed.actual).not.toBe(changed.expected)
    expect(changed.record.retired?.reason).toBe("content-changed")
  }),
)

it.effect("user metadata alone keeps its record, but changed user text changes its hash", () =>
  Effect.gen(function* () {
    const fixture = yield* setup(user())
    const row = yield* fixture.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, fixture.messageID))
      .get()
    if (!row || row.type !== "user") throw new Error("Missing stored user")
    yield* fixture.db
      .update(SessionMessageTable)
      .set({ data: { ...row.data, metadata: { diagnostic: "new" } } })
      .where(eq(SessionMessageTable.id, fixture.messageID))
      .run()
    const stable = yield* check(fixture)
    expect(stable.actual).toBe(stable.expected)
    expect(stable.record.retired).toBeUndefined()
    const message = yield* current(fixture)
    if (message.type !== "user") throw new Error("Wrong user type")
    expect(message.metadata).toEqual({ diagnostic: "new" })
    expect(ContextContent.hash({ ...message, text: "changed" }, { messageID: message.id })).not.toBe(stable.expected)
  }),
)

test("whole-row user hashes cover skill/file payload fields, not mentions or message metadata", () => {
  const source = user().message
  const file = {
    data: "dGV4dA==",
    mime: "text/plain",
    source: { type: "uri" as const, uri: "file:///C:/old.txt" },
    name: "visible.txt",
  }
  const skill = { id: Skill.ID.make("skill"), name: Skill.Name.make("skill"), text: "visible skill" }
  const message = { ...source, files: [file], skills: [skill] }
  const target = { messageID: message.id }
  const expected = ContextContent.hash(message, target)
  expect(ContextContent.hash({ ...message, metadata: { changed: true } }, target)).toBe(expected)
  expect(ContextContent.hash({ ...message, agents: [{ name: "different selection" }] }, target)).toBe(expected)
  expect(
    ContextContent.hash(
      {
        ...message,
        files: [
          {
            ...file,
            mention: { start: 1, end: 2, text: "mention" },
          },
        ],
      },
      target,
    ),
  ).toBe(expected)
  expect(ContextContent.hash({ ...message, skills: [{ ...skill, name: Skill.Name.make("different") }] }, target)).toBe(
    expected,
  )
  expect(ContextContent.hash({ ...message, skills: [{ ...skill, text: "different" }] }, target)).not.toBe(expected)
  expect(ContextContent.hash({ ...message, files: [{ ...file, data: "bmV3" }] }, target)).not.toBe(expected)
  expect(ContextContent.hash({ ...message, files: [{ ...file, name: "other.txt" }] }, target)).not.toBe(expected)
  expect(ContextContent.hash({ ...message, files: [{ ...file, description: "new description" }] }, target)).not.toBe(
    expected,
  )
})

test("item targets retain their exact encoded-item hashes while whole assistant rows exclude the envelope", () => {
  const message = assistant().message
  const encoded = Schema.encodeSync(SessionMessage.Info)(message)
  if (encoded.type !== "assistant") throw new Error("Missing encoded assistant")
  const expected = ContextContent.hash(message, { messageID: message.id })
  const child = { ...message, id: SessionMessage.ID.make("msg_child"), model: ContextFixture.model }
  expect(ContextContent.hash(child, { messageID: child.id })).toBe(expected)
  expect(
    ContextContent.hash(
      {
        ...message,
        metadata: { changed: true },
        finish: "stop",
        tokens: { input: 99, output: 88, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      { messageID: message.id },
    ),
  ).toBe(expected)
  expect(ContextContent.hash(message, { messageID: message.id, ordinal: 0 })).toBe(
    Hash.sha256(JSON.stringify(encoded.content[0])),
  )
  expect(ContextContent.hash(message, { messageID: message.id })).toBe(Hash.sha256(JSON.stringify(encoded.content)))
})

test("user attachment hashes keep canonical bytes/refs and locations without copying rendering policy", () => {
  const message = user().message
  const target = { messageID: message.id }
  const image = {
    data: "aW1hZ2U=",
    mime: "image/png",
    source: { type: "inline" as const },
    name: "image.png",
    mention: { start: 0, end: 1, text: "same" },
  }
  const expected = ContextContent.hash({ ...message, files: [image] }, target)
  expect(
    ContextContent.hash({ ...message, files: [{ ...image, mention: { start: 9, end: 10, text: "other" } }] }, target),
  ).toBe(expected)
  for (const mime of ["image/png", "application/pdf", "application/x-directory"]) {
    const file = { ...image, mime, source: { type: "uri" as const, uri: "file:///C:/one" } }
    expect(
      ContextContent.hash({ ...message, files: [{ ...file, source: { type: "uri", uri: "file:///C:/two" } }] }, target),
    ).not.toBe(ContextContent.hash({ ...message, files: [file] }, target))
  }
  const stored = { mime: "image/png", source: { type: "inline" as const }, uri: `media:${"a".repeat(64)}` }
  expect(ContextContent.hash({ ...message, files: [stored] }, target)).not.toBe(
    ContextContent.hash({ ...message, files: [{ ...stored, uri: `media:${"b".repeat(64)}` }] }, target),
  )
})
