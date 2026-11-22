// A second SQLite connection in the test process, for tests that must take or give up a lock at an
// exact moment in Core's retry: the lock is the file's, so another connection holds it as truly as
// another process does.
import { Database } from "bun:sqlite"

export function connect(file: string) {
  return new Database(file)
}

export type Native = ReturnType<typeof connect>
