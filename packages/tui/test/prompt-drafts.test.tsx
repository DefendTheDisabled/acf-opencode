import { beforeEach, expect, test } from "bun:test"
import path from "node:path"
import { Flock } from "@opencode/util/flock"
import { homeDraftKey, takeDraft, windowDrafts } from "../src/component/prompt/draft-stash"
import { parseDraftFile } from "../src/prompt/drafts"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// ACF: a window's unsent composer text is written to `<state>/<channel>/prompt-drafts.json` while it is typed, so a
// restart that kills the window loses none of it. The fixture's channel is "test".

// The fixture launches in `directory`: its new-session tab's drafts, in this process's shared stash.
const launchHome = homeDraftKey({ directory })

// Each fixture is a new window, but the in-memory stash is this process's: a draft another test left in it, for any
// tab, would otherwise be written to this test's file too.
beforeEach(() => windowDrafts().forEach((item) => takeDraft(item.key)))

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
  takeDraft(launchHome)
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
  takeDraft(launchHome)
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
  takeDraft(launchHome)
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

  // The next window opens in the launch folder: the target folder's draft is not restored there. A new process starts
  // with an empty in-memory stash.
  takeDraft(launchHome)
  takeDraft(homeDraftKey({ directory: target }))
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
    takeDraft(launchHome)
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
      takeDraft(launchHome)
    }
  },
)

// Upstream kept one new-session-tab draft per window, so text typed on one folder's new-session tab came back in the
// next new-session tab, whatever its folder, and the draft file then held it under that folder.
test.each(["open", "list"] as const)(
  "a home draft stays with its folder: another folder's new-session tab starts empty, the file keeps the draft under its folder, and it returns with that folder (%s)",
  async (via) => {
    await using state = await tmpdir()
    takeDraft(launchHome)
    takeDraft(session.id)
    const target = path.join(path.parse(process.cwd()).root, "opencode-drafts-project-b")
    const other = { ...session, location: { directory: target } }
    try {
      await using setup = await createAppFixture({
        state: state.path,
        width: 112,
        height: 34,
        config: {
          animations: false,
          tabs: { enabled: false },
          session: { new_location: "inherit" },
          keybinds: { "session.new": "f6", "session.list": "f7" },
        },
        fetch: (url) => {
          if (url.pathname === "/api/session") return json({ data: [other], cursor: {} })
          if (url.pathname === `/api/session/${session.id}`) return json({ data: other })
          return sessionRoutes(url)
        },
      })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("commands"))
      await setup.mockInput.typeText("draft for project A")
      await waitForSlots(state.path, (texts) => texts.includes("draft for project A"))
      const home = (await slots(state.path)).find((slot) => slot.prompt.text === "draft for project A")?.key ?? ""
      expect(home).toStartWith("home:")
      expect(home).not.toBe(`home:${target}`)

      // Switch to an existing session in project B, then start a new session there.
      if (via === "open") setup.mockInput.pressKey("o", { ctrl: true })
      if (via === "list") setup.mockInput.pressKey("F7")
      await setup.waitForFrame((frame) => frame.includes("Drafted session"))
      if (via === "open") await setup.mockInput.typeText("Drafted")
      await setup.renderOnce()
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Earlier message"))
      setup.mockInput.pressKey("F6")
      await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
      await Bun.sleep(700)
      await setup.renderOnce()

      // The file keeps the draft under project A only.
      expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
        [home, "draft for project A"],
      ])
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("")

      // A new session from project B's new-session tab starts in the launch folder, project A: its draft returns.
      setup.mockInput.pressKey("F6")
      await setup.waitForFrame((frame) => frame.includes("draft for project A"))
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("draft for project A")
      await Bun.sleep(700)
      expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
        [home, "draft for project A"],
      ])
    } finally {
      takeDraft(launchHome)
      takeDraft(session.id)
    }
  },
)

test("an open new-session tab that changes folder keeps its text for its own folder and shows the new folder's draft", async () => {
  await using state = await tmpdir()
  const target = path.join(path.parse(process.cwd()).root, "opencode-drafts-project-b")
  const other = { ...session, location: { directory: target } }
  try {
    await using setup = await createAppFixture({
      state: state.path,
      width: 112,
      height: 34,
      config: {
        animations: false,
        tabs: { enabled: false },
        session: { new_location: "inherit" },
        keybinds: { "session.new": "f6", "session.list": "f7" },
      },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [other], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: other })
        return sessionRoutes(url)
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText("stashed for the launch folder")
    setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => frame.includes("Drafted session"))
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Earlier message"))
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
    await setup.mockInput.typeText("typed in project B")
    // From a new-session tab, a new session starts in the launch folder: the open tab changes folder.
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("stashed for the launch folder"))
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("stashed for the launch folder")
    await Bun.sleep(700)
    expect(
      (await slots(state.path))
        .map((slot) => [slot.key, slot.prompt.text])
        .toSorted((a, b) => a[1].localeCompare(b[1])),
    ).toEqual([
      [launchHome, "stashed for the launch folder"],
      [`home:${target}`, "typed in project B"],
    ])
    // Kept for project B's new-session tab.
    expect(takeDraft(`home:${target}`)?.prompt.text).toBe("typed in project B")
  } finally {
    takeDraft(launchHome)
    takeDraft(session.id)
    takeDraft(homeDraftKey({ directory: target }))
  }
})

// The negative needs its positive: without the move, the same held answer must fill the tab.
test.each(["moves", "stays"] as const)(
  "drafts asked for one folder fill the new-session tab only while it still shows that folder (tab %s)",
  async (mode) => {
    await using state = await tmpdir()
    const target = path.join(path.parse(process.cwd()).root, "opencode-drafts-project-b")
    const other = { ...session, location: { directory: target } }
    const file = path.join(state.path, "test", "prompt-drafts.json")
    const prompt = { text: "left for project B", files: [], agents: [], skills: [], pasted: [] }
    await Bun.write(
      file,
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
          session: { new_location: "inherit" },
          keybinds: { "session.new": "f6" },
        },
        args: { sessionID: session.id },
        fetch: (url) => {
          if (url.pathname === "/api/session") return json({ data: [other], cursor: {} })
          if (url.pathname === `/api/session/${session.id}`) return json({ data: other })
          return sessionRoutes(url)
        },
      })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("Earlier message"))
      // Another window holds the file, so project B's new-session tab waits for its answer.
      const lease = await Flock.acquire(file, { dir: path.join(state.path, "test", "locks") })
      setup.mockInput.pressKey("F6")
      await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
      // The tab moves to the launch folder before the answer comes.
      if (mode === "moves") setup.mockInput.pressKey("F6")
      await setup.renderOnce()
      await lease.release()
      if (mode === "stays") {
        await setup.waitForFrame((frame) => frame.includes("left for project B"))
        expect(setup.renderer.currentFocusedEditor?.plainText).toBe("left for project B")
        return
      }
      await Bun.sleep(700)
      await setup.renderOnce()
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("")
      expect((await slots(state.path)).map((slot) => [slot.window, slot.key, slot.prompt.text])).toEqual([
        ["closed-window", `home:${target}`, "left for project B"],
      ])
    } finally {
      takeDraft(launchHome)
      takeDraft(session.id)
      takeDraft(homeDraftKey({ directory: target }))
    }
  },
)

// A /cd answer that arrives after the tab changed folder is dropped: it would move the folder the next session is
// created in without moving the tab's drafts.
test("a /cd answer that comes after the new-session tab moved on changes nothing", async () => {
  await using state = await tmpdir()
  const source = process.cwd()
  const late = path.join(path.parse(source).root, "opencode-drafts-late-cd")
  const target = path.join(path.parse(source).root, "opencode-drafts-project-b")
  const other = { ...session, location: { directory: target } }
  const answer = Promise.withResolvers<void>()
  try {
    await using setup = await createAppFixture({
      state: state.path,
      width: 112,
      height: 34,
      config: {
        animations: false,
        tabs: { enabled: false },
        session: { new_location: "inherit" },
        keybinds: { "session.new": "f6", "session.list": "f7" },
      },
      fetch: async (url) => {
        if (url.pathname === "/api/location" && url.searchParams.get("location[directory]") === late) {
          await answer.promise
          return json({ directory: late, project: { id: "late", directory: late, canonical: late } })
        }
        if (url.pathname === "/api/session") return json({ data: [other], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: other })
        return sessionRoutes(url)
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText(`/cd ${late}`)
    await setup.renderOnce()
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes(late) && !frame.includes("/cd "))
    // Meanwhile: a session in project B, then its new-session tab.
    setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => frame.includes("Drafted session"))
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Earlier message"))
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
    answer.resolve()
    await Bun.sleep(100)
    await setup.mockInput.typeText("typed on project B's tab")
    await waitForSlots(state.path, (texts) => texts.includes("typed on project B's tab"))
    expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
      [`home:${target}`, "typed on project B's tab"],
    ])
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain(late)
  } finally {
    answer.resolve()
    takeDraft(launchHome)
    takeDraft(session.id)
    takeDraft(homeDraftKey({ directory: target }))
  }
})

