// ACF CP-ocp-104 2.2: "Set user name". Writes upstream's own `username` into the global configuration through the
// partial config update: the default. Native configuration precedence is kept, so a project that sets its own
// `username` still wins in that project, and the dialog says so (B12-01). Where the Interlink marker is on, the
// effective name labels this terminal's input to the model; the server applies a change once the configuration
// reloads, so the dialog says that too rather than claiming it took effect at once.
import { createSignal } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

export const USER_NAME_NOTE =
  "Sets your global default name. Where the Interlink marker is on, it labels what you type in this terminal, unless a project's own configuration sets a username, which then takes precedence there. It applies once the configuration reloads, normally in under a second; input sent before then carries the previous name."

export function DialogUserName() {
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme()
  const [busy, setBusy] = createSignal(false)
  return (
    <DialogPrompt
      title="Set user name"
      placeholder="Your name"
      description={() => <text fg={theme.text.muted}>{USER_NAME_NOTE}</text>}
      busy={busy()}
      busyText="Saving."
      onCancel={() => dialog.clear()}
      onConfirm={(value) => {
        const name = value.trim()
        if (name === "") {
          toast.show({ variant: "error", message: "Enter a name." })
          return
        }
        setBusy(true)
        void client.api.experimental.config
          .update({ username: name })
          .then(() => {
            dialog.clear()
            toast.show({
              variant: "success",
              message: `Default user name set to ${name}. A project's own username still takes precedence; it applies once the configuration reloads.`,
            })
          })
          .catch((cause: unknown) => {
            setBusy(false)
            toast.show({ variant: "error", message: errorMessage(cause) })
          })
      }}
    />
  )
}
