import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { ConflictError, InvalidRequestError, UnknownError } from "@opencode/protocol/errors"
import { HttpApiBuilder } from "effect/http-api"
import { Effect } from "effect"
import { Api } from "../api"
import { locationErrors } from "../location"
import { InterlinkIngress } from "./interlink-origin"
import { failedRestore, missingSession } from "./session-error"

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
        // CP-ocp-121 C15: the disabled service answers an empty, disabled list.
        .handle("interlink.userTasks", () => interlink.userTasks.list())
        // CP-ocp-125 4.4: the disabled service answers `disabled`; a bad cursor answers `reload`, not an error.
        .handle("interlink.userActivity", ({ query }) =>
          interlink.userActivity.read({ cursor: query.cursor, limit: query.limit }),
        )
        // CP-ocp-123 4.4: the server stamps the answer itself; Core admits it only if its checks pass. The disabled
        // service answers `disabled` and admits nothing. The error mapping is the prompt handler's.
        .handle(
          "interlink.userTaskAnswer",
          Effect.fn(function* (ctx) {
            return yield* interlink.userTasks
              .answer({
                id: ctx.params.taskID,
                messageID: ctx.payload.id,
                prompt: {
                  text: ctx.payload.text,
                  files: ctx.payload.files,
                  agents: ctx.payload.agents,
                  skills: ctx.payload.skills,
                },
                metadata: yield* InterlinkIngress.answer(ctx.payload.metadata),
                delivery: ctx.payload.delivery,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag("Session.PromptConflictError", (error) =>
                  Effect.fail(
                    new ConflictError({
                      message: `Prompt message ID conflicts with an existing durable record: ${error.messageID}`,
                      resource: error.messageID,
                    }),
                  ),
                ),
                // The refusal names the task's session, read only on this path; a task's row is never deleted.
                Effect.catchTag("Snapshot.Error", (error) =>
                  interlink.userTasks
                    .get(ctx.params.taskID)
                    .pipe(
                      Effect.flatMap((found) =>
                        found === undefined
                          ? Effect.die(error)
                          : failedRestore("commit", found.row.sender_session)(error),
                      ),
                    ),
                ),
                Effect.catchTag("Session.AttachmentError", (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message, field: "files" })),
                ),
                Effect.catchTag("Session.SkillNotFoundError", (error) =>
                  Effect.fail(new InvalidRequestError({ message: `Skill not found: ${error.skill}`, field: "skills" })),
                ),
                // Upstream's Skill.LoadError (a named skill that cannot be read) is session.prompt's 502, which this
                // route does not declare; it answers the 500 an unmapped failure got, with the reason.
                Effect.catchTag("Skill.LoadError", (error) =>
                  Effect.fail(new UnknownError({ message: `Skill ${error.skill} could not be loaded: ${error.message}` })),
                ),
                locationErrors,
              )
          }),
        )
    )
  }),
)
