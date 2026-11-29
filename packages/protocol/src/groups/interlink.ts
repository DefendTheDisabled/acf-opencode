import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { AcfUserActivity } from "@opencode/schema/acf-user-activity"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { PromptInput } from "@opencode/schema/prompt-input"
import { SessionID } from "@opencode/schema/session-id"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import {
  ConflictError,
  InvalidRequestError,
  LocationNotFoundError,
  SessionNotFoundError,
  SnapshotRefusalError,
  UnknownError,
} from "../errors.js"

export const InterlinkGroup = HttpApiGroup.make("server.interlink")
  .add(
    HttpApiEndpoint.get("interlink.view", "/api/experimental/interlink/session/:sessionID", {
      params: { sessionID: SessionID },
      success: AcfInterlinkView.Info,
      error: SessionNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.view",
        summary: "Read a family's open Interlink work",
        description:
          "Experimental: may change without compatibility guarantees. Normalize the session to its native family root and return its open Interlink tasks and holder counts. Disabled or cold Locations return an empty view; this read never activates a project.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("interlink.contacts", "/api/experimental/interlink/session/:sessionID/contacts", {
      params: { sessionID: SessionID },
      success: AcfInterlinkView.Contacts,
      error: SessionNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.contacts",
        summary: "List a family's Interlink contacts",
        description:
          "Experimental: may change without compatibility guarantees. Normalize the session to its native family root and list every existing top-level session that exchanged an admitted Interlink task, message or return with it, in either direction, newest activity first. Each contact includes its session ID, project ID, title, agent and creation/update times; there is no time window. Disabled or cold Locations return no contacts; this read never activates a project.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("interlink.userTasks", "/api/experimental/interlink/user-tasks", {
      success: AcfUserTasks.List,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.userTasks",
        summary: "List open User Tasks",
        description:
          "Experimental: may change without compatibility guarantees. Open User Tasks across this service's sessions, newest first. A task whose session is archived, or whose session or message is gone, is left out. `recent` holds up to ten recently ended ones from the same read, newest ended first, then those whose call is gone. This read never activates a project.",
      }),
    ),
  )
  .add(
    // ACF CP-ocp-125 4.4: the User Activity log, one page per request.
    HttpApiEndpoint.get("interlink.userActivity", "/api/experimental/interlink/user-activity", {
      query: Schema.Struct({
        cursor: Schema.String.pipe(Schema.optional),
        limit: Schema.NumberFromString.pipe(Schema.optional),
      }),
      success: AcfUserActivity.Read,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.userActivity",
        summary: "Read the user's recent activity",
        description:
          "Experimental: may change without compatibility guarantees. One page of the user messages recorded as typed in the terminal, and the User Task answers given on their forms, across this service's sessions, newest first, with each session's current title, project and agent. `limit` is clamped to 1-50. Pass a page's `cursor` to read on below it; a cursor that no longer names the same record answers `reload`. Each read examines a bounded number of records, so a page may hold fewer entries, or none, and still move on. Answers `disabled` when Interlink is off. This read never activates a project.",
      }),
    ),
  )
  .add(
    // ACF CP-ocp-123 4.4: the payload is session.prompt's without `resume`; the answer always wakes its session. The
    // path parameter is `taskID`: generated clients merge path and payload fields, and `id` is the submission's.
    HttpApiEndpoint.post("interlink.userTaskAnswer", "/api/experimental/interlink/user-tasks/:taskID/answer", {
      params: { taskID: SessionMessage.ID },
      payload: Schema.Struct({
        id: SessionMessage.ID.pipe(Schema.optional),
        ...PromptInput.Prompt.fields,
        metadata: SessionInbox.UserPayload.fields.metadata,
        delivery: SessionInbox.Delivery.pipe(Schema.optional),
      }),
      success: AcfUserTasks.Answered,
      // session.prompt's errors; LocationNotFoundError is the one its session-location middleware adds.
      error: [
        ConflictError,
        InvalidRequestError,
        LocationNotFoundError,
        SessionNotFoundError,
        SnapshotRefusalError,
        UnknownError,
      ],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.userTaskAnswer",
        summary: "Answer a User Task",
        description:
          "Experimental: may change without compatibility guarantees. Admit the user's answer to one open User Task as a user message in the task's session, under the submission's own ID, linked to the task, and wake that session. A retry of the same submission is accepted again without a second message. When Interlink is disabled, or the task is gone, archived, closed, already answered or waiting for the answer on its form, the answer is empty, a staged undo would remove the task's call, or the ID already belongs to another message, it returns answered false with that reason and admits nothing. The server records the request's route, as for a prompt; it certifies a client's route, not a person.",
      }),
    ),
  )
