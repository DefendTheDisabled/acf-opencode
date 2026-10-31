import type { StoredRow } from "../../../../plugin/src/promise/acf-context.js"
import type { FloorResult } from "../../../../plugin/src/promise/acf-context.js"
import { createFake } from "./fake.js"
import { scripted } from "./fake-owner.js"
import { facts, SESSION, template, type ContractAdapter, type Harness } from "./suite.js"

export function fakeAdapter(): ContractAdapter {
  const hosts = new WeakMap<Harness, ReturnType<typeof createFake>>()
  const create = async (
    rows: readonly StoredRow[],
    enroll: boolean,
    snapshot?: ReturnType<typeof createFake>["drive"] extends { snapshot(): infer T } ? T : never,
  ) => {
    const host = createFake(rows, { sessionID: SESSION, snapshot })
    const script = { floor: {} as FloorResult }
    const owner = scripted().registration
    await host.domain.register({
      ...owner,
      labels: template,
      hooks: { ...owner.hooks, floor: async () => script.floor },
    })
    if (enroll) await host.drive.enroll(facts())
    const harness = {
      ...host,
      scriptFloor: (value: FloorResult) => {
        script.floor = value
      },
    }
    hosts.set(harness, host)
    return harness
  }
  return {
    create,
    restart: async (host) => {
      const original = hosts.get(host)
      if (!original) throw new Error("not this adapter's host")
      return create([], false, original.drive.snapshot())
    },
  }
}
