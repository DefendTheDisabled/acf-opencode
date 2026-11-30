export * as Wildcard from "./wildcard.js"

/**
 * Windows always matches without case; `ignoreCase` extends that to other callers, such as file rules on macOS.
 * ACF: CP-ocp-062 DD-1 / ISC 5344. `query`, when given, is the length of the input's literal prefix, and marks the input
 * as a declared pattern (`dir/*`, `a[12]`) checked against an Allow rule: it then matches only when both its concrete
 * spelling and its conservative projection fit the rule, so a narrow `?` Allow never approves a whole folder's `*`.
 */
export function match(input: string, pattern: string, ignoreCase = false, query?: number) {
  const projected = query !== undefined
  // A class denotes one unknown character; its spelling must not satisfy a rule's literal characters.
  // Both the concrete spelling and the pattern projection must fit the rule, including mixed literal/glob batches.
  if (projected && !match(input, pattern, ignoreCase)) return false
  const suffix = projected ? input.slice(query).replace(/\[[^\]\\/]*\]/g, "?") : ""
  if (projected && /[\[\]]/.test(suffix)) return false
  const normalized = (projected ? input.slice(0, query) + suffix : input).replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, projected ? "[^*]" : ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp("^" + escaped + "$", process.platform === "win32" || ignoreCase ? "si" : "s").test(normalized)
}
