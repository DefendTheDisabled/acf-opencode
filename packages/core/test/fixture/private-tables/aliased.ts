import { sqliteTable, text } from "drizzle-orm/sqlite-core"

const table = sqliteTable
export const Aliased = table("_acf_fixture_aliased", { id: text().primaryKey() })
