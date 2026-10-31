import type { Model } from "@opencode/schema/model"
import type { LabelOrdinal, LabelTemplate, StoredRow } from "@opencode/plugin/effect/acf-context"
import { present, type PresentOptions } from "@opencode/core/acf/context/present"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import { ContextIdentity } from "@opencode/core/acf/context/identity"
import type { RecordEntry } from "@opencode/core/acf/context/validate"
import { toLLMMessagesWithSources } from "@opencode/core/session/runner/to-llm-message"

/** A1's model-free equality entry point for ICM. Uses production presentation AND the real Core converter. */
export function render(input: {
  readonly rows: readonly StoredRow[]
  readonly records: readonly RecordEntry[]
  readonly template: LabelTemplate | null
  readonly model: Model.Ref
  readonly imported?: readonly LabelOrdinal[]
  readonly options?: Omit<PresentOptions, "template">
  readonly providerMetadataKey?: string
}) {
  const rows = present(input.rows, input.records, { ...input.options, template: input.template })
  const labels = plan(rows, ordinals(input.rows, input.imported), input.template)
  const converted = toLLMMessagesWithSources(
    rows.map((row) => row.message),
    input.model,
    input.providerMetadataKey,
    true,
    ContextIdentity.items(input.rows.map((row) => row.message)),
  )
  const messages = ContextIdentity.apply(converted.messages, labels, converted.identities)
  return { rows, labels, messages, sources: ContextIdentity.current(messages, converted.identities) }
}
