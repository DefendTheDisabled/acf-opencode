import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { HttpApiBuilder } from "effect/http-api"
import { Effect } from "effect"
import { Api } from "../api"
import { missingSession } from "./session-error"

export const InterlinkHandler = HttpApiBuilder.group(Api, "server.interlink", (handlers) =>
  Effect.gen(function* () {
    const interlink = yield* AcfInterlink.Service
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    const provide = <A, R>(effect: Effect.Effect<A, Session.NotFoundError, R>) =>
      effect.pipe(
        Effect.provideService(AcfInterlink.Service, interlink),
        Effect.provideService(LocationServiceMap.Service, locations),
        Effect.provideService(Session.Service, sessions),
        Effect.catchTag("Session.NotFoundError", missingSession),
      )
    return (
      handlers
        .handle("interlink.view", ({ params }) => provide(InterlinkWindow.read(params.sessionID)))
        .handle("interlink.contacts", ({ params }) => provide(InterlinkWindow.contacts(params.sessionID)))
        // CP-ocp-121 C15: the disabled service answers an empty, disabled list and `disabled` follows.
        .handle("interlink.userTasks", () => interlink.userTasks.list())
        .handle("interlink.userTaskFollow", ({ params }) => interlink.userTasks.follow(params.id))
    )
  }),
)
