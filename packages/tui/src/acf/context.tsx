import { createMemo, createResource, type Accessor } from "solid-js"
import type { SessionInfo } from "@opencode/client"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import type { KeymapCommand } from "../context/keymap"
import { useDialog } from "../ui/dialog"
import { DialogConfirm } from "../ui/dialog-confirm"
import { useToast } from "../ui/toast"

/** Status is a PK read, refreshed on session progress/reconnect and after these commands; preview is on demand only. */
export function createContextCommands(session: Accessor<SessionInfo | undefined>, sessionID: string) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()
  const [status, control] = createResource(
    () =>
      session() &&
      `${sessionID}:${session()!.time.updated}:${data.session.status(sessionID)}:${client.connection.status()}`,
    () => client.api.experimental.session.contextStatus({ sessionID }).catch(() => undefined),
  )
  return createMemo((): (KeymapCommand & { readonly id: string })[] => {
    if (!status()?.enrolled) return []
    if (status()?.released)
      return [
        {
          id: "session.context.reenroll",
          title: "Re-enroll context management",
          group: "Session",
          slash: { name: "context-reenroll" },
          run: () => {
            void client.api.experimental.session.contextReenroll({ sessionID }).then(
              (reply) => {
                if (!reply.ok) {
                  toast.show({ message: "This session is not released.", variant: "error" })
                  return
                }
                void control.refetch()
                data.session.invalidate(sessionID)
                void data.session.sync(sessionID)
              },
              (error) => toast.error(error),
            )
            dialog.clear()
          },
        },
      ]
    return [
      {
        id: "session.context.release",
        title: "Release context management",
        group: "Session",
        slash: { name: "context-release" },
        run: () => {
          void client.api.experimental.session.contextRelease({ sessionID, mode: "preview" }).then(
            (reply) => {
              const preview = reply
              if (preview.mode !== "preview") return
              const size = `${preview.tokens.toLocaleString()} estimated tokens / ${preview.limit > 0 ? preview.limit.toLocaleString() : "unknown"} input limit`
              dialog.replace(() => (
                <DialogConfirm
                  title="Release context management?"
                  message={`${size}\n\n${preview.warning}`}
                  label={{ confirm: "release" }}
                  onConfirm={() => {
                    void client.api.experimental.session.contextRelease({ sessionID, mode: "confirm" }).then(
                      () => {
                        void control.refetch()
                        data.session.invalidate(sessionID)
                        void data.session.sync(sessionID)
                      },
                      (error) => toast.error(error),
                    )
                  }}
                />
              ))
            },
            (error) => toast.error(error),
          )
        },
      },
    ]
  })
}
