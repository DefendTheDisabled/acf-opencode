import { SQLiteError } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Context, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { SlowStatement } from "./slow-statement.js"

export const supportsTuningPragmas = true

// Foreign keys default OFF and can be toggled per connection.
export const supportsForeignKeyToggle = true

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
// ACF: V2-71 (CP-ocp-102 row 4) - every statement on the client's connection is timed, and one that holds the
// thread for a second or more logs a warning (SlowStatement).
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  Layer.orDie(
    SqliteClient.layer(config).pipe(
      Layer.tap((context) => SlowStatement.watch(Context.get(context, SqlClient.SqlClient), config.filename)),
    ),
  )

// bun:sqlite throws SQLiteError, whose errno is SQLite's extended result code.
export const resultCode = (cause: unknown) => (cause instanceof SQLiteError ? cause.errno : undefined)
