import { expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { Schema } from "effect"
import { createComponent, createEffect, createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import type { Prompt } from "@/composer/state"
import { SnapshotRefusalError } from "../../protocol/src/errors"

// Like project-avatar-hover.test.ts, compile the real Solid components with Vite's presets in this isolated test.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()

Bun.plugin({
  name: "session-revert-solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

const { DialogProvider, useDialog } = await import("@opencode/ui/context/dialog")

const { createMemoryComposerState } = await import("@/composer/state")

const sessionID = "ses_imported"

const original = "Unsent draft"

const prompt = (content: string): Prompt => [{ type: "text", content, start: 0, end: content.length }]

const recalled = { id: "msg_t", text: "Undo this prompt" }

const prior = "msg_z"

const boundary = "msg_m"

// Stored order deliberately disagrees with ID order, and a saved Undo can start at a non-user message.
const messages: SessionMessageInfo[] = [
  { type: "user", id: prior, text: "Earlier prompt", time: { created: 1 } },
  { type: "user", ...recalled, time: { created: 2 }, metadata: { acf: { importedV1: true } } },
  { type: "agent-switched", id: boundary, agent: "build", time: { created: 3 } },
  { type: "user", id: "msg_a", text: "Already hidden prompt", time: { created: 4 } },
]

type Stage = { sessionID: string; messageID: string; files?: boolean }

const native = { sessionID, messageID: recalled.id }

const messagesOnly = { ...native, files: false }

function bindings() {
  const draft = createMemoryComposerState({ prompt: original })
  const toasts: string[] = []
  const stages: { input: Stage; signal: AbortSignal }[] = []
  const retry = Promise.withResolvers<void>()
  const staged = Promise.withResolvers<void>()

  const data = {
    on: () => () => undefined,
    session: {
      get: () => ({ revert: { messageID: boundary, restoreFiles: ["fixture.txt"] } }),
      message: { list: () => messages },
      input: { list: () => [] },
    },
  }

  const sdk = {
    api: {
      session: {
        interrupt: async () => undefined,
        revert: {
          async stage(input: Stage, options: { signal: AbortSignal }) {
            stages.push({ input, signal: options.signal })

            if (input.files !== false)
              throw Schema.encodeSync(SnapshotRefusalError)(
                SnapshotRefusalError.make({
                  reason: "imported_history_files",
                  sessionID: input.sessionID,
                  message: "Files cannot be restored from imported history",
                }),
              )

            retry.resolve()
            await staged.promise
          },
        },
      },
      experimental: { session: { wait: async () => undefined } },
    },
  }

  return { draft, toasts, stages, data, sdk, retry, staged }
}

let active: ReturnType<typeof bindings>

mock.module("@/composer/persistence", () => ({ useComposerState: () => active.draft }))

mock.module("@/runtime/server/client", () => ({ useServerSDK: () => active.sdk }))

mock.module("@/runtime/server/current", () => ({ useData: () => active.data }))

mock.module("@/workspaces/location", () => ({ useWorkspaceLocation: () => () => ({ directory: "/fixture" }) }))

mock.module("@/runtime/i18n/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))

mock.module("@/shell/notifications/toast", () => ({
  showToast: (input: { title: string }) => active.toasts.push(input.title),
}))

const { createSessionRevert } = await import("@/session/revert")

type Session = Parameters<typeof createSessionRevert>[0]["session"]

type RevertSessionFixture = {
  identity: Pick<Session["identity"], "params">
  history: Pick<Session["history"], "messages">
  data: Pick<Session["data"], "revertMessageID">
}

function setup() {
  const root = document.createElement("div")
  const portal = document.createElement("div")
  document.body.append(root, portal)
  const opened = Promise.withResolvers<void>()
  const selected: (string | undefined)[] = []
  const [mounted, setMounted] = createSignal(true)
  let dialog!: ReturnType<typeof useDialog>
  let revert!: ReturnType<typeof createSessionRevert>

  function Driver() {
    active = bindings()
    dialog = useDialog()

    const session: RevertSessionFixture = {
      identity: { params: { id: sessionID } },
      history: { messages: () => messages },
      data: { revertMessageID: () => boundary },
    }

    // SAFETY: RevertSessionFixture provides all the SessionModel members read by the driver.
    revert = createSessionRevert({ session: session as Session, setActiveMessage: (id) => selected.push(id) })
    createEffect(() => {
      if (dialog.active) opened.resolve()
    })

    return null
  }

  const dispose = render(
    () =>
      createComponent(DialogProvider, {
        container: portal,
        get children() {
          return createComponent(Show, {
            keyed: true,
            get when() {
              return mounted()
            },
            get children() {
              return createComponent(Driver, {})
            },
          })
        },
      }),
    root,
  )

  const state = active

  return {
    ...state,
    revert,
    selected,
    opened: opened.promise,
    open: () => !!dialog.active,
    unmountDriver: () => setMounted(false),
    click: (label: string) => {
      const button = [...portal.querySelectorAll("[data-slot='dialog-footer'] button")].find(
        (item) => item.textContent === label,
      )

      if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing dialog button: ${label}`)
      button.click()
    },
    [Symbol.dispose]() {
      state.staged.resolve()
      dispose()
      root.remove()
      portal.remove()
    },
  }
}

// ACF: CP-ocp-106. Drive the real dialog and revert driver, not just its pure cancellation event.
for (const choice of ["Cancel", "Escape", "dispose"] as const) {
  test(`${choice} closes imported Undo without a retry, draft change or error toast`, async () => {
    using fixture = setup()
    const done = fixture.revert.undo()
    await fixture.opened
    expect(fixture.open()).toBe(true)

    if (choice === "Cancel") fixture.click("common.cancel")

    if (choice === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))

    if (choice === "dispose") fixture.unmountDriver()
    await done

    expect(fixture.open()).toBe(false)
    expect(fixture.toasts).toEqual([])
    expect(fixture.stages.map((call) => call.input)).toEqual([native])
    expect(fixture.stages[0]?.signal.aborted).toBe(true)
    expect(fixture.draft.current()).toEqual(prompt(original))
    expect(fixture.selected).toEqual([])

    if (choice !== "dispose") expect(fixture.revert.canUndo()).toBe(true)
  })
}

test("consenting to messages-only Undo retries the same stored target and selects its stored predecessor", async () => {
  using fixture = setup()
  const done = fixture.revert.undo()
  await fixture.opened
  expect(fixture.stages.map((call) => call.input)).toEqual([native])
  expect(fixture.draft.current()).toEqual(prompt(original))

  fixture.click("session.rewind.toast.undo")
  await fixture.retry.promise
  expect(fixture.stages.map((call) => call.input)).toEqual([native, messagesOnly])
  expect(fixture.stages[1]?.signal).toBe(fixture.stages[0]?.signal)
  expect(fixture.draft.current()).toEqual(prompt(original))
  fixture.staged.resolve()
  await done

  expect(fixture.open()).toBe(false)
  expect(fixture.draft.current()).toEqual(prompt(recalled.text))
  expect(fixture.selected).toEqual([prior])
  expect(fixture.toasts).toEqual(["session.rewind.toast.title"])
})
