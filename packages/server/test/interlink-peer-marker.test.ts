// ACF: CP-ocp-114 §2.2 step 3, §2.10; CP-ocp-113 K 2.8.2a (N-07's marker condition). The pure startup entry's real
// observation of each case, its handle's fact, and K's real own view and `peers` built from exactly that input. Only a
// valid disabled-startup marker gives `absent` with `off(not-active)`; an ordinary absent home gives no handle, so K's
// never-joined bytes are the ones K captured before its marker consumer (`status-marker.base.json`). Synthetic IDs.
import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { readFileSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Scope } from "effect"
import type { NetworkInput } from "@opencode/core/acf/interlink/contract"
import { InterlinkNetworkText as text } from "@opencode/core/acf/interlink/network/text"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../core/test/lib/effect"
import {
  call,
  location,
  nodeList,
  party,
  replacements,
  text as output,
  withDir,
} from "../../core/test/acf/interlink/harness"
import { InterlinkPeerHandle } from "../src/interlink-peer-handle"
import { InterlinkPeerStartup as startup } from "../src/interlink-peer-startup"

const CHANNEL = "local"
const DISABLED_AT = Date.parse("2026-01-02T03:04:00Z")
const HASH = "0".repeat(64)
const BASENAME = "interlink-peer.quarantine-00000000-0000-0000-0000-000000000000.json"

/** A home and its state root, with the public metadata at `<state>/interlink-peer.json` when given. */
async function startupCase(metadata?: (home: string) => unknown) {
  const root = await mkdtemp(path.join(os.tmpdir(), "n07-marker-"))
  const home = path.join(root, "home")
  const state = path.join(home, "state", "opencode")
  await mkdir(state, { recursive: true })
  const real = await realpath(home)
  if (metadata !== undefined) {
    const value = metadata(real)
    await writeFile(path.join(state, startup.lookupName), typeof value === "string" ? value : JSON.stringify(value))
  }
  const observed = await startup.observe({ home, state, channel: CHANNEL })
  await rm(root, { recursive: true, force: true })
  if (observed.type === "reference") throw new Error("Fixture metadata unexpectedly decoded as a reference")
  const handle = InterlinkPeerHandle.fromObservation(observed)
  const network = handle === undefined ? undefined : await Effect.runPromise(handle.bootstrap(Scope.makeUnsafe()))
  return { home: real, observed, network: network as NetworkInput | undefined }
}
const marker = (home: string, channel = CHANNEL) => ({
  format: 1,
  kind: "disabled-startup",
  homeRoot: home,
  channel,
  disabledAt: DISABLED_AT,
  reference: { basename: BASENAME, sha256: HASH },
})

describe("the pure entry's startup cases: only a valid marker is absent with N's diagnostic", () => {
  test("no metadata: no handle at all, so boot passes K no N input", async () => {
    const { observed, network } = await startupCase()
    expect(observed).toEqual({ type: "absent" })
    expect(network).toBeUndefined()
  })

  test("a valid marker for this home and channel: absent, and only its memory-only off(not-active)", async () => {
    const { home, network } = await startupCase((home) => marker(home))
    expect(network?.fact).toEqual({ type: "absent" })
    expect(Object.keys(network!).sort()).toEqual(["dispatchState", "fact"])
    // The marker's own time and explicit target, never a boot clock.
    expect(network?.dispatchState?.()).toEqual({
      type: "off",
      failure: { cause: "not-active", observation: text.disabled(DISABLED_AT, home), since: DISABLED_AT },
    })
    expect(text.disabled(DISABLED_AT, home)).toContain(`at ${text.localTime(DISABLED_AT)} (target ${home})`)
  })

  test("metadata that is not a valid marker for this home is unavailable, never absent", async () => {
    for (const metadata of [
      () => "{ not json",
      (home: string) => marker(path.join(home, "elsewhere")),
      (home: string) => marker(home, "other-channel"),
      (home: string) => ({ ...marker(home), disabledAt: -1 }),
    ]) {
      const { observed, network } = await startupCase(metadata)
      expect(observed).toEqual({ type: "unavailable" })
      expect(network?.fact).toMatchObject({ type: "unavailable", failure: { cause: "reference" } })
      expect(network?.dispatchState).toBeUndefined()
    }
  })
})

// K's real views over exactly the input each case gives, against the bytes K captured before its marker consumer.
const root = realpathSync(os.tmpdir())
const mask = (bytes: string) =>
  [JSON.stringify(root).slice(1, -1), root, root.replaceAll("\\", "/")].reduce(
    (value, part) => value.split(part).join("<tmp>"),
    bytes,
  )
const base = JSON.parse(
  readFileSync(path.join(import.meta.dir, "../../core/test/acf/interlink/peer/status-marker.base.json"), "utf8"),
) as { neverCreated: { own: string; peers: string[] } }
const views = (dir: string) =>
  Effect.gen(function* () {
    const service = yield* AcfInterlink.Service
    yield* service.afterRecovery(yield* service.boot)
    const a = yield* party(yield* location(dir), "principal")
    const own = output(yield* call(a, "session_status", {}))
    return { own: mask(own), peers: [...(yield* service.remotePeers)].map(mask) }
  })
const composed = (network: NetworkInput | undefined) =>
  testEffect(AppNodeBuilder.build(LayerNode.group([...nodeList]), replacements({ enabled: true, network })))

const absentCase = await startupCase()
composed(absentCase.network).live(
  "no metadata, through K's real views: the captured never-joined bytes, with no diagnostic line",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const seen = yield* views(dir)
        expect(seen).toEqual({ own: base.neverCreated.own, peers: base.neverCreated.peers })
        expect(seen.own).not.toContain("the link's diagnostic")
      }),
    ),
)

const markerCase = await startupCase((home) => marker(home))
composed(markerCase.network).live(
  "a valid marker, through K's real views: N's diagnostic, labelled, in place of the never-joined omission",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const seen = yield* views(dir)
        const line = mask(
          `Links to other services: off · the link's diagnostic: ${text.disabled(DISABLED_AT, markerCase.home)}.`,
        )
        expect(seen.own.split("\n")).toContain(line)
        expect(seen.peers[0]).toBe(line)
      }),
    ),
)
