export * as ProfileSystem from "./system.js"

import type { Model } from "@opencode/schema/model"

// ACF role/model profiles (CP-ocp-102 C-3): compiles a role's `system` text that carries model sections,
//
//   Shared role text.
//   <acf-model ids="anthropic/opus-5-5 anthropic/opus-5">
//   Text only these models receive, where it belongs in the role.
//   </acf-model>
//
// for one operation model. Pure text in, text out: the caller supplies the local model keys that selectors are checked
// against, and nothing here reads configuration or availability, caches, or keeps state between calls.
//
// Tag lines stand alone on their line (indentation and trailing blanks are allowed). A section's body stays where it is
// when one of its `provider/model` selectors names the operation model exactly, whatever its variant, and is removed
// with its tag lines otherwise; every other byte, line endings included, is kept. Sections do not nest and selectors
// are not patterns.
//
// A text is *tagged* when a line starts, after indentation, with the whole name `<acf-model` or `</acf-model`. Only a
// tagged text is parsed: in it a malformed tag, unbalanced sections or a lack of unconditional text throws
// CompileError, so a role is never handed to a model as raw tags, swapped for the default persona or left blank. A
// literal reserved line in a tagged text takes one backslash after its indentation, which compile removes. Any other
// text, whitespace-only strings and escape-looking lines without a real tag included, is returned as written; an
// undefined system stays undefined, the native default.

export interface Options {
  /**
   * Label for errors and diagnostics, such as the role file's path or its config key. Error messages say `system`
   * without one.
   */
  readonly source?: string
  /**
   * The local `provider/model` keys that selectors are checked against, disabled and fallback definitions included;
   * no connection status or provider probe. Leave it out when the catalog is not loaded: selectors are then
   * unverified, not unknown.
   */
  readonly models?: ReadonlySet<string>
}

export interface Diagnostic {
  /**
   * `unknown-selector`: a catalog was supplied and lacks the key, the one case to warn about. `unverified-selector`:
   * no catalog was supplied, so the key was not checked and is not a proven typo.
   */
  readonly type: "unknown-selector" | "unverified-selector"
  readonly source?: string
  /** The 1-based line of the opening tag that lists the selector. */
  readonly line: number
  /** The selector as written, `provider/model`. */
  readonly key: string
}

export interface Result {
  /** The role text for the operation model; undefined only when no system was configured. */
  readonly system: string | undefined
  /** Each tag's selectors, once per tag, in line order, whichever sections the operation model keeps. */
  readonly diagnostics: ReadonlyArray<Diagnostic>
}

export type Reason = "malformed" | "selector" | "nested" | "unopened" | "unclosed" | "unconditional"

/** A tagged role that cannot be compiled. `line` is absent when the whole text is at fault. */
export class CompileError extends Error {
  override readonly name = "ProfileSystem.CompileError"
  constructor(
    readonly reason: Reason,
    detail: string,
    readonly source?: string,
    readonly line?: number,
  ) {
    super(`${source ?? "system"}${line === undefined ? "" : `:${line}`}: ${detail}`)
  }
}

// A reserved line starts with the whole name, so `<acf-models>` or `<acf-model-note>` are ordinary text. A well-formed
// reserved line is a tag; any other is malformed. The name boundary is repeated in `escape`, which must agree.
const reserved = /^[\uFEFF \t]*<\/?acf-model(?![\w.:-])/m
const opening = /^[\uFEFF \t]*<acf-model[ \t]+ids="([^"]*)"[ \t]*>[ \t]*$/
const closing = /^[\uFEFF \t]*<\/acf-model[ \t]*>[ \t]*$/
// Exactly one backslash directly before a reserved line: a second backslash or a blank makes the line plain text.
const escape = /^([\uFEFF \t]*)\\(?=<\/?acf-model(?![\w.:-]))/
// provider/model: the provider ends at the first slash and the model id may hold more. A variant is not part of it.
const selectorForm = /^[^/#*?\s]+\/[^#*?\s]+$/
const terminator = /\r?\n$/

/** Same grammar for late effective-config flag validation; escaped-only/inline text does not opt in. */
export function tagged(system: string | undefined) {
  return system !== undefined && reserved.test(system)
}

/** Exact configured provider/model key; shared by section selectors and model-permission declarations. */
export function modelKey(value: string) {
  return selectorForm.test(value)
}

/**
 * The role text for `model`. Only its provider and id select; a variant never does. Throws CompileError for a tagged
 * text that is malformed, unbalanced or has no unconditional text, whichever model is asked for.
 */
export function compile(system: string | undefined, model: Model.Ref | undefined, options?: Options): Result {
  if (system === undefined) return { system, diagnostics: [] }
  if (!tagged(system)) return { system, diagnostics: [] }
  // Each line keeps its own terminator, so a kept line is emitted byte for byte.
  const lines = system.split(/(?<=\n)/)

  // An unqualified catalog view without a configured model exposes common role text, not guessed sections.
  const current = model && `${model.providerID}/${model.id}`
  const source = options?.source
  const models = options?.models
  const fail = (reason: Reason, line: number | undefined, detail: string) =>
    new CompileError(reason, detail, source, line)
  const out: string[] = []
  const diagnostics: Diagnostic[] = []
  let section: { readonly line: number; readonly keep: boolean } | undefined
  let common = false
  for (const [index, raw] of lines.entries()) {
    const line = index + 1
    const text = raw.replace(terminator, "")
    const tag = opening.exec(text)
    if (tag) {
      if (section)
        throw fail(
          "nested",
          line,
          `<acf-model> starts inside the section opened on line ${section.line}; sections do not nest`,
        )
      const keys = [...new Set(tag[1].split(/[ \t]+/).filter((key) => key !== ""))]
      if (keys.length === 0)
        throw fail("selector", line, "<acf-model> lists no model; ids names one or more provider/model selectors")
      const invalid = keys.find((key) => !modelKey(key))
      if (invalid !== undefined)
        throw fail(
          "selector",
          line,
          `invalid selector ${JSON.stringify(invalid)}; use an exact provider/model key without a variant or wildcard`,
        )
      for (const key of keys) {
        if (models?.has(key)) continue
        diagnostics.push({ type: models === undefined ? "unverified-selector" : "unknown-selector", source, line, key })
      }
      section = { line, keep: current !== undefined && keys.includes(current) }
      continue
    }
    if (closing.test(text)) {
      if (!section) throw fail("unopened", line, '</acf-model> closes no section; no <acf-model ids="..."> is open')
      section = undefined
      continue
    }
    if (reserved.test(text))
      throw fail(
        "malformed",
        line,
        `malformed tag line ${JSON.stringify(text.trim().slice(0, 80))}; write <acf-model ids="provider/model ..."> or </acf-model> alone on its line, or put one backslash before a line that should stay literal`,
      )
    if (!section && text.trim() !== "") common = true
    // A discarded section stays discarded, escaped lines included.
    if (section && !section.keep) continue
    out.push(raw.replace(escape, "$1"))
  }
  if (section)
    throw fail(
      "unclosed",
      section.line,
      "the <acf-model> section opened here is never closed; end it with </acf-model> alone on a line",
    )
  if (!common)
    throw fail(
      "unconditional",
      undefined,
      "no text outside the <acf-model> sections; a tagged role needs unconditional text so that no model receives a blank role",
    )
  return { system: out.join(""), diagnostics }
}
