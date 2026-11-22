// CP-ocp-115: execute commissioned K plans through the same owned homes and native model loop.
import path from "node:path"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import { defaults as networkDefaults } from "../../../../src/acf/interlink/network/settings"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { offline, type KRows } from "../peer/h/read"
import type { Boot, Cut, Plan, Step } from "../peer/h/plans"
import { meets, verdicts, type Observation } from "../peer/h/verdicts"
import {
  armTool, firstTurn, idle, nativeNotice, nativeNoticeCandidates, nativeNoticeReceipt, nativePeerRecipient, nativeReplyBetween,
  nativeStoredNotices, prompt, requireFact, seen, session, settleTool, startedInProject, waitForFirstNoSend,
} from "./assert"
import { controlled, type enrolledReference, holdRegistry, peerHelper } from "./control"
import { type Home, type Homes, type Owned, until } from "./home"
import { object, writeNew } from "./manifest"
import { acceptedCancelReply, cancelOutcomeItem, type CancelText, matchesNotice, type Intent, type Side, type Tool, type scriptedModel } from "./model"
import { failureFact, foundSession, listenerLossSide, outcomeItem, resolvePlanArgs, selectedSide } from "./tranche-operands"

type Model = ReturnType<typeof scriptedModel>
type Carrier = ReturnType<typeof controlled>
type ToolResult = Awaited<ReturnType<typeof settleTool>>
type Installed = Awaited<ReturnType<typeof enrolledReference>>
const exactCohort = new Set<Plan["case"]>(["K-H-RETRY", "K-H-RETRY control", "K-H-PASSIVE", "K-H-PASSIVE control"])
type Session = { readonly side: Side; readonly id: string }
type Booted = { readonly child: Owned; readonly carrier: Carrier; readonly cuts: readonly Cut[] }
type CancelProof = {
  readonly side: Side
  readonly caller: string
  readonly label: string
  readonly expected: CancelText
  readonly shape: "inline" | "pending"
  readonly result: ToolResult
}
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
  readonly caseID: Plan["case"]
  readonly sessions = new Map<string, Session>()
  readonly boots = new Map<Side, Booted>()
  readonly calls = new Map<string, { readonly side: Side; readonly result: ToolResult }>()
  readonly facts: Record<string, Observation["facts"][string]> = Object.create(null)
  readonly status: Record<string, string> = Object.create(null)
  readonly metadata: Record<string, Readonly<Record<string, unknown>>> = Object.create(null)
  readonly snapshots: Record<string, KRows> = Object.create(null)
  readonly #replies: Response[] = []
  readonly #held = new Map<Side, Awaited<ReturnType<Carrier["cut"]>>>()
  readonly #guards = new Map<string, Awaited<ReturnType<typeof holdRegistry>>>()
  readonly #armCursors = new Map<string, number>()
  #failureFact?: ReturnType<typeof failureFact>
  #startRecipient?: string
  #cancelOutcomeItem?: string
  #cancel?: CancelProof
  #cancelNotice?: string
  #retirementNotices: Array<{ label: string; recipient: string; cue: Extract<Intent["cue"], { role: "notice" }>; reply: string }> = []
  #serial = 0

  constructor(homes: Homes, model: Model, installed: Readonly<Record<Side, Installed>>, caseID: Plan["case"]) {
    this.homes = homes
    this.model = model
    this.installed = installed
    this.caseID = caseID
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
      listenerFault: listenerLossSide(this.caseID) === side &&
        (this.caseID !== "K-FI-NH11 (h)" || cuts.some((rule) => rule.cut === "k.open.before-cut" && rule.action === "hold"))
        ? true : undefined,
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
    for (const key of this.#armCursors.keys()) if (key.startsWith(`${side}:`)) this.#armCursors.delete(key)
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
    const strict = exactCohort.has(this.caseID) || listenerLossSide(this.caseID) !== undefined
    const message = this.caseID === "K-H-PASSIVE" || this.caseID === "K-H-PASSIVE control"
    const cue: Intent["cue"] = strict ? {
      role: "fixture-input", text: step.to,
      ...(side === "b" ? { peer: {
         kind: message ? "message" as const : "task" as const,
         from: `fixture:fixture%2Fscripted%3Adefault@FixtureProject:${foundSession(this.sessions, "a.caller", "a").id}:Local%20device:${this.home("a").name}`,
         clockLabel: this.home("a").name,
      } } : {}),
    } : { role: "user", text: step.to }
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
    const strict = exactCohort.has(this.caseID) || listenerLossSide(this.caseID) !== undefined
    armTool(this.model, side, label, { role: strict ? "fixture-input" : "user", text: label },
      { tool, args }, { cancelRetry, remoteField })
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
    if (this.caseID === "K-H-RETRY")
      requireFact(shape === "pending" && this.#guards.has("guard"), "Expected the exact pending cancel reply while the registry guard is held")
    if (this.caseID === "K-H-RETRY control")
      requireFact(shape === "inline" && !this.#guards.size, "Expected the free-guard inline cancel control")
    const result = await settleTool(this.home(side), id, this.model, label, "interlink")
    requireFact(result.state === "completed" && result.output === expected[shape === "inline" ? "accepted" : "pending"],
      "Persisted cancel tool result disagrees with the exact scripted continuation")
    requireFact(!this.#cancel, "This plan permits only one native cancellation proof")
    this.#cancel = { side, caller: id, label, expected, shape, result }
    // The held-guard plan now executes its real release step. Other cases keep the original inline/pending behaviour.
    if (this.caseID !== "K-H-RETRY") await this.cancelNotice(cancelRetryWindow)
    return result
  }

  private async cancelNotice(within: number) {
    const proof = this.#cancel
    requireFact(proof, "The notice is not tied to a recorded actual native cancel")
    if (this.#cancelNotice !== undefined) return this.#cancelNotice
    requireFact(!this.#guards.size, "The retry notice must be observed after releasing the real registry guard")
    const { side, caller, label, expected, shape, result } = proof
    const outcome = await seen(this.model, shape === "inline" ? `${label}-Complete` : `${label}-Complete-Accepted`, within)
    const item = outcome.noticeItem
    requireFact(item, "The real cancel case did not name its accepted native notice item")
    const home = this.home(side)
    await idle(home, caller)
    const notice = await nativeNoticeReceipt(home, caller, item,
      (text) => cancelOutcomeItem(text, expected.task, expected.accepted) === item,
      shape === "inline" ? "Fixture completed" : acceptedCancelReply)
    if (shape === "pending") await nativeReplyBetween(home, caller, result.message, notice.seq, "Fixture completed")
    this.#cancelOutcomeItem = item
    this.facts["cancel.notice.seq"] = notice.seq
    this.facts["cancel.notice.at"] = notice.time
    return this.#cancelNotice = notice.text
  }

  private passiveMatcher(id: string) {
    // This one real retry is bounded below 90 seconds, so the native rounded minute count is exactly one.
    const [before, after, ...extra] = InterlinkText.peer.outcome.delivered(id, this.home("b").name, 0, 0).split(InterlinkText.localTime(0))
    requireFact(before && after && !extra.length, "Unknown exact passive delivery notice format")
    return (text: string) => matchesNotice(text, { role: "notice", task: id, before, after })
  }

  async execute(step: Step) {
    if (step.step === "elapse") {
      requireFact(Number.isSafeInteger(step.ms) && step.ms >= 1 && step.ms <= 240_000, "Missing finite commissioned plan window")
      await Bun.sleep(step.ms)
      return
    }
    if (step.step === "store-hold") {
      requireFact(!this.#guards.size && !Object.hasOwn(this.facts, `${step.as}.held.at`), "Registry guard already held or recorded")
      const anchor = this.boots.get("a") ?? this.boots.get("b")
      requireFact(anchor, "Guard hold needs an exact already-started fixture home")
      const guard = await holdRegistry(this.homes, anchor.child, process.platform === "win32", 60_000)
      this.facts[`${step.as}.held.at`] = guard.heldAt
      this.#guards.set(step.as, guard)
      return
    }
    if (step.step === "store-release") {
      const guard = this.#guards.get(step.as)
      requireFact(guard, "No matching owned registry hold to release")
      if (this.caseID === "K-H-PASSIVE") {
        const attempt = this.calls.get("note")
        requireFact(attempt?.side === "a" && attempt.result.state === "completed" && this.metadata.note.delivery === "owed",
          "Expected the real pending first delivery result under the held guard")
        const wait = await waitForFirstNoSend(this.home("a"), outcomeItem(this.metadata, "note"), attempt.result)
        await writeNew(path.join(this.homes.run.privateDir, "passive-first-wait-probe.json"), {
          scope: "Live typed fixture read used only to release after the first counted pre-byte outcome; not verdict evidence", ...wait,
        })
      }
      const released = await guard.release()
      this.#guards.delete(step.as)
      this.facts[`${step.as}.released.at`] = released.releasedAt
      await writeNew(path.join(this.homes.run.privateDir, `registry-window-${step.as}.json`), released)
      return
    }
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
      case "stop": {
        // The accepted control has an actual B input to answer. Do not truncate that response on teardown.
        if (this.caseID === "K-FI-NH11 (i) control" && side === "b") await this.settle(side, prepared("b.h"))
        return this.stop(side)
      }
      case "session": {
        this.running(side)
        requireFact(!this.sessions.has(step.as), "Duplicate named planned session")
        this.sessions.set(step.as, { side, id: await session(home, this.#label()) })
        return
      }
      case "reply": return this.reply(side, step)
      case "prompt": {
        const responder = this.#pending(side, step.text)
        requireFact(responder, "An exact planned reply must precede the native prompt")
        const id = prepared(step.session)
        requireFact(!responder.recipient || responder.recipient === id, "The native prompt conflicts with its planned recipient")
        responder.recipient = id
        await prompt(home, id, step.text)
        return
      }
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
      case "arm": {
        const { cut, action, fire } = step.cut
        const { carrier } = this.running(side)
        const start = await carrier.arm({ name: cut, action, repeat: fire })
        this.#armCursors.set(`${side}:${cut}:${action}`, start)
        return
      }
      case "reached": {
        const { carrier } = this.running(side)
        const cut = await carrier.cut(step.cut, this.#armCursors.get(`${side}:${step.cut}:hold`) ?? 0, "hold")
        requireFact(cut.action === "hold" && !this.#held.has(side), "Expected exactly one reached hold for this proof")
        this.#held.set(side, cut)
        return
      }
      case "notice": {
        const item = outcomeItem(this.metadata, step.item)
        const id = prepared(step.session)
        if (this.#cancel?.expected.task === item && this.#cancel.caller === id) {
          requireFact(step.contains === "Cancel of", "The cancel's plan expects a different native notice")
          this.status[step.as] = await this.cancelNotice(step.within)
        } else {
           requireFact(step.item === "note" && step.contains === "was delivered to", "No exact native notice selector for this plan")
           const [notice] = await until(async () => {
             const candidates = await nativeNoticeCandidates(home, id, item, (text) => text.includes(step.contains))
             requireFact(candidates.length <= 1, "Duplicate native delivery notice")
             if (!candidates.length) return
             const matches = await nativeStoredNotices(home, id, item, this.passiveMatcher(item))
             requireFact(matches.length === 1 && matches[0].id === candidates[0].id,
               "Native delivery notice lacks the exact held-case text or stored-notice marker")
             return matches
          }, step.within, "native marked passive notice")
          this.status[step.as] = notice.text
        }
        return
      }
      case "n-off": {
        requireFact(side === listenerLossSide(this.caseID) && !Object.hasOwn(this.facts, step.as),
          "Only the named home's own issued listener may be closed once")
        const held = this.#held.get(side)
        if (this.caseID === "K-FI-NH11 (h)")
          requireFact(held?.name === "k.open.before-cut", "Expected A held immediately before its link cut")
        if (this.caseID === "K-FI-NH11 (i)")
          requireFact(held?.name === "k.decision.before-gate", "Expected B held at its actual receiver decision")
        if (this.caseID === "K-FI-NH11 (i) control")
          requireFact(!held && this.calls.get("t")?.result.state === "completed",
            "The receiver decision control must complete its native call before loss")
        const { carrier } = this.running(side)
        const opened = await carrier.cut("n.listener.after-open", 0, "observe")
        const closed = await carrier.closeListener(opened)
        if (this.caseID === "K-FI-NH11 (i)")
          requireFact(closed.openSessions > 0, "The held receiver decision had no owned accepted session to close")
        await writeNew(path.join(this.homes.run.privateDir, `listener-window-${step.as}.json`), { opened, held, ...closed })
        this.facts[step.as] = true
        return
      }
      case "notices": {
        requireFact(step.item === "note" && step.contains === "was delivered to", "No exact native stored-notice selector for this plan")
        const item = outcomeItem(this.metadata, step.item)
        this.facts[step.as] = (await nativeNoticeCandidates(home, prepared(step.session), item,
          (text) => text.includes(step.contains))).length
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

  async releaseInFlight() {
    const failures: string[] = []
    for (const [name, guard] of this.#guards) {
      try { await guard.release() } catch { failures.push(name) }
    }
    this.#guards.clear()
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
      const start = outcomeItem(this.metadata, "start")
      requireFact(a?.outbox.some((row) => row.id === start && row.kind === "start" && row.peer_session === this.#startRecipient),
        "Stopped A must name the same started B session that gave the native first reply")
    }
    if (plan.case === "K-H-SMOKE" || plan.case === "K-H-RETRY" || plan.case === "K-H-RETRY control") {
      const b = this.snapshots.b
      const queued = outcomeItem(this.metadata, "queued")
      const from = this.installed.a.service
      const to = this.installed.b.service
      const cancelled = b?.receipts.find((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" &&
        row.target === queued && row.peer_service === from && row.decision === "accepted")
      const sent = this.snapshots.a?.outbox.find((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" && row.task === queued &&
        row.peer_service === to && row.delivery === "accepted")
      requireFact(sent && cancelled?.result?.kind === "cancelled" &&
        object(cancelled.result.input).kind === "withdrawn-before-read" &&
        b?.peerRows.some((row) => row.id === queued && row.peer_service === from && row.state === "cancelled" && row.read_seq === null),
        "The exact native continuation must identify the accepted cancel and B's still-unread target")
      this.facts["cancel.attempts"] = sent.attempts
      this.facts["cancel.claimed.at"] = sent.last_attempt_at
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
    const unreleased = await driver.releaseInFlight()
    // Secondary diagnostic only; preserve the primary case failure and let Homes.close prove or report final teardown.
    await writeNew(path.join(driver.homes.run.privateDir, "tranche-progress.json"), {
      case: plan.case, completed, next: plan.steps[completed]?.step, status: driver.status, facts: driver.facts, unreleased,
    }).catch(() => undefined)
  }
}