test("a home draft comes back on its own folder's new-session tab after a visit to a session there", async () => {
  await using state = await tmpdir()
  takeDraft(launchHome)
  takeDraft(session.id)
  const here = { current: session }
  try {
    await using setup = await createAppFixture({
      state: state.path,
      width: 112,
      height: 34,
      config: {
        animations: false,
        tabs: { enabled: false },
        session: { new_location: "inherit" },
        keybinds: { "session.new": "f6", "session.list": "f7" },
      },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [here.current], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: here.current })
        return sessionRoutes(url)
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText("draft for this project")
    await waitForSlots(state.path, (texts) => texts.includes("draft for this project"))
    const home = (await slots(state.path)).find((slot) => slot.prompt.text === "draft for this project")?.key ?? ""
    // The session is in the launch folder, the new-session tab's folder.
    here.current = { ...session, location: { directory: home.slice("home:".length) } }

    setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => frame.includes("Drafted session"))
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Earlier message"))
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("")
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("draft for this project"))
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("draft for this project")
  } finally {
    takeDraft(launchHome)
    takeDraft(session.id)
  }
})

// The location fixture of the /cd tests, where the session list is empty and creating a session fails.
function folders(source: string, target: string) {
  return async (url: URL, request: Request) => {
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
    if (url.pathname === "/api/session" && request.method === "POST")
      return json({ message: "create failed" }, { status: 500 })
    if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
    if (url.pathname === "/api/experimental/session/stats") return json({ message: "no stats" }, { status: 500 })
    return undefined
  }
}

test.each(["tabs", "no tabs"] as const)(
  "a prompt whose new session could not be created comes back on the new-session tab of the folder it was typed for (%s)",
  async (mode) => {
    await using state = await tmpdir()
    const source = process.cwd()
    const target = path.join(path.parse(source).root, "opencode-drafts-failed-create")
    try {
      await using setup = await createAppFixture({
        state: state.path,
        config: { animations: false, tabs: { enabled: mode === "tabs" } },
        fetch: folders(source, target),
      })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("commands"))
      await setup.mockInput.typeText(`/cd ${target}`)
      await setup.renderOnce()
      setup.mockInput.pressEscape()
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes(target) && !frame.includes("/cd "))
      await setup.mockInput.typeText("send to the target folder")
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Creating a session failed"))
      await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "send to the target folder")
      // The session view's own "not found" check comes later and must not move the window on.
      await Bun.sleep(700)
      await setup.renderOnce()
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("send to the target folder")
      expect(setup.captureCharFrame()).toContain(target)
      expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
        [`home:${target}`, "send to the target folder"],
      ])
    } finally {
      takeDraft(launchHome)
      takeDraft(homeDraftKey({ directory: target }))
    }
  },
)

test("a new-session tab moved by /cd is still in that folder after a visit to /stats, with its draft", async () => {
  await using state = await tmpdir()
  const source = process.cwd()
  const target = path.join(path.parse(source).root, "opencode-drafts-stats")
  try {
    await using setup = await createAppFixture({
      state: state.path,
      config: { animations: false, tabs: { enabled: false } },
      fetch: folders(source, target),
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText(`/cd ${target}`)
    await setup.renderOnce()
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes(target) && !frame.includes("/cd "))
    await setup.mockInput.typeText("draft after cd")
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitForFrame((frame) => frame.includes("Commands"))
    await setup.mockInput.typeText("Usage statistics")
    await setup.waitForFrame((frame) => frame.includes("Usage statistics"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("your stats") || frame.includes("Reopen /stats"))
    setup.mockInput.pressEscape()
    await setup.waitForFrame((frame) => frame.includes("draft after cd"))
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("draft after cd")
    expect(setup.captureCharFrame()).toContain(target)
  } finally {
    takeDraft(launchHome)
    takeDraft(homeDraftKey({ directory: target }))
  }
})

test("a second /cd loads the new folder and creates the session there, with the draft under that folder", async () => {
  await using state = await tmpdir()
  const source = process.cwd()
  const first = path.join(path.parse(source).root, "opencode-drafts-cd-first")
  const second = path.join(path.parse(source).root, "opencode-drafts-cd-second")
  const models: string[] = []
  const created: unknown[] = []
  const serve = folders(source, second)
  try {
    await using setup = await createAppFixture({
      state: state.path,
      config: { animations: false, tabs: { enabled: false } },
      fetch: async (url, request) => {
        if (url.pathname === "/api/model") models.push(url.searchParams.get("location[directory]") ?? source)
        if (url.pathname === "/api/session" && request.method === "POST") created.push(await request.clone().json())
        return serve(url, request)
      },
    })
    const changeFolder = async (folder: string) => {
      await setup.mockInput.typeText(`/cd ${folder}`)
      await setup.renderOnce()
      setup.mockInput.pressEscape()
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes(folder) && !frame.includes("/cd "))
    }
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await changeFolder(first)
    await changeFolder(second)
    // The second folder's catalogs load: the window's location follows the route, not only the first change.
    await setup.waitForFrame(() => models.includes(second))
    await setup.mockInput.typeText("for the second folder")
    await waitForSlots(state.path, (texts) => texts.includes("for the second folder"))
    expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
      [`home:${second}`, "for the second folder"],
    ])
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => created.length === 1)
    expect(created[0]).toMatchObject({ location: { directory: second } })
  } finally {
    takeDraft(launchHome)
    takeDraft(homeDraftKey({ directory: first }))
    takeDraft(homeDraftKey({ directory: second }))
  }
})

