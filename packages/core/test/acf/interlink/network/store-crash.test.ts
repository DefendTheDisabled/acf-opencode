// ACF: CP-ocp-114 (OS releases real leases/guard; a killed publisher leaves old-or-new complete state, never promoted temp).
import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { holder } from "./store.fixtures.js"

async function cutMessage(
  stream: ReadableStream<Uint8Array>,
): Promise<{ vault: string; home: string; oldGeneration: string; newGeneration: string; endRecordID: string }> {
  const reader = stream.getReader()
  let text = ""
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) throw new Error(`The owned writer exited before its crash cut: ${text}`)
      text += new TextDecoder().decode(part.value)
      const line = text.split(/\r?\n/).find((value) => value.startsWith("N02_CUT "))
      if (line && text.endsWith("\n")) return JSON.parse(line.slice("N02_CUT ".length))
    }
  } finally {
    reader.releaseLock()
  }
}

test.each(["after-read", "before-replace", "after-replace"])(
  "a killed actual writer at %s releases the guard and keeps one complete generation",
  async (cut) => {
    await using root = await tmpdir("peer-crash-fixture-")
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "store-crash.worker.ts"), cut, root.path],
      { stdout: "pipe", stderr: "pipe" },
    )
    const errors = new Response(child.stderr).text()
    try {
      const manifest = await cutMessage(child.stdout)
      expect(child.exitCode).toBeNull()
      child.kill("SIGKILL")
      expect(await child.exited).not.toBe(0)
      expect(await errors).toBe("")
      const vault = await InterlinkNetworkStore.open(manifest.vault)
      try {
        const lease = vault.lease(manifest.home, holder())
        if ("type" in lease) throw new Error("The OS did not release the killed owner's home lease")
        const read = vault.read()
        if ("type" in read) throw new Error("The OS did not release the killed owner's registry guard")
        try {
          expect(read.registry.generation).toBe(
            cut === "after-replace" ? manifest.newGeneration : manifest.oldGeneration,
          )
          expect(JSON.stringify(read.registry).includes(manifest.endRecordID)).toBe(cut === "after-replace")
        } finally {
          read.release()
        }
        // Bun's directory observer cannot enumerate a Volume-GUID spelling; use the fixture's equivalent input alias.
        const temps = (await readdir(join(root.path, "vault"))).filter((name) => name.startsWith("registry.json.tmp."))
        expect(temps.length > 0).toBe(cut === "before-replace")
        // Another guarded read still ignores the higher-generation complete temp at the pre-replace cut.
        const again = vault.read()
        if ("type" in again) throw new Error("Unexpected busy")
        expect(again.registry.generation).toBe(
          cut === "after-replace" ? manifest.newGeneration : manifest.oldGeneration,
        )
        again.release()
      } finally {
        vault.close()
      }
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL")
        await child.exited
      }
    }
  },
)
