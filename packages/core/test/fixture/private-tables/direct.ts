import { sqliteTable, text } from "drizzle-orm/sqlite-core"

export const Direct = sqliteTable("_acf_fixture_direct", { id: text().primaryKey() })
