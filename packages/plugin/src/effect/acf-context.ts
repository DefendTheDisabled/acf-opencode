export type * from "./acf-context-types.js"

/** ACF context contract, independent of the OpenCode base version. */
export const CONTEXT_API_VERSION = 1
export const HOOK_BUDGETS = { preRender: 50, project: 100, floor: 100, prepared: 25, lifecycle: 1000 } as const
