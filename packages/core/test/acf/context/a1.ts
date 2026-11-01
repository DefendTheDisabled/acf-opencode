import type { Model } from "@opencode/schema/model"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { LabelOrdinal, LabelTemplate, PresentedRow, StoredRow } from "@opencode/plugin/effect/acf-context"
import { lineage, metadata, type PresentOptions } from "@opencode/core/acf/context/present"
import { ContextPresentation } from "@opencode/core/acf/context/presentation"
import { ordinals, plan } from "@opencode/core/acf/context/labels"
import type { LabelPlan } from "@opencode/core/acf/context/labels"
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
  readonly ordinals?: ReadonlyMap<SessionMessage.ID, number | undefined>
}) {
  const population = input.options?.population ?? { lo: 0, hi: Number.MAX_SAFE_INTEGER }
  const rows = ContextPresentation.render(input.rows, input.records, {
    ...input.options,
    population,
    lineage: input.options?.lineage ?? lineage(input.records.map(metadata), population),
    template: input.template,
  })
  const labels = plan(rows, input.ordinals ?? ordinals(input.rows, input.imported), input.template)
  return {
    rows,
    labels,
    ...convert({
      rows,
      labels,
      model: input.model,
      providerMetadataKey: input.providerMetadataKey,
      items: ContextIdentity.items(input.rows.map((row) => row.message)),
    }),
  }
}

/** Already-presented variant, used to check the actual selective loader without presenting its products twice. */
export function convert(input: {
  readonly rows: readonly PresentedRow[]
  readonly labels: readonly LabelPlan[]
  readonly model: Model.Ref
  readonly items: ContextIdentity.ItemPositions
  readonly providerMetadataKey?: string
}) {
  const converted = toLLMMessagesWithSources(
    input.rows.map((row) => row.message),
    input.model,
    input.providerMetadataKey,
    true,
    input.items,
    input.labels,
  )
  const messages = ContextIdentity.apply(converted.messages, input.labels, converted.identities)
  return { messages, sources: ContextIdentity.current(messages, converted.identities) }
}
