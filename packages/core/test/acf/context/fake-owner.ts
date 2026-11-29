import { CONTEXT_API_VERSION } from "../../../../plugin/src/promise/acf-context.js"
import type {
  ContextNoticePolicy,
  FloorResult,
  OwnerHooks,
  Projection,
  RegisterInput,
} from "../../../../plugin/src/promise/acf-context.js"

export type Action<T> =
  | { readonly kind: "return"; readonly value: T; readonly delay?: number }
  | { readonly kind: "throw" }
  | { readonly kind: "timeout" }
export interface ScriptedOwnerOptions {
  readonly owner?: string
  readonly preRender?: readonly Action<void>[]
  readonly project?: readonly Action<Projection>[]
  readonly floor?: readonly Action<FloorResult>[]
  readonly prepared?: readonly Action<void>[]
  readonly lifecycle?: readonly Action<void>[]
}
export function scripted(input: ScriptedOwnerOptions = {}) {
  const calls: { hook: keyof OwnerHooks; input: unknown }[] = []
  const notices: ContextNoticePolicy[] = []
  const positions = { preRender: 0, project: 0, floor: 0, prepared: 0, lifecycle: 0 }
  const run = async <T>(
    hook: keyof OwnerHooks,
    value: unknown,
    actions: readonly Action<T>[] | undefined,
    fallback: T,
  ) => {
    calls.push({ hook, input: value })
    const action = actions?.[positions[hook]++]
    if (!action) return fallback
    if (action.kind === "throw") throw new Error(`scripted ${hook}`)
    if (action.kind === "timeout") return new Promise<T>(() => {})
    if (action.delay) await new Promise<void>((resolve) => setTimeout(resolve, action.delay))
    return action.value
  }
  const registration: RegisterInput = {
    owner: input.owner ?? "icm",
    api: CONTEXT_API_VERSION,
    owns: async () => true,
    hooks: {
      preRender: (value) => {
        notices.push(value.notices)
        return run("preRender", value, input.preRender, undefined)
      },
      project: (value) => run("project", value, input.project, { figure: 0, overTrigger: false }),
      floor: (value) => run("floor", value, input.floor, {}),
      prepared: (value) => run("prepared", value, input.prepared, undefined),
      lifecycle: (value) => run("lifecycle", value, input.lifecycle, undefined),
    },
  }
  return { registration, calls, notices }
}
