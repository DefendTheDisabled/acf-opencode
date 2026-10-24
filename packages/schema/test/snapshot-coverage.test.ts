import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Snapshot } from "../src/snapshot.js"
import { SessionMessage } from "../src/session-message.js"
import { SessionEvent } from "../src/session-event.js"
import { Revert, PersistedRevert } from "../src/session-revert.js"
import { SessionV1 } from "../src/v1/session.js"

test("coverage is optional, terminal-only and distinct from presentation", () => {
  const decode = Schema.decodeUnknownSync(SessionMessage.Assistant)
  const encode = Schema.encodeSync(SessionMessage.Assistant)
  const old = {
    id: "msg_old",
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    content: [],
    snapshot: { start: "before", end: "after", files: [] },
    time: { created: 0, completed: 1 },
  }
  expect(encode(decode(old))).not.toHaveProperty("snapshotCoverage")
  for (const status of ["covered", "uncovered", "unavailable"]) {
    expect(encode(decode({ ...old, snapshotCoverage: { status } }))).toHaveProperty("snapshotCoverage.status", status)
  }
  expect(() => decode({ ...old, snapshotCoverage: { status: "pending" } })).toThrow()
  expect(Schema.encodeSync(Snapshot.Coverage)({ status: "uncovered" })).toEqual({ status: "uncovered" })
  const data = Schema.decodeUnknownSync(SessionEvent.Step.Started.data)({
    sessionID: "ses_test",
    assistantMessageID: "msg_test",
    agent: "build",
    model: { providerID: "test", id: "test" },
    started: 0,
    snapshotCoverage: { status: "uncovered" },
  })
  const encoded = Schema.encodeSync(SessionEvent.Step.Started.data)({
    ...data,
    snapshot: undefined,
    snapshotNotice: undefined,
  })
  expect(encoded).not.toHaveProperty("snapshot")
  expect(encoded).not.toHaveProperty("snapshotNotice")
})

test("exact empty and missing redo scope roundtrip differently through current and legacy codecs", () => {
  const decode = Schema.decodeUnknownSync(PersistedRevert)
  const encode = Schema.encodeSync(Revert)
  expect(encode(decode({ messageID: "msg_test", restoreFiles: [] }))).toEqual({
    messageID: "msg_test",
    restoreFiles: [],
  })
  expect(encode(decode({ messageID: "msg_test", snapshot: "old-tree", diff: "old preview" }))).not.toHaveProperty(
    "restoreFiles",
  )
  expect(
    encode(
      decode({
        messageID: "msg_test",
        restoreFiles: ["a.ts"],
        files: [{ path: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "patch" }],
      }),
    ),
  ).toMatchObject({ restoreFiles: ["a.ts"], files: [{ file: "a.ts" }] })
})

test("legacy pending, uncovered, restored and authority-error evidence decodes without being current coverage", () => {
  const decode = Schema.decodeUnknownSync(SessionV1.SnapshotCoverage)
  expect(decode({ status: "pending" })).toEqual({ status: "pending" })
  expect(decode({ status: "restored", episodeID: "episode" })).toEqual({ status: "restored", episodeID: "episode" })
  expect(
    decode({
      status: "uncovered",
      episodeID: "episode",
      ordinal: 6,
      fingerprint: { operation: "capture_stage", reason: "filesystem", path: "a.ts" },
      failuresSinceNotice: 5,
    }),
  ).toHaveProperty("failuresSinceNotice", 5)
  expect(
    Schema.decodeUnknownSync(SessionV1.SnapshotAuthorityError.EffectSchema)({
      name: "SnapshotAuthorityError",
      data: { operation: "capture_authority_barrier", barrier: true, message: "blocked" },
    }),
  ).toHaveProperty("data.barrier", true)
})
