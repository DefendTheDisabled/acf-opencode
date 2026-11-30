import { expect, test } from "bun:test"
import { agent, model, renderLocal, session } from "../fixture/local"
import { json } from "../fixture/tui-client"

for (const profiles of [false, true])
  test(`a new TUI session prefers the agent's model over the first available model (profiles=${profiles})`, async () => {
    const configured = { providerID: "provider", id: "second", variant: "high" }
    await using setup = await renderLocal({
      models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
      agents: [
        {
          ...agent("build", configured),
          ...(profiles ? { roleProfiles: true, modelProfiles: [{ alias: "first", model: configured }] } : {}),
        },
      ],
    })
    expect(setup.local.model.selection()).toEqual({
      providerID: configured.providerID,
      modelID: configured.id,
      variant: configured.variant,
    })
  })

test("cycles all recent models in a stable order in both directions", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    preferences: { recent: ["first", "second", "third"].map((modelID) => ({ providerID: "provider", modelID })) },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  for (const id of ["second", "third", "first"]) {
    setup.local.model.cycle(1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
  for (const id of ["third", "second", "first"]) {
    setup.local.model.cycle(-1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
})

test("uses the last configured model and variant ahead of recents", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"]), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "third" }] },
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([
          { type: "document", info: { model: "provider/first" } },
          { type: "document", info: { model: { providerID: "provider", model: "second", variant: "high" } } },
          { type: "document", info: {} },
        ])
    },
  })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("switching agents restores their model and variant within the session", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"]), model("third", ["low", "high"])],
    agents: [
      agent("build", { providerID: "provider", id: "first", variant: "high" }),
      agent("plan", { providerID: "provider", id: "second", variant: "low" }),
    ],
    sessions: [session("ses_first", { providerID: "provider", id: "first", variant: "low" })],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "low" })
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.variant.set("high")
  setup.local.agent.move(-1)
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.set("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "third", variant: "high" })
})

test("agent and model drafts are isolated across sessions and survive navigation", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first", variant: "low" }),
      session("ses_second", { providerID: "provider", id: "second", variant: "high" }, "plan"),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.variant.set("low")
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("high")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("low")
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
})

test("retains an unavailable saved session model instead of selecting a fallback", async () => {
  const selected = { providerID: "provider", id: "missing", variant: "high" }
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second")],
    agents: [agent("build", { providerID: "provider", id: "first", variant: "low" })],
    sessions: [session("ses_first", selected)],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "missing", variant: "high" })
  expect(setup.local.model.available()).toBe(false)
  expect(setup.data.session.get("ses_first")?.model).toEqual(selected)
})

test("new-session fallback still skips unavailable CLI and recent models", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    args: { model: "provider/missing-cli" },
    preferences: {
      recent: [
        { providerID: "provider", modelID: "missing-recent" },
        { providerID: "provider", modelID: "second" },
      ],
    },
  })
  expect(setup.local.model.current()?.modelID).toBe("second")
  expect(setup.local.model.available()).toBe(true)
})

test("a manual agent switch supersedes the CLI agent after its commit", async () => {
  await using setup = await renderLocal({
    args: { agent: "build" },
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  await publishSelection(setup, "plan", "first")
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.route.navigate({ type: "home" })
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
})

test("a session switched to a hidden agent reports it as current without listing it", async () => {
  await using setup = await renderLocal({
    agents: [agent("build"), agent("plan"), { ...agent("helper"), hidden: true }],
    sessions: [session("ses_first", { providerID: "provider", id: "first" }, "helper")],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("helper")
  expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("a late inactive-agent acknowledgment preserves its choice after the active agent commits", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "third" }, "plan")
  setup.local.agent.set("build")
  await publishSelection(setup, "plan", "third")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "build")
  await publishSelection(setup, "build", "first")
  setup.local.agent.set("plan")
  expect(setup.local.model.current()?.modelID).toBe("third")
})

test("same-model agent switches clear drafts without a model acknowledgment", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "plan")
  await publishSelection(setup, "plan", "first", false)
  await publishSelection(setup, "plan", "second")
  expect(setup.local.model.current()?.modelID).toBe("second")
})

