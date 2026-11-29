import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { SessionNotFoundError } from "../errors.js"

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
          "Experimental: may change without compatibility guarantees. Open User Tasks across this service's sessions, newest first. A task whose session is archived, or whose session or message is gone, is left out. This read never activates a project.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("interlink.userTaskFollow", "/api/experimental/interlink/user-tasks/:id/follow", {
      params: { id: SessionMessage.ID },
      success: AcfUserTasks.Follow,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.interlink.userTaskFollow",
        summary: "Follow a User Task",
        description:
          "Experimental: may change without compatibility guarantees. Record that the user followed this open User Task, so the user's next terminal message in its session closes it. Any authorized client may call it; it is not proof of a human click. When Interlink is disabled, or the task is not open, is archived or is gone, it returns followed false with that reason. Except when disabled, the attempt has still cleared the session's previous follow, so the user's next terminal message there closes nothing.",
      }),
    ),
  )
