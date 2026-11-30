import { VideoID } from "@opencode/schema/generate"
import { Schema } from "effect"
import { SessionSchema } from "../session/schema.js"

const Shell = Schema.Struct({
  kind: Schema.Literal("shell"),
  sessionID: SessionSchema.ID,
  shellID: Schema.String,
  command: Schema.String,
  /** ACF: CP-ocp-083. Only explicitly attached commands are owed to their session. */
  attach: Schema.optionalKey(Schema.Literal(true)),
})
const Image = Schema.Struct({
  kind: Schema.Literal("image"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
  model: Schema.String,
})
const Video = Schema.Struct({
  kind: Schema.Literal("video"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
})
const subagent = {
  kind: Schema.Literal("subagent"),
  childSessionID: SessionSchema.ID,
  agent: Schema.String,
  description: Schema.String,
}

const CodeMode = Schema.Struct({ kind: Schema.Literal("codemode"), sessionID: SessionSchema.ID, jobID: Schema.String })
export const OutstandingItem = Schema.Union([
  Shell,
  Image,
  Video,
  CodeMode,
  Schema.Struct({ ...subagent, sessionID: SessionSchema.ID }),
])
export type OutstandingItem = typeof OutstandingItem.Type

export const RecoverySchema = Schema.Union([
  CodeMode,
  Shell,
  Image,
  Schema.Struct({
    ...Video.fields,
    videoID: VideoID,
    /**
     * ACF: the ID of the environment `path` was checked in when the video was submitted: the requested path's, or the
     * session's for the default path. A restart may write the video only through that same environment, at `path`.
     * Absent on records written before it was kept.
     */
    environment: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    ...subagent,
    parentSessionID: SessionSchema.ID,
    outstanding: Schema.optionalKey(Schema.Array(OutstandingItem)),
    /** ACF: CP-ocp-065 C-2. Child's last stored message position when this run began; absent on older records. */
    since: Schema.optionalKey(Schema.Number),
    /** ACF: CP-ocp-065 C-2. Notice ids of the async launches the child still owed when this run began. */
    debt: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * ACF: CP-ocp-065 C-2, third confirmation. Notice ids of launches a recovery of this run found owed with no
     * receipt (a crash lost it), kept so a later recovery still knows them after their results arrive.
     */
    recovered: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
])

export type Recovery = typeof RecoverySchema.Type
