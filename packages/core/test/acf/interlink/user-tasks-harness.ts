// CP-ocp-121: helpers the User Task tests share, over the Interlink harness's real graph.
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Info } from "@opencode/schema/config"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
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
