import { isSnapshotRefusalError } from "@opencode/client/promise"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { useDialog } from "../../ui/dialog"
import { DialogConfirm } from "../../ui/dialog-confirm"

export function useRevert() {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  return (input: { sessionID: string; messageID: string }) =>
    client.api.session.revert
      .stage(input)
      .then(() => true)
      .catch(async (error) => {
        if (!isSnapshotRefusalError(error) || error.reason !== "imported_history_files") throw error
        const label = data.session.get(input.sessionID)?.revert?.restoreFiles?.length
          ? "Undo messages only; files will not be restored by this undo. Your earlier pending undo is cancelled first, which brings back the file changes it had undone."
          : "Undo messages only; files will not be restored"
        const confirmed = await new Promise<boolean>((resolve) =>
          dialog.replace(
            () => (
              <DialogConfirm
                title="Undo messages only"
                message={label}
                label={{ confirm: "Undo messages only" }}
                onConfirm={() => resolve(true)}
              />
            ),
            () => resolve(false),
          ),
        )
        if (!confirmed) return false
        await client.api.session.revert.stage({ ...input, files: false })
        return true
      })
}
