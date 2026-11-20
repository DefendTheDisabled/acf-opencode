export * as SessionRetrySettings from "./retry-settings.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Layer } from "effect"
import { State } from "../state.js"

export type Settings = { persistent: boolean; giveUpAfter: number | false }
export type Editor = { configure: (settings: Partial<Settings>) => void }
export interface Interface extends State.Transformable<Editor> {
  readonly get: () => Readonly<Settings>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRetrySettings") {}

export const layer = Layer.sync(Service, () => {
  const state = State.create<Settings, Editor>({
    name: "session-retry",
    // CP-ocp-117: persistent retry is on by default; `retry.persistent: false` restores the standard policy.
    initial: () => ({ persistent: true, giveUpAfter: 10_800_000 }),
    editor: (settings) => ({ configure: (update) => Object.assign(settings, update) }),
  })
  return Service.of({ get: state.get, transform: state.transform, reload: state.reload })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })
