import { SnapshotNotices } from "@opencode/client/snapshot-notices"
import { Button } from "@opencode/ui/button"
import { useDialog, useI18n } from "@opencode/ui/context"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Schema } from "effect"
import { createEffect, onCleanup } from "solid-js"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { Persistence } from "@/runtime/persistence/schema"
import type { SessionModel } from "./model"

export function useSnapshotNotices(session: SessionModel, blocked: () => boolean) {
  const dialog = useDialog()
  const i18n = useI18n()
  const id = "snapshot-acknowledgement"
  const showing = { key: "" }
  onCleanup(() => {
    if (dialog.active?.id === id) dialog.close(id)
  })
  const [acknowledged, acknowledge, , ready] = persisted(
    { ...Persist.global("snapshot-acknowledgements"), sync: false },
    Persistence.struct({ confirmed: Persistence.record(Schema.Boolean) }),
    { confirmed: {} },
  )
  const pending = () =>
    SnapshotNotices.pending(
      session.history.messages().flatMap((message) => (message.type === "assistant" ? [message] : [])),
      (key) => acknowledged.confirmed[key] === true,
    )
  createEffect(() => {
    const notice = pending()
    if (dialog.active?.id === id && (!notice || notice.key !== showing.key || blocked())) {
      dialog.close(id)
      return
    }
    if (!ready() || !notice || blocked() || dialog.active) return
    showing.key = notice.key
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void dialog.show(
      () => (
        <Dialog>
          <DialogHeader>
            <DialogTitle>{i18n.t("ui.snapshot.title")}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            {i18n.t(pending()?.recovered ? "ui.snapshot.acknowledgeRecovered" : "ui.snapshot.acknowledge")}
          </DialogBody>
          <DialogFooter>
            <Button
              autofocus
              onClick={() => {
                acknowledge("confirmed", notice.key, true)
                dialog.close(id)
              }}
            >
              {i18n.t("ui.common.confirm")}
            </Button>
          </DialogFooter>
        </Dialog>
      ),
      undefined,
      id,
      controller.signal,
    )
  })
}
