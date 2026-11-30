import { SqliteClient } from "@effect/sql-sqlite-node"
import { Context, Layer, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { SlowStatement } from "./slow-statement.js"

export const supportsTuningPragmas = true

// Foreign keys default ON in node:sqlite and can be toggled per connection.
export const supportsForeignKeyToggle = true

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
// ACF: V2-71 (CP-ocp-102 row 4) - every statement on the client's connection is timed, and one that holds the
// thread for a second or more logs a warning (SlowStatement).
// ACF: the client's prepared-statement cache is off. A cached statement is shared by every use of the same SQL, and
// `.values` sets its return-arrays flag, steps it in a separate effect and only then resets the flag, so another
// statement of the same SQL on the same transaction's connection can run in between with the wrong row shape.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  Layer.orDie(
    SqliteClient.layer({ ...config, prepareCacheSize: 0 }).pipe(
      Layer.tap((context) => SlowStatement.watch(Context.get(context, SqlClient.SqlClient), config.filename)),
    ),
  )

// node:sqlite has no error class: SQLite failures are an Error marked ERR_SQLITE_ERROR that carries SQLite's extended
// result code in errcode.
const decodeDriverError = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.Literal("ERR_SQLITE_ERROR"), errcode: Schema.Number }),
)

export const resultCode = (cause: unknown) =>
  decodeDriverError(cause).pipe(
    Option.map((error) => error.errcode),
    Option.getOrUndefined,
  )
