import { expect, test } from "bun:test"
import path from "node:path"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { parseDraftFile } from "../src/prompt/drafts"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// ACF: a window's unsent composer text is written to `<state>/<channel>/prompt-drafts.json` while it is typed, so a
// restart that kills the window loses none of it. The fixture's channel is "test".

const session = {
  id: "ses_drafted",
  title: "Drafted session",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

function sessionRoutes(url: URL) {
  if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
  if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
  if (url.pathname === `/api/session/${session.id}/message`)
    return json({ data: [{ id: "msg_user", type: "user", text: "Earlier message", time: { created: 0 } }], cursor: {} })
  if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
  return undefined
}

async function slots(state: string) {
  return parseDraftFile(
    await Bun.file(path.join(state, "test", "prompt-drafts.json"))
      .text()
      .catch(() => ""),
  )
}

// The drafts are written off the render loop, so wait on the file with a wall-clock deadline rather than frames.
async function waitForSlots(state: string, matches: (texts: string[]) => boolean) {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const texts = (await slots(state)).map((slot) => slot.prompt.text)
    if (matches(texts)) return texts
    await Bun.sleep(20)
  }
  throw new Error(`draft file never matched; it holds ${JSON.stringify(await slots(state))}`)
}

test("an unsent home draft is on disk while typed and comes back in the next window, which clears it from disk", async () => {
  await using state = await tmpdir()
  takeDraft(undefined)
  const first = await createAppFixture({ state: state.path })
  await first.ready
  await first.waitForFrame((frame) => frame.includes("commands"))
  // Past any write the mount itself scheduled, so only typing can write what follows.
  await Bun.sleep(700)
  await first.mockInput.typeText("unsent before restart")
  // Written while the window runs: a kill from here on, with no graceful exit, keeps it.
  await waitForSlots(state.path, (texts) => texts.includes("unsent before restart"))
  await first[Symbol.asyncDispose]()

  // A new process starts with an empty in-memory stash.
  takeDraft(undefined)
  await using second = await createAppFixture({ state: state.path })
  await second.ready
  await second.waitForFrame((frame) => frame.includes("unsent before restart"))
  expect(second.renderer.currentFocusedEditor?.plainText).toBe("unsent before restart")

  second.mockInput.pressKey("c", { ctrl: true })
  await second.waitForFrame((frame) => !frame.includes("unsent before restart"))
  // Neither the first window's slot nor the second's copy remains.
  await waitForSlots(state.path, (texts) => !texts.includes("unsent before restart"))
})

test("an unsent draft in a session tab comes back when the next window opens that session", async () => {
  await using state = await tmpdir()
  takeDraft(session.id)
  const options = {
    state: state.path,
    width: 112,
    height: 34,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: sessionRoutes,
  }
  const first = await createAppFixture(options)
  await first.ready
  await first.waitForFrame((frame) => frame.includes("Earlier message"))
  await first.mockInput.typeText("half-written reply")
  await waitForSlots(state.path, (texts) => texts.includes("half-written reply"))
  expect((await slots(state.path)).find((slot) => slot.prompt.text === "half-written reply")?.key).toBe(session.id)
  await first[Symbol.asyncDispose]()

  takeDraft(session.id)
  try {
    await using second = await createAppFixture(options)
    await second.ready
    await second.waitForFrame((frame) => frame.includes("Earlier message") && frame.includes("half-written reply"))
    expect(second.renderer.currentFocusedEditor?.plainText).toBe("half-written reply")
  } finally {
    // The closing composer stashes its text in the process-wide stash; later tests share it.
    takeDraft(session.id)
  }
})