test.each(["gpt-6.1-sol", "available-unlisted"])(
  "supersession preserves the durable model before display or commits: %s",
  async (id) => {
    const preferred = { providerID: "provider", id: "gpt-6.2-sol", variant: "high" }
    const role = {
      ...agent("partner", preferred),
      roleProfiles: true as const,
      modelProfiles: [
        { alias: "preferred", model: preferred },
        { alias: "older", model: { providerID: "provider", id: "gpt-6.1-sol", variant: "high" } },
      ],
      agentResolution: { "partner-gpt": { agent: "partner", profile: "preferred" } },
    }
    await using setup = await renderLocal({
      agents: [role],
      models: [model(id, ["low", "high"]), model("gpt-6.2-sol", ["low", "high"])],
      sessions: [session("ses_first", { providerID: "provider", id, variant: "low" }, "partner-gpt")],
    })
    await setup.data.session.sync("ses_first")
    setup.route.navigate({ type: "session", sessionID: "ses_first" })
    expect(setup.local.agent.current()?.id).toBe("partner")
    expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: id, variant: "low" })
    setup.local.agent.set("partner")
    const displayed = setup.local.model.selection()!
    expect(displayed).toEqual({ providerID: "provider", modelID: id, variant: "low" })
    expect(setup.local.model.commitPlan("ses_first", displayed, "partner").commit).toEqual({
      agent: false,
      model: false,
    })
    setup.local.model.select({ providerID: "provider", modelID: "gpt-6.2-sol" })
    expect(setup.local.model.commitPlan("ses_first", setup.local.model.selection()!, "partner").commit).toEqual({
      agent: false,
      model: true,
    })
  },
)

test("TUI uses the pointer alias, not role first profile, only for an absent stored model", async () => {
  const first = { providerID: "provider", id: "first", variant: "low" }
  const pointer = { providerID: "provider", id: "second", variant: "high" }
  await using setup = await renderLocal({
    agents: [
      {
        ...agent("partner", first),
        roleProfiles: true,
        modelProfiles: [
          { alias: "first", model: first },
          { alias: "chosen", model: pointer },
        ],
        agentResolution: { old: { agent: "partner", profile: "chosen" } },
      },
    ],
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    sessions: [session("ses_first", undefined, "old")],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
  expect(setup.local.model.commitPlan("ses_first", setup.local.model.selection()!, "partner").commit).toEqual({
    agent: false,
    model: false,
  })
})

async function publishSelection(
  setup: Awaited<ReturnType<typeof renderLocal>>,
  agent: string,
  modelID: string,
  changed = true,
) {
  setup.events.emit({
    id: `evt_${crypto.randomUUID()}`,
    type: "session.agent.selected",
    created: 1,
    durable: { aggregateID: "ses_first", seq: 1, version: 1 },
    data: { sessionID: "ses_first", agent },
  })
  if (changed)
    setup.events.emit({
      id: `evt_${crypto.randomUUID()}_${modelID}`,
      type: "session.model.selected",
      created: 2,
      durable: { aggregateID: "ses_first", seq: 2, version: 1 },
      data: { sessionID: "ses_first", model: { providerID: "provider", id: modelID } },
    })
  await setup.waitFor(async () => {
    await Bun.sleep(10)
    const session = setup.data.session.get("ses_first")
    return session?.agent === agent && session.model?.id === modelID
  })
}

function selectionMessage(url: URL) {
  if (!url.pathname.includes("/message/")) return
  const id = url.pathname.split("/").at(-1)!
  return json({
    data: {
      id,
      type: "model-switched",
      model: { providerID: "provider", id: id.split("_").at(-1) },
      time: { created: 2 },
    },
  })
}

// CP-ocp-053 C-10: a deliberate same-model selection is recorded as an intent for the next ordinary prompt.
test("T-1: the picker records an intent for the displayed model; --model, set and new sessions do not", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
  })
  await setup.data.session.sync("ses_first")
  // Outside a session nothing is recorded: a submission that creates its session discards the intent.
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  expect(setup.local.model.intent.get()).toBeUndefined()
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.set({ providerID: "provider", modelID: "first" }, { recent: true })
  expect(setup.local.model.intent.get()).toBeUndefined()
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  expect(setup.local.model.intent.get()).toEqual({
    sessionID: "ses_first",
    agent: "build",
    providerID: "provider",
    modelID: "first",
  })
})

