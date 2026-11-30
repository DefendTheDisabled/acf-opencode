// ACF: CP-ocp-115. Component calibration of the harness action, not a K verdict or a two-home H run.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { issuedLoopbackPort, listenerLoss } from "../../../../../cli/script/interlink-homes-controls"
import { tmpdir } from "../../../fixture/tmpdir"
import { frozenMessage, homes, observation, open, pair, run, until } from "../network/transport.fixtures"

test("owned listener loss closes a real in-flight peer session once, not its sibling", async () => {
  await using root = await tmpdir("fixture-listener-loss-")
  const events: Parameters<Parameters<typeof listenerLoss>[0]>[0][] = []
  const target = listenerLoss((event) => events.push(event))
  let issued: number | undefined
  const fixture = await homes(root.path, {
    b: { controls: { afterOpen: (server) => {
      issued = issuedLoopbackPort(server)
      target.capture(server, 29)
    } } },
  })
  const release = Promise.withResolvers<void>()
  let sent: ReturnType<typeof run> | undefined
  try {
    expect(await open(fixture.a)).toEqual({ type: "open" })
    expect(await open(fixture.b)).toEqual({ type: "open" })
    expect(issued).toBeGreaterThan(0)
    fixture.b.behaviour.receive = () =>
      Effect.promise(() => release.promise).pipe(Effect.as(observation(fixture.b.material.serviceID)))
    sent = run(fixture.a.transport.deliver(fixture.f.context, fixture.b.material.serviceID,
      frozenMessage(fixture, fixture.a.material, fixture.b.material), pair(fixture), "1"))
    await until(() => fixture.b.received.length === 1)
    expect(target.close(28)).toBe(false)
    expect(fixture.b.transport.dispatchState()).toEqual({ type: "open" })
    expect(events).toEqual([])
    expect(target.close(29)).toBe(true)
    expect(target.close(29)).toBe(false)
    await until(() => events.some((event) => event.type === "listener-closed"))
    const [requested, closed] = events
    expect(events.map((event) => event.type)).toEqual(["listener-close-requested", "listener-closed"])
    expect(requested?.openSessions).toBeGreaterThan(0)
    expect(closed).toMatchObject({ sequence: 29, openSessions: requested?.openSessions })
    expect(fixture.a.transport.dispatchState()).toEqual({ type: "open" })
    expect(fixture.b.transport.dispatchState()).toMatchObject({ type: "off", failure: { cause: "listener" } })
    expect(fixture.b.events.filter((event) => event.type === "dispatch-off")).toHaveLength(1)
    // Closed wire is not a deferred reply. B's deliberately held receiver has not returned anything yet.
    expect(await sent).toMatchObject({ type: "unknown" })
  } finally {
    release.resolve()
    await sent?.catch(() => undefined)
    await fixture.close()
  }
}, 20_000)
