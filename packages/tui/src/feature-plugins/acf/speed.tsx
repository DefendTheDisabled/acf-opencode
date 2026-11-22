import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, Show } from "solid-js"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { useToast } from "../../ui/toast"

// Core's acf/speed/plugin.ts `defaults` keeps the same list.
export const defaults = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-astra"]
export const enabledMessage =
  "Fast on for this conversation: listed OpenAI models ask for priority (defaults: GPT-6.2 Sol, GPT-6.2 Astra, GPT-6.1 Sol and GPT-6 Astra). With a ChatGPT sign-in, OpenAI lists Fast at 2× included usage on GPT-6.2 Sol and Astra and 2.5× on GPT-6.1 Sol and GPT-6 Astra."

export async function setSpeed(client: OpenCodeClient, sessionID: string, command = "") {
  const mode = command.trim().toLowerCase()
  if (!["", "toggle", "on", "off"].includes(mode)) throw new Error("Use /fast on, /fast off or /fast to toggle.")
  const root = async (id: string): Promise<Awaited<ReturnType<typeof client.session.get>>> => {
    const session = await client.session.get({ sessionID: id })
    return session.parentID ? root(session.parentID) : session
  }
  const session = await root(sessionID)
  const fast = mode === "on" || (mode !== "off" && session.metadata?.acf_speed !== "fast")
  const metadata = { ...session.metadata }
  if (fast) metadata.acf_speed = "fast"
  else delete metadata.acf_speed
  await client.session.update({ sessionID: session.id, metadata })
  const confirmed = await client.session.get({ sessionID: session.id })
  if ((confirmed.metadata?.acf_speed === "fast") !== fast)
    throw new Error("Fast setting did not confirm; read it again.")
  return { sessionID: session.id, fast }
}

export function speedLabel(input: {
  fast: boolean
  model?: { providerID: string; id: string }
  models?: readonly string[]
  messages: readonly SessionMessageInfo[]
}) {
  if (!input.fast) return
  const models = input.models ?? defaults
  if (input.model?.providerID !== "openai" || !models.includes(input.model.id)) return "FAST (not for this model)"
  // Historical served tier, not a claim that this reply requested Fast or that a current request has finished.
  const last = input.messages.findLast(
    (row) =>
      row.type === "assistant" &&
      row.model.providerID === "openai" &&
      models.includes(row.model.id) &&
      row.time.completed !== undefined,
  )
  const tier = last?.type === "assistant" ? last.native?.serviceTier : undefined
  return typeof tier === "string" && tier !== "priority" ? `FAST (last served: ${tier})` : "FAST"
}

export function useSpeedLabel(
  sessionID: () => string | undefined,
  model?: () => { providerID: string; id: string } | undefined,
) {
  const data = useData()
  const session = createMemo(() => {
    const id = sessionID()
    return id ? data.session.get(id) : undefined
  })
  const root = createMemo(() => {
    const id = sessionID()
    return id ? data.session.root(id) : undefined
  })
  createEffect(() => {
    const id = root()
    if (id && !data.session.get(id)) void data.session.sync(id).catch(() => undefined)
    const ref = session()?.location
    if (ref && data.location.config.list(ref) === undefined) void data.location.config.sync(ref).catch(() => undefined)
  })
  return createMemo(() => {
    const id = sessionID()
    const ref = session()?.location
    const models = data.location.config
      .list(ref)
      ?.flatMap((entry) =>
        entry.type === "document" && entry.info.experimental?.fast_models !== undefined
          ? [entry.info.experimental.fast_models]
          : [],
      )
      .at(-1)
    return speedLabel({
      fast: !!root() && data.session.get(root()!)?.metadata?.acf_speed === "fast",
      model: model ? model() : session()?.model,
      models,
      messages: id ? data.session.message.list(id) : [],
    })
  })
}

export default Plugin.define({
  id: "acf.speed",
  setup(context) {
    context.ui.slot({
      append: "prompt.footer.status",
      render(props) {
        const theme = useTheme()
        const label = useSpeedLabel(
          () => props.sessionID,
          () => {
            const selected = context.ui.model.current()
            return selected ? { providerID: selected.providerID, id: selected.modelID } : undefined
          },
        )
        return (
          <Show when={label()}>
            <text fg={theme.text.feedback.warning.base} wrapMode="none" flexShrink={0}>
              {label()}
            </text>
          </Show>
        )
      },
    })
    context.ui.slot({
      append: "app",
      render() {
        const toast = useToast()
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "session.fast",
              title: "Fast for this conversation",
              group: "Session",
              palette: true,
              slash: { name: "fast", arguments: true },
              async run(command) {
                const route = context.ui.router.current()
                if (route.type !== "session") return toast.show({ message: "Open a session first", variant: "warning" })
                await setSpeed(context.client, route.sessionID, command)
                  .then(async (result) => {
                    context.data.session.invalidate(result.sessionID)
                    await context.data.session.sync(result.sessionID)
                    toast.show({
                      message: result.fast ? enabledMessage : "Fast off for this conversation.",
                      variant: "info",
                    })
                  })
                  .catch(toast.error)
              },
            },
          ],
        }))
        return null
      },
    })
  },
})
