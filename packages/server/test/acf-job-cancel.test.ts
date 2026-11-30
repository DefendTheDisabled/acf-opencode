// ACF: CP-ocp-065 C-3. The job endpoint's cancel of a running helper is a branch stop, as the Stop endpoint's: the
// helper's own job and the subagents under it end, and nothing outside its branch does. Any other job is cancelled
// alone, as upstream cancels it. A plain cancel of the helper's job would leave its own subagent running, which is
// what the grandchild assertion tells apart.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Deferred, Effect, Layer } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("a job cancel of a running helper stops its branch; any other job is cancelled alone", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-job-cancel-")).path
    const global = path.join(dir, "global")
    const project = path.join(dir, "project")
    yield* Effect.promise(() => Promise.all([global, project].map((item) => fs.mkdir(item, { recursive: true }))))

    const captured = yield* Deferred.make<Job.Interface>()
    const jobNode = makeGlobalNode({
      service: Job.Service,
      layer: Layer.effect(
        Job.Service,
        Job.make.pipe(Effect.tap((service) => Deferred.succeed(captured, service))),
      ),
      deps: [Database.node],
    })
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test" },
        database: { path: path.join(dir, "opencode.db") },
        config: { directory: global, project: false, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      { overrides: [Job.node.replace(jobNode)] },
    )
    const jobs = yield* Deferred.await(captured)
    const api = client(handler)

    const root = yield* Effect.promise(() => api.session.create({ location: { directory: project } }))
    const helper = yield* Effect.promise(() => api.session.create({ parentID: root.id }))
    const inner = yield* Effect.promise(() => api.session.create({ parentID: helper.id }))
    const other = yield* Effect.promise(() => api.session.create({ parentID: root.id }))
    const rootID = Session.ID.make(root.id)
    const helperID = Session.ID.make(helper.id)
    const innerID = Session.ID.make(inner.id)
    const otherID = Session.ID.make(other.id)

    const ended = new Set<string>()
    const run = (id: string) =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => ended.add(id))))
    const subagent = (parent: Session.ID, child: Session.ID, description: string) =>
      jobs.start({
        id: child,
        type: "subagent",
        title: description,
        recovery: { kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description },
        run: run(child),
      })

    yield* subagent(rootID, helperID, "audit routes")
    yield* subagent(helperID, innerID, "read one route")
    yield* subagent(rootID, otherID, "unrelated helper")
    yield* jobs.start({
      id: "sh_root",
      type: "shell",
      title: "sleep",
      recovery: { kind: "shell", sessionID: rootID, shellID: "sh_root", command: "sleep 600" },
      run: run("sh_root"),
    })

    yield* Effect.promise(() => api.experimental.job.cancel({ id: helper.id }))
    expect((yield* jobs.get(helper.id))?.status ?? "missing").not.toBe("running")
    // The branch: the helper's own subagent ended with it.
    expect((yield* jobs.get(inner.id))?.status ?? "missing").not.toBe("running")
    expect([...ended].toSorted()).toEqual([helper.id, inner.id].toSorted())
    // Outside the branch nothing ended.
    expect((yield* jobs.get(other.id))?.status).toBe("running")
    expect((yield* jobs.get("sh_root"))?.status).toBe("running")

    // Any other job: cancelled alone.
    yield* Effect.promise(() => api.experimental.job.cancel({ id: "sh_root" }))
    expect((yield* jobs.get("sh_root"))?.status ?? "missing").not.toBe("running")
    expect(ended.has("sh_root")).toBe(true)
    expect((yield* jobs.get(other.id))?.status).toBe("running")

    yield* jobs.cancel(other.id)
  }),
)