test("T-2: a cycle that changes the model records; one that leaves it unchanged does not", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    preferences: { recent: [{ providerID: "provider", modelID: "first" }] },
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.cycle(1)
  expect(setup.local.model.intent.get()).toBeUndefined()
  setup.local.model.select({ providerID: "provider", modelID: "second" })
  setup.local.model.cycle(1)
  expect(setup.local.model.current()?.modelID).toBe("first")
  expect(setup.local.model.intent.get()?.modelID).toBe("first")
})

test("T-3: a session or agent change discards the intent; consuming a replaced intent keeps the newer one", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("plan")],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first" }),
      session("ses_second", { providerID: "provider", id: "first" }),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const first = setup.local.model.intent.get()
  expect(first).toBeDefined()
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.model.intent.get()).toBeUndefined()
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  expect(setup.local.model.intent.get()?.sessionID).toBe("ses_second")
  setup.local.agent.set("plan")
  expect(setup.local.model.intent.get()).toBeUndefined()
  setup.local.agent.set("build")
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const newer = setup.local.model.intent.get()
  // T-4: consuming an older intent leaves a selection made meanwhile.
  if (first) setup.local.model.intent.consume(first)
  expect(setup.local.model.intent.get()).toBe(newer)
  if (newer) setup.local.model.intent.consume(newer)
  expect(setup.local.model.intent.get()).toBeUndefined()
})

test("T-4: a prompt claims the intent once; a failed admission returns it unless a newer selection exists", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build")],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first" }),
      session("ses_second", { providerID: "provider", id: "first" }),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const claimed = setup.local.model.intent.get()
  expect(claimed).toBeDefined()
  if (!claimed) return
  // The first submission claims it at send: a second submission during that admission finds none to copy.
  setup.local.model.intent.consume(claimed)
  expect(setup.local.model.intent.get()).toBeUndefined()
  // Its admission fails: the intent returns for the next prompt.
  setup.local.model.intent.restore(claimed)
  expect(setup.local.model.intent.get()).toBe(claimed)
  // A selection made while a claimed prompt was pending survives that prompt's failure.
  setup.local.model.intent.consume(claimed)
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const newer = setup.local.model.intent.get()
  expect(newer).toBeDefined()
  setup.local.model.intent.restore(claimed)
  expect(setup.local.model.intent.get()).toBe(newer)
  // A returned intent for a session the user has left is discarded, not carried there.
  if (newer) setup.local.model.intent.consume(newer)
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  setup.local.model.intent.restore(claimed)
  expect(setup.local.model.intent.get()).toBeUndefined()
})

test("T-4: a failed older prompt does not restore an intent a newer, already-claimed selection superseded", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const older = setup.local.model.intent.get()
  if (!older) throw new Error("no intent")
  setup.local.model.intent.consume(older)
  setup.local.model.select({ providerID: "provider", modelID: "first" })
  const newer = setup.local.model.intent.get()
  if (!newer) throw new Error("no newer intent")
  expect(newer).not.toBe(older)
  setup.local.model.intent.consume(newer)
  // The older prompt fails after the newer one claimed its selection: nothing returns.
  setup.local.model.intent.restore(older)
  expect(setup.local.model.intent.get()).toBeUndefined()
  // The newer prompt fails too: its own selection returns.
  setup.local.model.intent.restore(newer)
  expect(setup.local.model.intent.get()).toBe(newer)
})
