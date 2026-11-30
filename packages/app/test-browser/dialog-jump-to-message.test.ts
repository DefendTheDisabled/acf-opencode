import { expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import type { SessionMessageInfo, SessionMessageUser } from "@opencode/client/promise"
import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import { SessionRouteKey, SessionStateKey, ServerScope } from "@/runtime/server/scope"
import { selectVisibleSessionUserMessages } from "@/session/session-domain"

// Run the real picker and dialog using the same isolated Solid compilation as the Undo dialog test.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()

Bun.plugin({
  name: "jump-dialog-solid",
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

const sessionID = "ses_jump"

let active: ReturnType<typeof bindings>

mock.module("@/runtime/server/client", () => ({ useServerSDK: () => active.sdk }))

mock.module("@/runtime/server/current", () => ({ useData: () => active.data }))

mock.module("@/runtime/i18n/language", () => ({ useLanguage: () => ({ t: (key: string) => key, intl: () => "en" }) }))

const { DialogJumpToMessage } = await import("@/session/commands/dialog-jump-to-message")

type Session = Parameters<typeof DialogJumpToMessage>[0]["session"]

function prompt(id: string, text: string, created: number, imported: boolean): SessionMessageUser {
  return { type: "user", id, text, time: { created }, metadata: imported ? { acf: { importedV1: true } } : undefined }
}

type FixtureOptions = { overlap?: boolean; boundaryHeld?: boolean; twoHiddenPrompts?: boolean }

function bindings(imported: boolean, options: FixtureOptions) {
  const overlap = options.overlap ?? true
  const boundaryHeld = options.boundaryHeld ?? true
  const older = prompt(imported ? "msg_y" : "msg_1", "Fetched older prompt", 1, imported)
  const visible = prompt(imported ? "msg_z" : "msg_2", "Loaded visible prompt", 2, imported)
  const boundary = imported ? "msg_m" : "msg_3"
  const hidden = [prompt(imported ? "msg_a" : "msg_4", "Loaded hidden prompt", 4, imported)]
  const ahead = prompt(imported ? "msg_b" : "msg_5", "Fetched newer prompt", 5, imported)

  if (options.twoHiddenPrompts)
    hidden.push(prompt(imported ? "msg_c" : "msg_6", "Second loaded hidden prompt", 6, imported))

  const newest = options.twoHiddenPrompts ? hidden.toReversed() : [ahead, ...hidden]

  const rows: SessionMessageInfo[] = [
    ...(overlap ? [visible] : []),
    ...(boundaryHeld ? [{ type: "agent-switched" as const, id: boundary, agent: "build", time: { created: 3 } }] : []),
    ...(overlap ? hidden : []),
  ]

  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const queries: { type?: string; cursor?: string }[] = []

  return {
    rows,
    boundary,
    requested,
    release,
    queries,
    data: {
      session: {
        get: () => ({ revert: { messageID: boundary } }),
        input: { list: () => [] },
        message: {
          list: () => rows,
          get: (_id: string, id: string) => rows.find((row) => row.id === id),
          sync: async () => undefined,
          more: () => true,
        },
      },
    },
    sdk: {
      api: {
        message: {
          async list(query: { type?: string; cursor?: string }) {
            queries.push(query)

            if (!query.cursor) return { data: newest, cursor: { next: "older" } }

            requested.resolve()
            await release.promise

            return { data: [visible, older], cursor: {} }
          },
        },
      },
    },
  }
}

function mount(imported: boolean, options: FixtureOptions = {}) {
  const fixture = (active = bindings(imported, options))
  const key = SessionStateKey.from(ServerScope.local, SessionRouteKey.fromRoute(undefined, sessionID))

  const session: Pick<Session, "identity" | "history"> = {
    identity: { params: { id: sessionID }, sessionID: () => sessionID, sessionKey: () => key, workspaceKey: () => key },
    history: { visibleUserMessages: () => selectVisibleSessionUserMessages(fixture.rows, fixture.boundary) },
  }

  const root = document.createElement("div")
  const portal = document.createElement("div")
  document.body.append(root, portal)

  function OpenPicker() {
    const dialog = useDialog()

    void dialog.show(() =>
      // SAFETY: this dialog reads only the identity and history provided by the fixture.
      createComponent(DialogJumpToMessage, { session: session as Session, onJump: () => undefined }),
    )

    return null
  }

  const dispose = render(
    () =>
      createComponent(DialogProvider, {
        container: portal,
        get children() {
          return createComponent(OpenPicker, {})
        },
      }),
    root,
  )

  const loading = () => portal.textContent?.includes("dialog.jump.loading")
  const loaded = Promise.withResolvers<void>()

  const observe = new MutationObserver(() => {
    if (!loading()) loaded.resolve()
  })

  return {
    async listAfterPaging() {
      await fixture.requested.promise
      expect(loading()).toBe(true)
      observe.observe(portal, { childList: true, characterData: true, subtree: true })
      fixture.release.resolve()
      await loaded.promise
      expect(fixture.queries.map((query) => [query.type, query.cursor])).toEqual([
        ["user", undefined],
        ["user", "older"],
      ])

      return Array.from(portal.querySelectorAll('[role="option"] .search-list-title'), (row) => row.textContent)
    },
    [Symbol.dispose]() {
      observe.disconnect()
      fixture.release.resolve()
      dispose()
      root.remove()
      portal.remove()
    },
  }
}

for (const imported of [true, false]) {
  test(`staged Undo lists exactly the visible prompts in ${imported ? "imported stored" : "ordinary ID"} order`, async () => {
    using picker = mount(imported)

    expect(await picker.listAfterPaging()).toEqual(["Loaded visible prompt", "Fetched older prompt"])
  })
}

test("staged Undo does not guess the position of fetched rows when no prompt overlaps", async () => {
  using picker = mount(true, { overlap: false })

  expect(await picker.listAfterPaging()).toEqual([])
})

test("an overlapping page cannot prove visibility before the saved boundary is loaded", async () => {
  using picker = mount(true, { boundaryHeld: false })

  expect(await picker.listAfterPaging()).toEqual([])
})

test("staged Undo uses the oldest shared prompt when two loaded prompts are hidden", async () => {
  using picker = mount(true, { twoHiddenPrompts: true })

  expect(await picker.listAfterPaging()).toEqual(["Loaded visible prompt", "Fetched older prompt"])
})
