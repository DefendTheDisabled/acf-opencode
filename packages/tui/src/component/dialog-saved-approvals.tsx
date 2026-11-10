import type { PermissionSavedInfo } from "@opencode/client"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createResource, createSignal, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { dialogWidth, useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectRef } from "../ui/dialog-select"
import { errorMessage } from "../util/error"
import { Locale } from "../util/locale"
import { permissionTemporaryScope } from "../util/permission"

type Approval = Pick<PermissionSavedInfo, "id" | "action" | "resource"> & {
  time: { created: number }
  sessionID?: string
}

export function DialogSavedApprovals(props: { sessionID?: string }) {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const [list, setList] = createSignal<DialogSelectRef<string>>()
  const [removing, setRemoving] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal<string>()
  let preview: ScrollBoxRenderable | undefined
  onMount(() => dialog.setSize("large"))
  const [result, { mutate, refetch }] = createResource(
    () => ({ ref: location.ref ?? data.location.default(), sessionID: props.sessionID }),
    async (input) => {
      const ref = input.ref
      const sessionID = input.sessionID
      try {
        if (!data.location.info(ref)) await data.location.syncInfo(ref)
        const project = data.location.info(ref)?.project
        if (!project) throw new Error("Project unavailable")
        const saved = await client.api.permission.saved.list({ projectID: project.id })
        const temporary = sessionID ? await client.api.experimental.permission.temporary.list({ sessionID }) : []
        return { rows: [...temporary.map((row) => ({ ...row, sessionID })), ...saved] as Approval[], error: undefined }
      } catch (error) {
        return { rows: [] as Approval[], error }
      }
    },
  )
  const current = createMemo(() => result()?.rows.find((row) => row.id === list()?.selected?.value))

  return (
    <DialogSelect
      title="Saved approvals"
      ref={setList}
      options={(result()?.rows ?? []).map((row) => ({
        value: row.id,
        category: row.sessionID ? "Until restart, this conversation" : "Saved for this project",
        title: removing() === row.id ? "Press ctrl+d again to remove this approval" : `${row.action}: ${row.resource}`,
        details: [`Saved: ${Locale.datetime(row.time.created)}`],
        searchText: `${row.action} ${row.resource}`,
      }))}
      emptyView={
        <text fg={result()?.error ? theme.text.feedback.error.base : theme.text.muted}>
          {result.loading
            ? "Loading saved approvals…"
            : result()?.error
              ? `Could not load saved approvals: ${errorMessage(result()?.error)}`
              : "No saved approvals for this project."}
        </text>
      }
      onMove={() => {
        setRemoving(undefined)
        setFailure(undefined)
      }}
      onFilter={() => setRemoving(undefined)}
      footer={
        <box gap={1} width={Math.max(1, Math.min(dialogWidth(dialog.size), dimensions().width - 2) - 24)}>
          <text fg={theme.text.muted}>
            {current()?.sessionID ? permissionTemporaryScope : "This project, until you remove it."}
          </text>
          <Show when={failure()}>{(message) => <text fg={theme.text.feedback.error.base}>{message()}</text>}</Show>
          <Show when={current()}>
            {(row) => (
              <scrollbox
                height={5}
                ref={(value) => {
                  preview = value
                }}
              >
                <text fg={theme.text.base} wrapMode="word">
                  {`Action: ${row().action}\nResource: ${row().resource}\nSaved: ${Locale.datetime(row().time.created)}`}
                </text>
              </scrollbox>
            )}
          </Show>
          <text fg={theme.text.muted}>pgup/pgdn scroll details</text>
        </box>
      }
      bindings={[
        { bind: "pageup", title: "Scroll approval details up", group: "Dialog", run: () => preview?.scrollBy(-4) },
        { bind: "pagedown", title: "Scroll approval details down", group: "Dialog", run: () => preview?.scrollBy(4) },
      ]}
      onCancel={() => dialog.clear()}
      actions={[
        {
          command: "permission.saved.remove",
          bind: "ctrl+d",
          title: "remove",
          side: "right",
          disabled: () => busy() || result.loading,
          onTrigger: (option) => {
            setFailure(undefined)
            if (removing() !== option.value) {
              setRemoving(option.value)
              return
            }
            const row = current()
            if (!row) return
            setBusy(true)
            const operation = row.sessionID
              ? client.api.experimental.permission.temporary
                  .remove({ sessionID: row.sessionID, id: row.id })
                  .then((removed) => {
                    if (removed) return
                    void refetch()
                    throw new Error("Approval was not present in this location; the list was refreshed.")
                  })
              : client.api.permission.saved.remove({ id: row.id })
            void operation
              .then(() =>
                mutate((value) => value && { ...value, rows: value.rows.filter((row) => row.id !== option.value) }),
              )
              .catch((error) => setFailure(`Could not remove approval: ${errorMessage(error)}`))
              .finally(() => {
                setRemoving(undefined)
                setBusy(false)
              })
          },
        },
      ]}
    />
  )
}
