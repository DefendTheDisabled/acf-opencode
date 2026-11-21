// TEST ONLY. No service/database construction. No production module imports this bridge.
import { createRequire } from "node:module"
import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { type Message, type Inbox, type Session, demand, stable } from "../wire.ts"
import { type Launch, final, launchOf, commandOf, eligibility, select } from "../collector.ts"
import { DRIVER, pathWithin, samePath } from "../state.ts"
import { checkCandidates, cleanCommit, gitRead } from "../source.ts"
type Selected = { result?: { id: string }; earlier: Array<{ id: string }>; answer: boolean }
type Native = { final: (value: unknown) => boolean; launchOf: (value: unknown) => Launch | undefined;
  commandOf: (value: unknown) => Launch | undefined;
  eligibility: (rows: readonly unknown[], debt?: readonly Launch[], recovered?: readonly Launch[]) => Map<string, boolean>;
  select: (rows: readonly unknown[], debt?: readonly Launch[], recovered?: readonly Launch[]) => Selected }
type SchemaAPI = { decodeUnknownSync: (schema: unknown) => (value: unknown) => unknown;
  encodeSync: (schema: unknown) => (value: unknown) => unknown }
export type Oracle = { native: Native; decode: (rows: readonly Message[]) => unknown[];
  inbox: (item: Inbox) => unknown; session: (item: Session) => unknown }
export async function loadOracle(): Promise<Oracle> {
  const containing = resolve(dirname(DRIVER), "..", "..", "..")
  const selected = process.env.OPENCODE_INTERLINK_V2_ORACLE_ROOT ?? containing
  demand(isAbsolute(selected), "native oracle root must be an absolute release checkout")
  const root = realpathSync.native(selected)
  demand(samePath(selected, root), "native oracle root must not resolve through a redirect")
  const binary = Bun.which("git")
  demand(binary, "Git is required for the native source oracle")
  const git = (cwd: string, ...args: string[]) => gitRead(binary, cwd, args).trim()
  const driverRoot = realpathSync.native(containing)
  const driverCommit = cleanCommit(driverRoot, binary)
  demand(samePath(realpathSync.native(git(driverRoot, "rev-parse", "--show-toplevel")), driverRoot),
    "public driver must be in its containing release checkout")
  const custody = async () => {
    demand(samePath(realpathSync.native(git(root, "rev-parse", "--show-toplevel")), root), "oracle must be its own checkout")
    for (const checkout of samePath(root, driverRoot) ? [root] : [root, driverRoot]) {
      demand(cleanCommit(checkout, binary) === driverCommit,
        "native oracle and creating driver must remain at the same release commit")
      await checkCandidates(checkout, binary)
    }
  }
  await custody()
  const require = createRequire(join(root, "packages", "core", "package.json"))
  const effectPath = realpathSync.native(require.resolve("effect"))
  demand(pathWithin(root, effectPath), "native oracle effect dependency resolves outside the qualified checkout")
  const effect = await import(pathToFileURL(effectPath).href) as { Schema: SchemaAPI }
  const imported = await import(pathToFileURL(join(root, "packages", "core", "src", "session", "subagent-completion.ts")).href) as Native
  const schema = await import(pathToFileURL(join(root, "packages", "schema", "src", "session-message.ts")).href) as { Info: unknown }
  const inbox = await import(pathToFileURL(join(root, "packages", "schema", "src", "session-inbox.ts")).href) as { Info: unknown }
  const session = await import(pathToFileURL(join(root, "packages", "schema", "src", "session.ts")).href) as { Info: unknown }
  await custody()
  const decode = effect.Schema.decodeUnknownSync(schema.Info)
  const encode = effect.Schema.encodeSync(schema.Info)
  return { native: imported, decode: (rows) => rows.map((row) => {
    const decoded = decode(row)
    // The actual DateTime codec must run: a cast of epoch numbers is NOT an equivalent native fixture.
    demand(typeof (decoded as { time: { created: unknown } }).time.created !== "number", "native DateTime decode was bypassed")
    demand(stable(encode(decoded)) === stable(row), "native fixture changed in schema round-trip")
    return decoded
  }), inbox: effect.Schema.decodeUnknownSync(inbox.Info), session: effect.Schema.decodeUnknownSync(session.Info) }
}
export type Mirror = { final: typeof final; launchOf: typeof launchOf; commandOf: typeof commandOf;
  eligibility: typeof eligibility; select: typeof select }
export const mirror: Mirror = { final, launchOf, commandOf, eligibility, select }
export function assertConformance(oracle: Oracle, rows: Message[], candidate: Mirror = mirror,
  debt: Launch[] = [], recovered: Launch[] = []): void {
  const decoded = oracle.decode(rows)
  const compare = (label: string, actual: unknown, expected: unknown) => demand(stable(actual) === stable(expected), `native semantic mismatch: ${label}`)
  for (const [index, row] of rows.entries()) {
    compare(`final/${row.id}`, candidate.final(row), oracle.native.final(decoded[index]))
    if (row.type !== "assistant") continue
    const parts = (decoded[index] as { content: unknown[] }).content
    row.content.forEach((part, offset) => {
      compare(`launchOf/${row.id}/${offset}`, candidate.launchOf(part), oracle.native.launchOf(parts[offset]))
      compare(`commandOf/${row.id}/${offset}`, candidate.commandOf(part), oracle.native.commandOf(parts[offset]))
    })
  }
  compare("eligibility", [...candidate.eligibility(rows, debt, recovered)], [...oracle.native.eligibility(decoded, debt, recovered)])
  const native = oracle.native.select(decoded, debt, recovered)
  const selected = candidate.select(rows, debt, recovered)
  const projection = (value: Selected) => ({ result: value.result?.id, earlier: value.earlier.map((item) => item.id), answer: value.answer })
  compare("select", projection(selected), projection(native))
}
