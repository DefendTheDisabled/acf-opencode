import type { Accessor } from "solid-js"
import type { ActiveComposerAdapter, ComposerControls, ComposerSession } from "@/composer/adapter"
import { useComposerState } from "@/composer/persistence"
import { useData, useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { useTabs } from "@/shell/tabs/tabs"
import { ServerConnection } from "@/runtime/server/registry"

export function createActiveComposerAdapter(input: {
  sessionID: string
  sessionKey: Accessor<string>
  controls: Accessor<ComposerControls>
  submitted: () => void
  setEditor: (element: HTMLDivElement) => void
  background: NonNullable<ComposerSession["background"]>
}) {
  const id = input.sessionID

  const prompt = useComposerState()
  prompt.current()
  const state = prompt.capture()
  const data = useData()
  const handoff = useServer().ctx.handoff.forSession(id)
  const server = useServerSDK()
  const location = useWorkspaceLocation()
  const language = useLanguage()

  const tabs = useTabs()

  const preview = tabs.preview()

  const adapter: ActiveComposerAdapter = {
    kind: "active-session",
    state,
    ready: prompt.ready,
    controls: input.controls,
    working: () => data.session.status(id) === "running",
    beforeSubmit:
      preview?.server === ServerConnection.key(server.server) &&
      (preview.sessionId === id || preview.sessionId === data.session.root(id))
        ? () => tabs.keepPreview(preview)
        : undefined,
    submitted: input.submitted,
    setEditor: input.setEditor,
    session: () => ({
      id,
      directory: location().directory,
      handoff,
      api: server.api.session,
      file: server.api.file,
      data,
      current: () => data.session.get(id),
      admitted: (messageID) => data.session.input.has(id, messageID) || !!data.session.message.get(id, messageID),
      background: input.background,
    }),
    // ACF: Stop only stops, as in the TUI. Upstream's take-back on an early Stop (#65505) is not taken: on a delegated
    // child its latest prompt is the caller's delegation, and rewinding it would leave the caller's stopped-branch
    // report pointing at a prompt the child no longer holds.
    interrupt: () =>
      server.api.session
        .interrupt({ sessionID: id, resume: true })
        .then(() => undefined)
        // ACF: CP-ocp-066 C-2. A failed stop, a branch stop included, is shown rather than left looking successful.
        .catch((error) => {
          showToast({
            title: language.t("common.requestFailed"),
            description: error instanceof Error ? error.message : String(error),
          })
        }),
  }

  return adapter
}
