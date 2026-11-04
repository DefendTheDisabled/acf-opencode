export * as ContextMeter from "./meter.js"

import { Cause, Effect, Option } from "effect"
import type { Session } from "@opencode/schema/session"
import type { AcfContextFigure } from "@opencode/schema/acf-context-figure"
import type { Instance } from "../../instance/service.js"
import { ContextFigure } from "./figure.js"
import { ContextRelease } from "./release.js"

/** A fresh attach already reads session.get. Read the live figure there without booting plugins or calling the owner. */
export const attach = Effect.fn("ContextMeter.attach")(function* (
  instances: Instance.Interface,
  session: Session.Info,
): Effect.fn.Return<Session.Info & { readonly acfContextFigure?: AcfContextFigure.Value }> {
  if (instances.live && !(yield* instances.live(session))) return session
  return yield* Effect.gen(function* () {
    const figures = yield* Effect.serviceOption(ContextFigure.Service)
    const figure = Option.isSome(figures) ? figures.value.get(session.id) : undefined
    if (!figure) return session
    const release = yield* Effect.serviceOption(ContextRelease.Service)
    const current = Option.isSome(release) ? yield* release.value.status(session.id) : undefined
    // Re-enroll clears the owner. Until a preparation enrolls it again, the old figure remains obsolete.
    if (current && !current.enrolled) return session
    if (current?.mode === "native") return session
    const status = current?.status ?? figure.status
    // A released projection is no longer the next request. Absence deliberately selects the upstream gauge.
    return status === "released" ? session : { ...session, acfContextFigure: { ...figure, status } }
  }).pipe(
    instances.provide(session),
    Effect.catch((error) =>
      Effect.logWarning("context meter unavailable", { sessionID: session.id, error }).pipe(Effect.as(session)),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("context meter unavailable", { sessionID: session.id, cause }).pipe(Effect.as(session)),
    ),
  )
})
