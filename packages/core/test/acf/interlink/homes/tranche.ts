// CP-ocp-115: execute only K-H-SMOKE and NH1(d) through the same owned homes and native model loop.
import path from "node:path"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import { defaults as networkDefaults } from "../../../../src/acf/interlink/network/settings"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { offline, type KRows } from "../peer/h/read"
import type { Boot, Cut, Plan, Step } from "../peer/h/plans"
import { meets, verdicts, type Observation } from "../peer/h/verdicts"
import { armTool, firstTurn, idle, nativeNotice, nativePeerRecipient, nativeReplyBetween, prompt, requireFact, seen, session, settleTool, startedInProject } from "./assert"
import { controlled, type enrolledReference, peerHelper } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { object, writeNew } from "./manifest"
import { acceptedCancelReply, cancelOutcomeItem, type CancelText, matchesNotice, type Intent, type Side, type Tool, type scriptedModel } from "./model"
import { failureFact, foundSession, outcomeItem, resolvePlanArgs, selectedSide } from "./tranche-operands"

type Model = ReturnType<typeof scriptedModel>
type Carrier = ReturnType<typeof controlled>
type ToolResult = Awaited<ReturnType<typeof settleTool>>
type Installed = Awaited<ReturnType<typeof enrolledReference>>
type Session = { readonly side: Side; readonly id: string }
type Booted = { readonly child: Owned; readonly carrier: Carrier; readonly cuts: readonly Cut[] }
// One scheduled retry and its normal complete attempt; includes K's transport margin and local model/receipt overhead.
const cancelRetryWindow = peerDefaults.retrySteps[0]! + networkDefaults.attemptMs + 5_000
type Response = {
  readonly side: Side
  readonly cue: string
  readonly label: string
  readonly text?: string
  readonly unhold?: () => void
  readonly call?: { readonly name: string; readonly tool: Tool }
  recipient?: string
  consumed?: true
}

export class TrancheDriver {
  readonly homes: Homes
  readonly model: Model
  readonly installed: Readonly<Record<Side, Installed>>
  readonly sessions = new Map<string, Session>()
  readonly boots = new Map<Side, Booted>()
  readonly calls = new Map<string, { readonly side: Side; readonly result: ToolResult }>()
  readonly facts: Record<string, Observation["facts"][string]> = Object.create(null)
  readonly status: Record<string, string> = Object.create(null)
  readonly metadata: Record<string, Readonly<Record<string, unknown>>> = Object.create(null)
  readonly snapshots: Record<string, KRows> = Object.create(null)
  readonly #replies: Response[] = []
  readonly #held = new Map<Side, Awaited<ReturnType<Carrier["cut"]>>>()
  #failureFact?: ReturnType<typeof failureFact>
  #startRecipient?: string
  #cancelOutcomeItem?: string
  #retirementNotices: Array<{ label: string; recipient: string; cue: Extract<Intent["cue"], { role: "notice" }>; reply: string }> = []
  #serial = 0

  constructor(homes: Homes, model: Model, installed: Readonly<Record<Side, Installed>>) {
    this.homes = homes
    this.model = model
    this.installed = installed
    const { a, b } = installed
    requireFact(a.service !== b.service && a.grant !== b.grant, "K plan requires distinct fresh enrollments")
    for (const side of ["a", "b"] as const) {
      const record = installed[side]
      this.facts[`${side}.service`] = record.service
      this.facts[`${side}.project`] = record.home.roots.project
      this.facts[`${side}.enrollment.result`] = "enrolled" // Installed values only come from the validated helper result.
    }
  }

  get observation(): Observation {
    return { status: this.status, metadata: this.metadata, facts: this.facts, rows: this.snapshots, seeded: [] }
  }

  home(side: Side): Home {
    return this.installed[side].home
  }

  running(side: Side): Booted {
    const boot = this.boots.get(side)
    requireFact(boot, "The planned home is not running under this controller")
    return boot
  }

