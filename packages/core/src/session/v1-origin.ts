export * as SessionV1Origin from "./v1-origin.js"

import { sql } from "drizzle-orm"
import { SessionMessageTable } from "./sql.js"

const key = "importedV1"
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A source fact, not a certificate for the legacy snapshot tuples retained for diagnostics. */
export function mark(value: unknown) {
  const metadata = object(value) ? value : {}
  return { ...metadata, acf: { ...(object(metadata.acf) ? metadata.acf : {}), [key]: true } }
}

export function marked(message: { readonly metadata?: Readonly<Record<string, unknown>> }) {
  const acf = message.metadata?.acf
  return object(acf) && acf[key] === true
}

export const predicate = sql`coalesce(json_type(${SessionMessageTable.data}, ${`$.metadata.acf.${key}`}) = 'true', 0)`