test("deleting a session removes its draft from disk and keeps it out", async () => {
  await using state = await tmpdir()
  takeDraft(session.id)
  try {
    await using setup = await createAppFixture({
      state: state.path,
      width: 112,
      height: 34,
      config: { animations: false, tabs: { enabled: false } },
      args: { sessionID: session.id },
      fetch: sessionRoutes,
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Earlier message"))
    await setup.mockInput.typeText("about a deleted session")
    await waitForSlots(state.path, (texts) => texts.includes("about a deleted session"))
    setup.events.emit({
      id: "evt_drafted_deleted",
      created: 2,
      type: "session.deleted",
      durable: { aggregateID: session.id, seq: 1, version: 2 },
      data: { sessionID: session.id },
    })
    await waitForSlots(state.path, (texts) => !texts.includes("about a deleted session"))
    await setup.mockInput.typeText(" still typing")
    await Bun.sleep(700)
    expect((await slots(state.path)).map((slot) => slot.key)).not.toContain(session.id)
  } finally {
    takeDraft(session.id)
  }
})

test("a home draft typed after /cd stays with that folder and comes back when the next window changes to it", async () => {
  await using state = await tmpdir()
  takeDraft(undefined)
  const source = process.cwd()
  const target = path.join(path.parse(source).root, "opencode-drafts-target")
  const launch = () =>
    createAppFixture({
      state: state.path,
      fetch: async (url) => {
        const requested = url.searchParams.get("location[directory]") ?? source
        const location = {
          directory: requested,
          project: { id: requested === target ? "target" : "source", directory: requested, canonical: requested },
        }
        if (url.pathname === "/api/location") return json(location)
        if (url.pathname === "/api/agent")
          return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
        if (url.pathname === "/api/model")
          return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
        return undefined
      },
    })
  const changeFolder = async (setup: Awaited<ReturnType<typeof launch>>) => {
    await setup.mockInput.typeText(`/cd ${target}`)
    await setup.renderOnce()
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
  }

  const first = await launch()
  await first.ready
  await first.waitForFrame((frame) => frame.includes("commands"))
  await changeFolder(first)
  await first.waitForFrame((frame) => frame.includes(target) && !frame.includes("/cd "))
  await first.mockInput.typeText("draft for the target folder")
  await waitForSlots(state.path, (texts) => texts.includes("draft for the target folder"))
  expect((await slots(state.path)).find((slot) => slot.prompt.text === "draft for the target folder")?.key).toBe(
    `home:${target}`,
  )
  await first[Symbol.asyncDispose]()

  // The next window opens in the launch folder: the target folder's draft is not restored there.
  takeDraft(undefined)
  await using second = await launch()
  await second.ready
  await second.waitForFrame((frame) => frame.includes("commands"))
  await Bun.sleep(100)
  expect(second.renderer.currentFocusedEditor?.plainText).toBe("")
  await changeFolder(second)
  await second.waitForFrame((frame) => frame.includes("draft for the target folder"))
  expect(second.renderer.currentFocusedEditor?.plainText).toBe("draft for the target folder")

  second.mockInput.pressKey("c", { ctrl: true })
  await waitForSlots(state.path, (texts) => !texts.includes("draft for the target folder"))
})

test.each(["launch", "inherit"] as const)(
  "a new-session tab opened from a session in another folder restores only its own folder's draft (%s)",
  async (mode) => {
    await using state = await tmpdir()
    takeDraft(undefined)
    takeDraft(session.id)
    const target = path.join(path.parse(process.cwd()).root, "opencode-drafts-session-folder")
    const moved = { ...session, location: { directory: target } }
    // A draft a closed window left for the session's folder.
    const prompt = { text: "draft for the session's folder", files: [], agents: [], skills: [], pasted: [] }
    await Bun.write(
      path.join(state.path, "test", "prompt-drafts.json"),
      JSON.stringify({
        version: 1,
        drafts: [{ window: "closed-window", key: `home:${target}`, time: 1, rev: "r1", prompt }],
      }),
    )
    try {
      await using setup = await createAppFixture({
        state: state.path,
        width: 112,
        height: 34,
        config: {
          animations: false,
          tabs: { enabled: false },
          session: { new_location: mode },
          keybinds: { "session.new": "f6" },
        },
        args: { sessionID: session.id },
        fetch: (url) => {
          if (url.pathname === "/api/session") return json({ data: [moved], cursor: {} })
          if (url.pathname === `/api/session/${session.id}`) return json({ data: moved })
          return sessionRoutes(url)
        },
      })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("Earlier message"))
      setup.mockInput.pressKey("F6")
      await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
      await Bun.sleep(100)
      await setup.renderOnce()
      if (mode === "inherit") {
        await setup.waitForFrame((frame) => frame.includes("draft for the session's folder"))
        return
      }
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("")
      expect(await slots(state.path)).toEqual([
        expect.objectContaining({ key: `home:${target}`, window: "closed-window" }),
      ])
    } finally {
      takeDraft(session.id)
      takeDraft(undefined)
    }
  },
)

test("submitting a draft removes it from disk, so a restart cannot bring the sent text back", async () => {
  await using state = await tmpdir()
  takeDraft(undefined)
  takeDraft("ses_sent")
  const location = {
    directory: "/tmp/opencode/packages/tui",
    project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
  }
  const prompts: unknown[] = []
  const created: { id?: string }[] = []
  await using setup = await createAppFixture({
    state: state.path,
    args: { newSessionID: "ses_sent" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record: { id?: string } = await request.json()
        created.push(record)
        return json({ data: { ...session, ...record, location: { directory: location.directory } } })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        prompts.push(await request.json())
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_sent" && created.length > 0)
        return json({ data: { ...session, id: "ses_sent", location: { directory: location.directory } } })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  await setup.mockInput.typeText("send this once")
  await waitForSlots(state.path, (texts) => texts.includes("send this once"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => prompts.length === 1)
  expect(prompts[0]).toMatchObject({ text: "send this once" })
  await waitForSlots(state.path, (texts) => !texts.includes("send this once"))
})

test("the exit word quits without leaving itself as a draft", async () => {
  await using state = await tmpdir()
  takeDraft(undefined)
  const setup = await createAppFixture({ state: state.path })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.mockInput.typeText("exit")
  await waitForSlots(state.path, (texts) => texts.includes("exit"))
  setup.mockInput.pressEnter()
  // The composer submits on a deferred timer; let the exit word close the app itself.
  const deadline = Date.now() + 3_000
  while (!setup.renderer.isDestroyed && Date.now() < deadline) await Bun.sleep(20)
  expect(setup.renderer.isDestroyed).toBe(true)
  await setup[Symbol.asyncDispose]()
  expect((await slots(state.path)).map((slot) => slot.prompt.text)).not.toContain("exit")
  expect(takeDraft(undefined)).toBeUndefined()
})
