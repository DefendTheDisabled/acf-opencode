import { sqliteTable, text } from "drizzle-orm/sqlite-core"

// Not a declaration: sqliteTable("_acf_fixture_comment", { id: text() })
export const Public = sqliteTable("fixture_public", { id: text().primaryKey() })
