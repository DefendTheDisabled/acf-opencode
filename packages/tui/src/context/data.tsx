import { createData } from "@opencode/client/solid"
import { withMediaRefs, type LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, on } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { createAttachableSessionSteps } from "../plugin/steps"
import { useClient } from "./client"
import { useConfig } from "../config"

export { locationKey } from "@opencode/client/solid"
export type { FormWithLocation } from "@opencode/client/solid"

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: { directory: string }) => {
    const client = useClient()
    const config = useConfig()
    const data = createData({
      // Only the transcript store reads stored media as `media:<hash>` refs; plugins and other callers keep inline bytes.
      api: () => withMediaRefs(client.api),
      event: client.event,
      connection: client.connection,
      directory: props.directory,
      // Live tool events carry screenshots as inline base64, which open tabs would otherwise hold for the whole run.
      // Read per event, so toggling previews applies to new results without a restart.
      omitToolFileData: () => !config.data.session?.image_preview,
    })
    // Turning previews on brings back the screenshots dropped while they were off.
    createEffect(
      on(
        () => config.data.session?.image_preview === true,
        (preview) => {
          if (preview) void data.session.message.restoreFiles()
        },
        { defer: true },
      ),
    )
    data satisfies Plugin.Context["data"]
    // Plugin steps around session creation and forking (Context.session); the plugin provider
    // attaches to this runner and registers its plugins' steps.
    const steps = createAttachableSessionSteps()
    const [generatingTitles, setGeneratingTitles] = createStore<Record<string, boolean | undefined>>({})
    return {
      ...data,
      location: {
        ...data.location,
        async sync(ref?: LocationRef) {
          await data.location.syncInfo(ref)
          await Promise.all([data.location.sync(ref), data.location.config.sync(ref)])
        },
      },
      session: {
        ...data.session,
        steps,
        create: (input: Parameters<typeof data.session.create>[0]) => {
          const created = data.session.create(input, { before: (id) => steps.beforeCreate(id) })
          // A step's warning is shown once the session exists; the caller reports a failed creation.
          created.request.then(
            () => steps.created(created.id),
            () => steps.dropped(created.id),
          )
          return created
        },
        title: {
          pending: (sessionID: string) => generatingTitles[sessionID] === true,
          async generate(sessionID: string) {
            if (generatingTitles[sessionID]) return
            setGeneratingTitles(sessionID, true)
            await client.api.session
              .update({ sessionID, title: "" })
              .then(() => {
                // The HTTP response can beat the renamed event. Keep pending until the new title is projected locally.
                data.session.invalidate(sessionID)
                return data.session.sync(sessionID)
              })
              .finally(() => setGeneratingTitles(sessionID, undefined))
          },
        },
      },
    }
  },
})
