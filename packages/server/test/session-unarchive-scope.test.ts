// ACF (v2.4.3 merge, upstream #66348): which HTTP input brings an archived session back. The route decides: input the
// prompt, command or skill route admits unarchives it, whoever sent it, an agent's send through the Interlink CLI's
// channel included (the Interlink owner's decision for this merge). The synthetic route does not, even when its input
// wakes the session, and neither does a request refused before admission. session-unarchive.test.ts is upstream's;
// this adds the agent send, the command and skill routes, the waking synthetic input and the refusals. Native
// Interlink is on in the session's Location, so each send's origin stamp shows which route the server took it for.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

type Reply = { readonly status: number; readonly body: unknown }

const setup = Effect.fn(function* () {
  const root = (yield* tmpdirScoped("opencode-unarchive-scope-")).path
  const project = path.join(root, "project")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "global"), { recursive: true })
    // A command wakes its session; a model no provider serves ends that turn without a network request.
    await fs.writeFile(path.join(root, "global", "opencode.json"), JSON.stringify({ disabled_providers: ["opencode"] }))
    await fs.mkdir(path.join(project, "skills", "demo"), { recursive: true })
    await fs.writeFile(
      path.join(project, "skills", "demo", "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\nbody\n",
    )
    await fs.writeFile(
      path.join(project, "opencode.json"),
      JSON.stringify({
        experimental: { interlink: { enabled: true } },
        skills: [path.join(project, "skills")],
        command: { hello: { template: "say hello" } },
      }),
    )
  })
  const handler = yield* ServerFetch.make(
    {
      app: { version: "test" },
      database: { path: path.join(root, "opencode.db") },
      config: { directory: path.join(root, "global"), project: true, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    },
    // As the managed service runs it: native Interlink on, so each Location's own switch decides.
    { overrides: [AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true }))] },
  )
  const request = (route: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
    Effect.promise(async (): Promise<Reply> => {
      const response = await handler(
        new Request(`http://opencode.local${route}`, {
          method,
          headers: { "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
    })
  const archivedSession = Effect.fn(function* () {
    const created = yield* request("/api/session", "POST", { location: { directory: project } })
    expect(created.status).toBe(200)
    const id = (created.body as { data: { id: string } }).data.id
    expect((yield* request(`/api/session/${id}`, "PATCH", { archived: true })).status).toBeLessThan(300)
    const archived = () =>
      request(`/api/session/${id}`, "GET").pipe(
        Effect.map((reply) => (reply.body as { data: { time: { archived?: number } } }).data.time.archived !== undefined),
      )
    expect(yield* archived()).toBe(true)
    // The origin the server stamped on the session's newest inbox entry.
    const origin = () =>
      request(`/api/session/${id}/inbox`, "GET").pipe(
        Effect.map((reply) => {
          type Item = { payload?: { metadata?: { acf?: { origin?: unknown } } } }
          const body = reply.body as ReadonlyArray<Item> | { data: ReadonlyArray<Item> }
          const items = Array.isArray(body) ? body : (body as { data: ReadonlyArray<Item> }).data
          return items.at(-1)?.payload?.metadata?.acf?.origin
        }),
      )
    const busy = () =>
      request(`/api/session/${id}`, "GET").pipe(
        Effect.map((reply) => (reply.body as { data: { time: { busy?: number } } }).data.time.busy !== undefined),
      )
    return { id, archived, origin, busy }
  })
  return { request, archivedSession }
})

it.live("a person's prompt and an agent's send through the Interlink CLI both unarchive", () =>
  Effect.gen(function* () {
    const { request, archivedSession } = yield* setup()

    const typed = yield* archivedSession()
    const human = yield* request(
      `/api/session/${typed.id}/prompt`,
      "POST",
      { text: "typed", resume: false },
      { "x-acf-client": "tui" },
    )
    expect(human.status).toBe(200)
    expect(yield* typed.origin()).toMatchObject({ kind: "user", channel: "tui" })
    expect(yield* typed.archived()).toBe(false)

    const sent = yield* archivedSession()
    const agent = yield* request(
      `/api/session/${sent.id}/prompt`,
      "POST",
      { text: "from an agent", resume: false },
      { "x-acf-client": "interlink-cli", "x-acf-from": encodeURIComponent("partner@opencode-pr:ses_sender") },
    )
    expect(agent.status).toBe(200)
    expect(yield* sent.origin()).toMatchObject({ kind: "agent", channel: "interlink-cli" })
    expect(yield* sent.archived()).toBe(false)
  }).pipe(Effect.scoped),
)

it.live("a command and a skill unarchive", () =>
  Effect.gen(function* () {
    const { request, archivedSession } = yield* setup()

    const command = yield* archivedSession()
    expect((yield* request(`/api/session/${command.id}/command`, "POST", { name: "hello", text: "" })).status).toBe(204)
    expect(yield* command.archived()).toBe(false)

    const skill = yield* archivedSession()
    expect(
      (yield* request(`/api/experimental/session/${skill.id}/skill`, "POST", { id: "demo", resume: false })).status,
    ).toBe(204)
    expect(yield* skill.archived()).toBe(false)
  }).pipe(Effect.scoped),
)

it.live("synthetic input, waking or not, and refused input leave the session archived", () =>
  Effect.gen(function* () {
    const { request, archivedSession } = yield* setup()
    const session = yield* archivedSession()

    // The app's own input, sent by an agent's channel too, does not run a turn for a person.
    const synthetic = yield* request(
      `/api/session/${session.id}/synthetic`,
      "POST",
      { text: "background notice", resume: false },
      { "x-acf-client": "interlink-cli" },
    )
    expect(synthetic.status).toBe(200)
    expect(yield* session.archived()).toBe(true)

    // Synthetic input that wakes the session (resume: true) runs a turn and still leaves it archived.
    const waking = yield* request(`/api/session/${session.id}/synthetic`, "POST", { text: "wake", resume: true })
    expect(waking.status).toBe(200)
    let woke = false
    for (let attempt = 0; attempt < 200 && !woke; attempt++) {
      woke = yield* session.busy()
      if (!woke) yield* Effect.sleep("25 millis")
    }
    expect(woke).toBe(true)
    expect(yield* session.archived()).toBe(true)

    // Refused before admission: nothing reached the session.
    const prompt = yield* request(`/api/session/${session.id}/prompt`, "POST", {
      text: "with a missing skill",
      skills: [{ id: "missing" }],
      resume: false,
    })
    expect(prompt.status).toBe(400)
    expect(prompt.body).toMatchObject({ _tag: "InvalidRequestError", field: "skills" })
    const command = yield* request(`/api/session/${session.id}/command`, "POST", { name: "missing", text: "" })
    expect(command.body).toMatchObject({ _tag: "CommandNotFoundError" })
    const skill = yield* request(`/api/experimental/session/${session.id}/skill`, "POST", { id: "missing" })
    expect(skill.body).toMatchObject({ _tag: "SkillNotFoundError" })
    expect(yield* session.archived()).toBe(true)
  }).pipe(Effect.scoped),
)
