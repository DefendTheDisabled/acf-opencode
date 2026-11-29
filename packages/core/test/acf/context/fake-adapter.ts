import type { StoredRow } from "../../../../plugin/src/promise/acf-context.js"
import type { FloorResult, LifecycleEvent } from "../../../../plugin/src/promise/acf-context.js"
import { HOOK_BUDGETS } from "../../../../plugin/src/promise/acf-context.js"
import type { Session } from "@opencode/schema/session"
import type { ForkInput } from "./fork.js"
import { createFake, type FakeOptions } from "./fake.js"
import { scripted, type ScriptedOwnerOptions } from "./fake-owner.js"
import { facts, SESSION, template, type ContractAdapter, type Harness } from "./suite.js"
import type { NoticeContractAdapter, NoticeHarness } from "./notice-fixtures.js"

type FakeAdapterOptions = Pick<FakeOptions, "cacheAnchor"> & Pick<ScriptedOwnerOptions, "project">

export function fakeAdapter(options: FakeAdapterOptions = {}) {
  const hosts = new WeakMap<Pick<Harness, "sessionID">, ReturnType<typeof createFake>>()
  const create = async (
    rows: readonly StoredRow[],
    enroll: boolean,
    snapshot?: ReturnType<typeof createFake>["drive"] extends { snapshot(): infer T } ? T : never,
    sessionID: Session.ID = SESSION,
    fail = false,
  ) => {
    const observed = { invalidations: 0 }
    const time = { now: 0 }
    const host = createFake(rows, {
      sessionID,
      snapshot,
      cacheAnchor: options.cacheAnchor,
      now: () => time.now,
      invalidate: async () => {
        observed.invalidations++
      },
    })
    const script = { floor: {} as FloorResult }
    const owner = scripted({ project: options.project, ...(fail ? { lifecycle: [{ kind: "throw" }] } : {}) })
    await host.domain.register({
      ...owner.registration,
      labels: template,
      hooks: { ...owner.registration.hooks, floor: async () => script.floor },
    })
    if (enroll) await host.drive.enroll(facts(0, sessionID))
    const harness = {
      ...host,
      sessionID,
      notices: () => owner.notices,
      events: () =>
        owner.calls.filter((entry) => entry.hook === "lifecycle").map((entry) => entry.input as LifecycleEvent),
      drive: {
        ...host.drive,
        configure: async (input) => {
          const calls = { owns: 0 }
          await host.asOwner(input.caller ?? "icm").register({
            ...owner.registration,
            owner: input.owner ?? "icm",
            api: input.api ?? owner.registration.api,
            requires: input.requires,
            labels: template,
            owns: () => {
              if (input.owns === "throw") throw new Error("scripted owns")
              if (input.owns === "timeout") return new Promise<boolean>(() => {})
              if (input.owns === "overrun-false") {
                if (calls.owns++ > 0) return true
                time.now += HOOK_BUDGETS.owns + 1
                return false
              }
              return input.owns ?? true
            },
            hooks: { ...owner.registration.hooks, floor: async () => script.floor },
          })
        },
        fork: async (input: ForkInput): Promise<Harness> => {
          const copy = host.drive.fork(input)
          const child = await create([], false, copy.snapshot, input.sessionID, input.failCallback)
          await hosts.get(child)!.drive.lifecycle(copy.event)
          return child
        },
      },
      invalidations: () => observed.invalidations,
      scriptFloor: (value: FloorResult) => {
        script.floor = value
      },
    } satisfies Harness & NoticeHarness
    hosts.set(harness, host)
    return harness
  }
  return {
    create,
    restart: async (host: Pick<Harness, "sessionID">) => {
      const original = hosts.get(host)
      if (!original) throw new Error("not this adapter's host")
      return create([], false, original.drive.snapshot(), host.sessionID)
    },
  } satisfies ContractAdapter & NoticeContractAdapter
}