test("a /cd answer that comes after the open tab went to another folder and back changes nothing", async () => {
  await using state = await tmpdir()
  const source = process.cwd()
  const late = path.join(path.parse(source).root, "opencode-drafts-late-cd")
  const other = path.join(path.parse(source).root, "opencode-drafts-project-b")
  const answer = Promise.withResolvers<void>()
  const serve = folders(source, other)
  const project = (id: string, canonical: string, name: string) => ({
    id,
    canonical,
    name,
    time: { created: 1, updated: 2 },
    sandboxes: [],
  })
  try {
    await using setup = await createAppFixture({
      state: state.path,
      config: { animations: false, tabs: { enabled: false } },
      fetch: async (url, request) => {
        if (url.pathname === "/api/location" && url.searchParams.get("location[directory]") === late) {
          await answer.promise
          return json({ directory: late, project: { id: "late", directory: late, canonical: late } })
        }
        if (url.pathname === "/api/project")
          return json([project("proj_a", source, "Alpha Project"), project("proj_b", other, "Beta Project")])
        return serve(url, request)
      },
    })
    // The footer shows the pending /cd folder meanwhile, so wait for the dialog to close.
    const openProject = async (name: string) => {
      setup.mockInput.pressKey("o", { ctrl: true })
      await setup.waitForFrame((frame) => frame.includes(name))
      await setup.mockInput.typeText(name)
      await setup.renderOnce()
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => !frame.includes(name))
    }
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText(`/cd ${late}`)
    await setup.renderOnce()
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes(late) && !frame.includes("/cd "))
    // The open tab goes to project B and back to the launch folder before the answer comes.
    await openProject("Beta Project")
    await openProject("Alpha Project")
    answer.resolve()
    await Bun.sleep(100)
    await setup.mockInput.typeText("typed back in the launch folder")
    await waitForSlots(state.path, (texts) => texts.includes("typed back in the launch folder"))
    expect((await slots(state.path)).map((slot) => [slot.key, slot.prompt.text])).toEqual([
      [homeDraftKey({ directory: source }), "typed back in the launch folder"],
    ])
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain(late)
  } finally {
    answer.resolve()
    takeDraft(launchHome)
    takeDraft(homeDraftKey({ directory: source }))
    takeDraft(homeDraftKey({ directory: other }))
  }
})

test("an Enter pressed just before the new-session tab changes folder sends neither folder's draft", async () => {
  await using state = await tmpdir()
  const target = path.join(path.parse(process.cwd()).root, "opencode-drafts-project-b")
  const other = { ...session, location: { directory: target } }
  const sent: string[] = []
  try {
    await using setup = await createAppFixture({
      state: state.path,
      width: 112,
      height: 34,
      config: {
        animations: false,
        tabs: { enabled: false },
        session: { new_location: "inherit" },
        keybinds: { "session.new": "f6", "session.list": "f7" },
      },
      fetch: (url, request) => {
        if (request.method === "POST" && /^\/api\/session(\/[^/]+\/(prompt|shell|command))?$/.test(url.pathname)) {
          sent.push(url.pathname)
          return json({ message: "not expected" }, { status: 500 })
        }
        // A model in every folder, so a send would get as far as the server.
        const folder = url.searchParams.get("location[directory]") ?? directory
        const location = { directory: folder, project: { id: "proj_test", directory: folder, canonical: folder } }
        if (url.pathname === "/api/agent")
          return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
        if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
        if (url.pathname === "/api/model")
          return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
        if (url.pathname === "/api/session") return json({ data: [other], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: other })
        return sessionRoutes(url)
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("commands"))
    await setup.mockInput.typeText("parked in the launch folder")
    setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => frame.includes("Drafted session"))
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Earlier message"))
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Earlier message"))
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
    await setup.mockInput.typeText("typed in project B")
    // Enter sends a moment later; the tab moves to the launch folder first.
    setup.mockInput.pressEnter()
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("parked in the launch folder"))
    await Bun.sleep(300)
    expect(sent).toEqual([])
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe("parked in the launch folder")
    expect(takeDraft(`home:${target}`)?.prompt.text).toBe("typed in project B")
  } finally {
    takeDraft(launchHome)
    takeDraft(session.id)
    takeDraft(homeDraftKey({ directory: target }))
  }
})

test("submitting a draft removes it from disk, so a restart cannot bring the sent text back", async () => {
  await using state = await tmpdir()
  takeDraft(launchHome)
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
  takeDraft(launchHome)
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
  expect(takeDraft(launchHome)).toBeUndefined()
})
