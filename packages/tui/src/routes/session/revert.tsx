import { isSnapshotRefusalError } from "@opencode/client/promise"
import { useClient } from "../../context/client"
import { useDialog } from "../../ui/dialog"
import { DialogConfirm } from "../../ui/dialog-confirm"

export function useRevert() {
  const client = useClient()
  const dialog = useDialog()
  return (input: { sessionID: string; messageID: string }) =>
    client.api.session.revert
      .stage(input)
      .then(() => true)
      .catch(async (error) => {
        if (!isSnapshotRefusalError(error) || error.reason !== "imported_history_files") throw error
        const confirmed = await new Promise<boolean>((resolve) =>
          dialog.replace(
            () => (
              <DialogConfirm
                title="Undo messages only"
                message="Undo messages only; files will not be restored"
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