  async start(side: Side, boot?: Boot) {
    requireFact(!this.boots.has(side), "The planned start would reuse a running child")
    const cuts = boot?.cuts ?? []
    const fixtureAncestry = process.platform === "win32"
    const carrier = controlled(this.homes, {
      type: "boot",
      fixtureAncestry,
      cuts: cuts.map(({ cut, action, fire }) => ({ name: cut, action, repeat: fire })),
      kernelSettings: boot?.settings,
      listenerOff: boot?.listenerOff,
    })
    const child = await this.homes.start(this.home(side), carrier)
    if (fixtureAncestry)
      requireFact(carrier.events.some((event) => event.type === "fixture-ancestry"), "Missing fixture ancestry receipt")
    await carrier.cut("n.lease.acquired")
    this.boots.set(side, { child, carrier, cuts })
  }

  async stop(side: Side) {
    requireFact(!this.#held.has(side), "Release the exact armed hold before graceful stop")
    const boot = this.running(side)
    for (const rule of boot.cuts) {
      const hits = boot.carrier.events.filter((event) => event.type === "cut" && event.name === rule.cut && event.action === rule.action).length
      requireFact(hits >= 1 && (rule.fire !== "once" || hits === 1), "Expected actual action at the exact commissioned cut")
      this.facts[`${side}.${rule.cut}.${rule.action}`] = hits
      if (rule.action === "fail") {
        const fact = this.#failureFact
        requireFact(side === "a" && fact?.cut === rule.cut && hits === fact.hits, "Actual post-rerun cut count disagrees with the requested K failure fact")
        this.facts[fact.name] = hits
        this.#failureFact = undefined
      }
    }
    await this.homes.stop(boot.child)
    this.boots.delete(side)
  }

  #label() {
    return `FixtureH${++this.#serial}`
  }

  async proveSetupLinked(side: Side, phase: "initial" | "after-controls") {
    const home = this.home(side)
    this.running(side)
    const caller = await session(home, this.#label())
    this.status[`${side}.setup.${phase}`] = await until(async () => {
      const { result } = await this.call(side, caller, "session_status", { mode: "peers" }, true)
      requireFact(result.state === "completed", "Native setup status did not complete")
      return meets({ links: "on" }, result.output) ? result.output : undefined
    }, 60_000, `actual linked setup at ${side}`)
  }

  async proveFreshEnrolled(side: Side) {
    requireFact(!this.boots.has(side), "The first-enrolled-boot case starts with the home stopped")
    const { present } = offline(await this.homes.offlineDatabase(this.home(side)))
    requireFact(!present.scope && !present.outbox && !present.receipts && !present.peerColumns,
      "The first-enrolled-boot case must show no K footprint in the stopped home")
    this.facts[`${side}.setup.noPriorKStorage`] = true
  }

  #record(side: Side, name: string, result: ToolResult, tool: Tool) {
    requireFact(!this.calls.has(name), "Duplicate recorded planned call")
    this.calls.set(name, { side, result })
    this.status[name] = result.output
    if (tool === "interlink" && result.state === "completed" && typeof result.metadata === "object" && result.metadata !== null)
      this.metadata[name] = object(result.metadata)
  }

  reply(side: Side, step: Extract<Step, { step: "reply" }>) {
    const label = this.#label()
    const cue = { role: "user" as const, text: step.to }
    const reply = step.with
    if ("tool" in reply) {
      requireFact(!step.hold, "The first tranche does not hold a deferred tool response")
      armTool(this.model, side, label, cue, {
        tool: reply.tool,
        resolve: async () => {
          // B may receive before A's tool part commits. Resolve only from that real terminal result, never from B's request.
          await until(async () => {
            for (const value of Object.values(reply.args))
              if (typeof value === "object" && !Array.isArray(value) && "item" in value && !this.metadata[value.item])
                return
            return true
          }, 15_000, "actual source tool-success metadata")
          const args = resolvePlanArgs(reply.args, this.observation, this.sessions)
          this.#bind(side, args)
          return args
        },
      })
      this.#replies.push({ side, label, cue: step.to, call: { name: reply.as, tool: reply.tool } })
    } else {
      const held = step.hold ? Promise.withResolvers<void>() : undefined
      this.model.enqueue(side, { label, cue, reply, hold: held?.promise })
      this.#replies.push({ side, label, cue: step.to, text: reply.text, unhold: held?.resolve })
    }
  }

