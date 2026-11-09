// ACF CP-ocp-104 2.2 (B2): "Set user name". The palette command writes upstream's `username` through the partial
// config update, sending only that key; it says the name applies once the configuration reloads; a blank name is
// not sent.
import { expect, test } from "bun:test"
import { USER_NAME_NOTE } from "../../../src/component/dialog-user-name"
import { createAppFixture } from "../../fixture/app"

function server(state: { patches: unknown[] }) {
  return async (url: URL, request: Request) => {
    if (request.method === "PATCH" && url.pathname === "/api/experimental/config") {
      state.patches.push(await request.json())
      return new Response(null, { status: 204 })
    }
    return undefined
  }
}

async function open(app: Awaited<ReturnType<typeof createAppFixture>>) {
  await app.waitForFrame((value) => value.includes("ctrl+p commands"), { maxPasses: 200 })
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((value) => value.includes("Commands"), { maxPasses: 200 })
  await app.mockInput.typeText("Set user name")
  await app.waitForFrame((value) => value.includes("Set user name"), { maxPasses: 200 })
  app.mockInput.pressEnter()
  return app.waitForFrame((value) => value.includes("Your name") && value.includes("Interlink labels"), {
    maxPasses: 200,
  })
}

test("Set user name sends only the username, and says when it applies", async () => {
  const state = { patches: [] as unknown[] }
  await using app = await createAppFixture({ width: 120, config: { animations: false }, fetch: server(state) })
  const frame = await open(app)
  // The note wraps in the dialog; its full text is the exported constant.
  expect(frame).toContain("Interlink labels what you type")
  expect(USER_NAME_NOTE).toContain("It applies once the configuration reloads")
  expect(USER_NAME_NOTE).toContain("input sent before then carries the previous name")
  await app.mockInput.typeText("  Sean  ")
  app.mockInput.pressEnter()
  await app.waitFor(() => state.patches.length > 0)
  expect(state.patches).toEqual([{ username: "Sean" }])
})

test("a blank name is not sent", async () => {
  const state = { patches: [] as unknown[] }
  await using app = await createAppFixture({ width: 120, config: { animations: false }, fetch: server(state) })
  await open(app)
  await app.mockInput.typeText("   ")
  app.mockInput.pressEnter()
  await app.waitForFrame((value) => value.includes("Enter a name."), { maxPasses: 200 })
  expect(state.patches).toEqual([])
})
