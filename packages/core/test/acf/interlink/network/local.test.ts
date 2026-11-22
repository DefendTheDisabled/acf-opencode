// ACF: CP-ocp-114 (N-T-HELPER/N-T-RENEW: stopped-home acts over the real store; unissued own-key evidence).
import { expect, test } from "bun:test"
import { tmpdir } from "../../../fixture/tmpdir.js"
import * as Local from "../../../../src/acf/interlink/network/local.js"
import { actualValidity } from "./identity.fixtures.js"
import { address, candidate, publish, storeFixture } from "./store.fixtures.js"

const unissued =
  "A signed address from this home's key is missing its issuance record. Keep the evidence; use commissioned retirement of the original grant, then enroll with a fresh key."

test("an unissued own address blocks reuse and renewal and is reported; its issued twin does not", async () => {
  await using root = await tmpdir("peer-local-unissued-")
  const f = await storeFixture(root.path, {}, { validity: actualValidity() })
  try {
    const locator = { homeRoot: f.pathsA.home, vault: f.vault.path }
    expect(Local.inspect(f.vault, f.pathsA, f.referenceA)).toEqual({
      type: "inspected",
      serviceID: f.a.serviceID,
      homeGrantID: f.a.data.grantID,
      generation: "1",
      observation: "The reference matches its verified home grant.",
      // Windows' fixture folder inherits scratch's unsafe grant; the exact walk is store-repair.test.ts's.
      custody: expect.objectContaining({ type: process.platform === "win32" ? "unsafe" : "safe" }),
    })
    const body = address(f, f.a, "1", 41_000)
    publish(
      f,
      candidate(f, (p) => ({
        ...p,
        records: { ...p.records, [body.id]: body },
        addresses: { [f.a.serviceID]: body.id },
      })),
    )
    // The signature is this home's own key; without its issuance ID it is custody evidence, not a repairable fault.
    expect(Local.inspect(f.vault, f.pathsA, f.referenceA)).toMatchObject({ generation: "2", observation: unissued })
    await expect(Local.enroll(f.vault, f.leaseA, f.pathsA, locator)).rejects.toThrow(unissued)
    await expect(Local.renew(f.vault, f.leaseA, f.pathsA, f.referenceA)).rejects.toThrow(
      "A signed own address lacks a retained issuance ID",
    )
    // Sibling home B is not this key's evidence.
    expect(Local.inspect(f.vault, f.pathsB, f.referenceB)).toMatchObject({
      observation: "The reference matches its verified home grant.",
    })
    publish(
      f,
      candidate(f, (p) => ({ ...p, issuedHashes: [...p.issuedHashes, body.id] })),
    )
    expect(Local.inspect(f.vault, f.pathsA, f.referenceA)).toMatchObject({
      generation: "3",
      observation: "The reference matches its verified home grant.",
    })
    expect(await Local.renew(f.vault, f.leaseA, f.pathsA, f.referenceA)).toEqual({
      type: "renewed",
      generation: "4",
      homeGrantID: f.a.data.grantID,
      serviceID: f.a.serviceID,
    })
    expect(await Local.enroll(f.vault, f.leaseA, f.pathsA, locator)).toEqual({
      reference: { format: 1, ...locator, ...pick(f.referenceA) },
      generation: "4",
      reused: true,
    })
  } finally {
    f.vault.close()
  }
})

test("retirement ends only the exact original grant, and a repeat returns its first end", async () => {
  await using root = await tmpdir("peer-local-retire-")
  const f = await storeFixture(root.path, {}, { validity: actualValidity() })
  try {
    const first = Local.retire(f.vault, f.leaseA, f.pathsA, f.referenceA, f.a.data.grantID)
    expect(first).toEqual({
      type: "retired",
      serviceID: f.a.serviceID,
      homeGrantID: f.a.data.grantID,
      endRecordID: expect.any(String),
      revokedAt: expect.any(Number),
      generation: "2",
      observation: "Signed retirement in the local registry only; no K completion or process state is proved.",
    })
    expect(Local.retire(f.vault, f.leaseA, f.pathsA, f.referenceA, f.a.data.grantID)).toEqual(first)
    // B's grant does not bind A's folders: never another home's grant.
    expect(() => Local.retire(f.vault, f.leaseA, f.pathsA, f.referenceA, f.b.data.grantID)).toThrow(
      "does not bind these actual folders",
    )
    expect(Local.inspect(f.vault, f.pathsB, f.referenceB)).toMatchObject({
      generation: "2",
      observation: "The reference matches its verified home grant.",
    })
  } finally {
    f.vault.close()
  }
})

function pick(reference: { bindingID: string; serviceID: string; homeGrantID: string; profileID: string }) {
  const { bindingID, serviceID, homeGrantID, profileID } = reference
  return { bindingID, serviceID, homeGrantID, profileID }
}
