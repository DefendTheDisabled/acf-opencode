export function withoutRuntimeBunOptions(env: NodeJS.ProcessEnv) {
  if (env.OPENCODE_ACF_RUNTIME_BUN_OPTIONS === undefined || env.BUN_OPTIONS !== env.OPENCODE_ACF_RUNTIME_BUN_OPTIONS)
    return env
  const result = { ...env }
  delete result.BUN_OPTIONS
  delete result.OPENCODE_ACF_RUNTIME_BUN_OPTIONS
  return result
}
