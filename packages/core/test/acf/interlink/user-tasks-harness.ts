// CP-ocp-121: helpers the User Task tests share, over the Interlink harness's real graph.
import { sql } from "drizzle-orm"
import { Effect, Stream } from "effect"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { Info } from "@opencode/schema/config"
import { Bus } from "@opencode/core/bus"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
import { Form } from "@opencode/core/form"
import type { SessionMessage } from "@opencode/core/session/message"
import { Integration } from "@opencode/core/integration"
import { call, configuration, type Party } from "./harness"

export const on = { enabled: true, user_tasks: true }

/** The stock agents, with User Tasks on unless `interlink` is given. */
export const config = (input: { interlink?: Record<string, unknown>; agents?: Record<string, unknown> } = {}) => ({
  ...configuration,
  agents: { ...configuration.agents, ...input.agents },
  interlink: input.interlink ?? on,
})

export const userTask = (from: Party, prompt: string, extra: Record<string, unknown> = {}, options = {}) =>
  call(from, "interlink", { kind: "task", user: true, prompt, ...extra }, options)

export const rows = (sessionID?: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const exists = yield* db
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_acf_user_task'`)
      .pipe(Effect.orDie)
    if (exists.length === 0) return []
    return yield* db
      .all<{
        id: string
        sender_session: string
        sender_message: string
        sender_call: string
        subject: string
        state: string
      }>(
        sessionID === undefined
          ? sql`SELECT id, sender_session, sender_message, sender_call, subject, state FROM _acf_user_task ORDER BY time_created`
          : sql`SELECT id, sender_session, sender_message, sender_call, subject, state FROM _acf_user_task WHERE sender_session = ${sessionID} ORDER BY time_created`,
      )
      .pipe(Effect.orDie)
  })

export const tableExists = (name: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const found = yield* db
      .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`)
      .pipe(Effect.orDie)
    return found.length > 0
  })

export const nativeTable = tableExists("_acf_interlink")

/** CP-ocp-123: the party's Location's pending forms, as a client lists them. */
export const pendingForms = (scoped: Party["scoped"]) =>
  Form.Service.use((forms) => forms.list()).pipe(Effect.provide(scoped))

/** Waits for the first pending form in the party's Location, as a client would show it. */
export const pendingForm = (scoped: Party["scoped"]) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      const [form] = yield* pendingForms(scoped)
      if (form !== undefined) return form
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die(new Error("no form was shown"))
  })

export const replyForm = (scoped: Party["scoped"], id: Form.ID, answer: Form.Answer) =>
  Form.Service.use((forms) => forms.reply({ id, answer })).pipe(Effect.provide(scoped), Effect.orDie)

/** Esc on the form (no message), or a client's cancel with one (`opencode run`, ACP). */
export const cancelForm = (scoped: Party["scoped"], id: Form.ID, message?: string) =>
  Form.Service.use((forms) => forms.cancel(id, message === undefined ? undefined : { message })).pipe(
    Effect.provide(scoped),
    Effect.orDie,
  )

/** The user's list across the service, as the list route serves it. */
export const userTaskList = AcfInterlink.Service.use((service) => service.userTasks.list())

/** A task as the list shows it, or undefined when it is not listed (not open, hidden or gone). */
export const listed = (id: string) => userTaskList.pipe(Effect.map((list) => list.tasks.find((task) => task.id === id)))

/** Every changed event, by session, from now on. */
export const changes = Effect.gen(function* () {
  const seen: string[] = []
  yield* (yield* Bus.Service).subscribe(AcfUserTasks.Changed).pipe(
    Stream.runForEach((event) => Effect.sync(() => seen.push(event.data.sessionID))),
    Effect.forkScoped({ startImmediately: true }),
  )
  return seen
})

/** The task's stored state and what answered it. */
export const stored = (id: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const [row] = yield* db
      .all<{
        state: string
        answered_by: string | null
      }>(sql`SELECT state, answered_by FROM _acf_user_task WHERE id = ${id}`)
      .pipe(Effect.orDie)
    return row
  })

/** The task's ID from a User Task call's result. */
export const idOf = (result: { readonly metadata?: Record<string, unknown> }) =>
  (result.metadata as { user_task: { id: SessionMessage.ID } }).user_task.id

/** Forces the Location to reload its configuration files, as a file watch would. */
export const reload = (scoped: Party["scoped"]) =>
  Config.Service.use((config) => {
    if (!config.integration) return Effect.die("native integration reload is absent")
    const id = Integration.ID.make("user-tasks-test-reload")
    return config.integration(
      id,
      new ConfigIntegration.Document({
        type: "document",
        integrationID: id,
        connection: { type: "env", name: "USER_TASKS_TEST_NO_CREDENTIALS" },
        info: new Info({}),
      }),
    )
  }).pipe(Effect.provide(scoped))
