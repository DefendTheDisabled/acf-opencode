import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { SessionID } from "@opencode/schema/session-id"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { SessionNotFoundError } from "../errors.js"

export const InterlinkGroup = HttpApiGroup.make("server.interlink").add(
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