  #pending(side: Side, cue: string) {
    const selected = this.#replies.filter((reply) => reply.side === side && reply.cue === cue && !reply.consumed)
    requireFact(selected.length <= 1, "Multiple planned responders match the same input")
    return selected[0]
  }

  #bind(side: Side, args: ReturnType<typeof resolvePlanArgs>) {
    if (typeof args.prompt !== "string") return
    if (args.kind === "return") {
      const source = [...this.calls.entries()].find(([name]) => this.metadata[name]?.id === args.task)?.[1]
      requireFact(source, "Return names no recorded actual initial call")
      const reply = this.#pending(source.side, args.prompt)
      if (reply) reply.recipient = source.result.session
      return reply
    }
    const other = side === "a" ? "b" : "a"
    const target = args.service === this.installed[other].service ? other : side
    const reply = this.#pending(target, args.prompt)
    if (reply && typeof args.sessionID === "string") reply.recipient = args.sessionID
    return reply
  }

  async settle(side: Side, id: string) {
    for (const reply of this.#replies.filter((value) => value.side === side && value.recipient === id && !value.consumed)) {
      await seen(this.model, reply.label)
      if (reply.call)
        this.#record(side, reply.call.name, await settleTool(this.home(side), id, this.model, reply.label, reply.call.tool), reply.call.tool)
      reply.consumed = true
    }
    await idle(this.home(side), id)
  }

  async call(side: Side, id: string, tool: Tool, args: ReturnType<typeof resolvePlanArgs>, remoteField?: boolean) {
    const label = this.#label()
    const reply = this.#bind(side, args)
    const start = typeof args.target_project === "string" && typeof args.service === "string"
    const title = start ? this.#label() : undefined
    if (title) {
      requireFact(side === "a" && reply?.side === "b" && !reply.call, "Only the real B start's title is commissioned")
      this.model.enqueue("b", { label: title, cue: { role: "title", text: reply.cue }, reply: { text: "Fixture H start title" } })
    }
    const cancelRetry: CancelText | undefined = typeof args.cancel === "string"
      ? {
          task: args.cancel,
          accepted: InterlinkText.peer.outcome.cancelled(args.cancel, this.home("b").name, {
            kind: "cancelled", at: "2000-01-01T00:00:00.000Z", input: { kind: "withdrawn-before-read" },
          }),
          pending: InterlinkText.peer.withdrawn.requested(args.cancel, this.home("b").name),
        }
      : undefined
    armTool(this.model, side, label, { role: "user", text: label }, { tool, args }, { cancelRetry, remoteField })
    await prompt(this.home(side), id, label)
    const result = cancelRetry ? await this.settleCancel(id, label, side, cancelRetry)
      : await settleTool(this.home(side), id, this.model, label, tool)
    if (reply?.unhold) await seen(this.model, reply.label)
    if (title && reply) {
      const meta = result.state === "completed" && object(result.metadata)
      requireFact(meta && typeof meta.id === "string" && reply.text, "Native start success or its planned reply is missing")
      await seen(this.model, title)
      await seen(this.model, reply.label)
      const created = await nativePeerRecipient(this.home("b"), meta.id, this.installed.a.service)
      await this.settle("b", created)
      await startedInProject(this.home("b"), foundSession(this.sessions, "b.holder", "b").id, created)
      await firstTurn(this.home("b"), created, "Fixture H start title", reply.text)
      reply.recipient = created
      reply.consumed = true
      this.#startRecipient = created
    }
    return { label, result }
  }

  private async settleCancel(id: string, label: string, side: Side, expected: CancelText) {
    const complete = await seen(this.model, `${label}-Complete`)
    const shape = complete.cancelShape
    requireFact(shape, "No observed exact native cancel continuation shape")
    this.facts["cancel.shape"] = shape
    // Do not release B's planned model hold or send another A prompt before the real accepted notice.
    const outcome = shape === "inline" ? complete
      : await seen(this.model, `${label}-Complete-Accepted`, cancelRetryWindow)
    const item = outcome.noticeItem
    requireFact(item, "The real cancel case did not name its accepted native notice item")
    const home = this.home(side)
    const result = await settleTool(home, id, this.model, label, "interlink")
    requireFact(result.state === "completed" && result.output === expected[shape === "inline" ? "accepted" : "pending"],
      "Persisted cancel tool result disagrees with the exact scripted continuation")
    const notice = await nativeNotice(home, id, item,
      (text) => cancelOutcomeItem(text, expected.task, expected.accepted) === item,
      shape === "inline" ? "Fixture completed" : acceptedCancelReply)
    if (shape === "pending") await nativeReplyBetween(home, id, result.message, notice.seq, "Fixture completed")
    this.#cancelOutcomeItem = item
    return result
  }

  async execute(step: Step) {
    if (step.step === "fact") {
      requireFact(!this.#failureFact, "At most one failure-count fact may be pending")
      // The declaration precedes the K status poll. Count the exact child's events at its later stop,
      // after the status and real send/refusal prove that the resume result was reached.
      this.#failureFact = failureFact(step.name)
      return
    }
    const side = "home" in step ? selectedSide(step.home) : undefined
    requireFact(side, `Unsupported step in the first selected H proof: ${step.step}`)
    const home = this.home(side)
    const prepared = (name: string) => foundSession(this.sessions, name, side).id
    switch (step.step) {
      case "start":
        await this.start(side, step.boot)
        for (const item of this.#retirementNotices) {
          await seen(this.model, item.label)
          await idle(home, item.recipient)
          await nativeNotice(home, item.recipient, item.cue.task, (text) => matchesNotice(text, item.cue), item.reply)
        }
        this.#retirementNotices = []
        return
      case "stop": return this.stop(side)
      case "session": {
        this.running(side)
        requireFact(!this.sessions.has(step.as), "Duplicate named planned session")
        this.sessions.set(step.as, { side, id: await session(home, this.#label()) })
        return
      }
      case "reply": return this.reply(side, step)
      case "unhold": {
        const responder = this.#pending(side, step.to)
        requireFact(responder?.unhold, "No exact planned model hold to release")
        await seen(this.model, responder.label)
        responder.unhold()
        return
      }
      case "settle": return this.settle(side, prepared(step.session))
      case "call": {
        const args = resolvePlanArgs(step.args, this.observation, this.sessions)
        const { result } = await this.call(side, prepared(step.session), step.tool, args)
        this.#record(side, step.as, result, step.tool)
        return
      }
      case "until": {
        const args = resolvePlanArgs(step.args, this.observation, this.sessions)
        const output = await until(async () => {
          const { result } = await this.call(side, prepared(step.session), "session_status", args)
          requireFact(result.state === "completed", "Native status poll did not complete")
          return meets(step.until, result.output) ? result.output : undefined
        }, step.within, "K's status predicate")
        if (step.as) this.status[step.as] = output
        return
      }
      case "reached": {
        const { carrier } = this.running(side)
        const cut = await carrier.cut(step.cut)
        requireFact(cut.action === "hold" && !this.#held.has(side), "Expected exactly one reached hold for this proof")
        this.#held.set(side, cut)
        return
      }
      case "release": {
        const cut = this.#held.get(side)
        requireFact(cut?.name === step.cut, "Expected this home's exact reached hold")
        this.running(side).carrier.resume(cut)
        this.#held.delete(side)
        return
      }
      case "helper": {
        requireFact(side === "b" && !step.background && !step.when && step.action === "retire", "Only B's synchronous retirement is commissioned")
        requireFact(!this.boots.has("a") && !this.boots.has("b"), "K's retirement plan ends after both homes stopped")
        const { grant, service } = this.installed.b
        const retired = await peerHelper(this.homes, home, "retire", { fixtureAncestry: process.platform === "win32", grant })
        requireFact(retired.code === 0 && retired.result?.type === "retired" && retired.result.homeGrantID === grant && retired.result.serviceID === service, "Wrong stopped helper result for planned retirement")
        this.facts[`${step.as}.result`] = retired.result.type
        requireFact(this.#startRecipient, "Retirement needs the actual started holder")
        for (const [name, recipient] of [["start", this.#startRecipient], ["busy", prepared("b.queue")]] as const) {
          const task = outcomeItem(this.metadata, name)
          const [before, after, ...extra] = InterlinkText.notice.endedBy(task, this.installed.a.service, 0, "other").split(InterlinkText.localTime(0))
          requireFact(before && after && !extra.length, "Unknown native relationship-ended notice format")
          const cue = { role: "notice" as const, task, before, after }
          const label = this.#label()
          const reply = `Fixture H ${name} closure read`
          this.model.enqueue("b", { label, cue, reply: { text: reply } })
          this.#retirementNotices.push({ label, recipient, cue, reply })
        }
        return
      }
      case "read": {
        requireFact(!this.boots.has(side) && !Object.hasOwn(this.snapshots, step.as), "Duplicate or live K verdict snapshot")
        this.snapshots[step.as] = offline(await this.homes.offlineDatabase(home))
        return
      }
      default: throw new Error(`Uncommissioned plan operation ${step.step}`)
    }
  }

  releaseInFlight() {
    const failures: string[] = []
    for (const reply of this.#replies) reply.unhold?.()
    for (const [side, cut] of this.#held) {
      try { this.running(side).carrier.resume(cut) } catch { failures.push(side) }
    }
    this.#held.clear()
    return failures
  }

  async evidence(plan: Plan) {
    requireFact(!this.#failureFact, "A requested post-rerun failure count was not observed")
    if (plan.case === "K-H-SMOKE") {
      const a = this.snapshots.a
      const b = this.snapshots.b
      const start = outcomeItem(this.metadata, "start")
      const queued = outcomeItem(this.metadata, "queued")
      requireFact(a?.outbox.some((row) => row.id === start && row.kind === "start" && row.peer_session === this.#startRecipient),
        "Stopped A must name the same started B session that gave the native first reply")
      const from = this.installed.a.service
      const to = this.installed.b.service
      const cancelled = b?.receipts.find((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" &&
        row.target === queued && row.peer_service === from && row.decision === "accepted")
      requireFact(a.outbox.some((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" && row.task === queued &&
        row.peer_service === to && row.delivery === "accepted") && cancelled?.result?.kind === "cancelled" &&
        object(cancelled.result.input).kind === "withdrawn-before-read" &&
        b?.peerRows.some((row) => row.id === queued && row.peer_service === from && row.state === "cancelled" && row.read_seq === null),
        "The exact native continuation must identify the accepted cancel and B's still-unread target")
    }
    const verdict = verdicts[plan.case](this.observation)
    await writeNew(path.join(this.homes.run.privateDir, "tranche-evidence.json"), {
      case: plan.case,
      ...this.observation,
      verdict,
    })
    return verdict
  }
}

/** Only the canonical CP comparisons may be added beside K's order. The caller supplies those existing functions. */
export async function runInitialPlan(
  driver: TrancheDriver,
  plan: Plan,
  compare?: {
    atLinkedPair(driver: TrancheDriver): Promise<void>
    beforeFirstAStop(driver: TrancheDriver): Promise<void>
  },
) {
  let completed = 0
  try {
    for (const side of ["b", "a"] as const) {
      const setup = plan.setup[side]
      requireFact(setup, "Expected an explicit setup for each commissioned home")
      if (setup.state === "linked") {
        await driver.start(side, setup.boot)
        await driver.proveSetupLinked(side, "initial")
      } else await driver.proveFreshEnrolled(side)
    }
    if (compare) {
      await compare.atLinkedPair(driver)
      await driver.proveSetupLinked("a", "after-controls")
    }
    let comparedRemote = false
    for (const step of plan.steps) {
      if (compare && !comparedRemote && step.step === "stop" && step.home === "a") {
        await compare.beforeFirstAStop(driver)
        comparedRemote = true
      }
      await driver.execute(step)
      completed++
    }
    if (compare) requireFact(comparedRemote, "K's smoke never reached the native remote-status comparison")
    if (driver.boots.has("b")) await driver.stop("b")
    driver.model.assertConsumed()
    return await driver.evidence(plan)
  } finally {
    const unreleased = driver.releaseInFlight()
    // Secondary diagnostic only; preserve the primary case failure and let Homes.close prove or report final teardown.
    await writeNew(path.join(driver.homes.run.privateDir, "tranche-progress.json"), {
      case: plan.case, completed, next: plan.steps[completed]?.step, status: driver.status, facts: driver.facts, unreleased,
    }).catch(() => undefined)
  }
}
