export * as Wildcard from "./wildcard.js"

export function match(input: string, pattern: string, query = false, prefix = 0) {
  // Only an Allow evaluation of a declared pattern query uses this conservative projection.
  // A class denotes one unknown character; its spelling must not satisfy a rule's literal characters.
  // Both the concrete spelling and the pattern projection must fit the rule, including mixed literal/glob batches.
  if (query && !match(input, pattern)) return false
  const suffix = query ? input.slice(prefix).replace(/\[[^\]\\/]*\]/g, "?") : ""
  if (query && /[\[\]]/.test(suffix)) return false
  const normalized = (query ? input.slice(0, prefix) + suffix : input).replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, query ? "[^*]" : ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized)
}
