import { expect } from "bun:test"
import { Effect } from "effect"
import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { call, configuration, disabled, enabled, location, metadata, party, ref, withDir } from "./harness"

enabled.live(
  "B5 reads every open task, normalizes a child, and keeps frozen callers distinct from current recipients",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        const c = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const child = yield* sessions.create({ parentID: a.session.id, agent: a.session.agent })
        const delivered = yield* call(b, "interlink", { sessionID: a.session.id, kind: "task", prompt: "incoming" })
        const incoming = metadata(delivered)
        expect(typeof delivered.metadata?.recipientLabel).toBe("string")
        expect(delivered.metadata?.title).toBe(`Interlink task → ${delivered.metadata?.recipientLabel}`)
        for (let index = 0; index < 21; index++)
          yield* call(a, "interlink", { sessionID: b.session.id, kind: "task", prompt: `work ${index}` })
        yield* call(a, "interlink", { sessionID: c.session.id, kind: "message", prompt: "message only" })
        const bus = yield* Bus.Service
        yield* bus.publish(SessionEvent.ModelSelected, { sessionID: b.session.id, model: ref("test/child") })
        const view = yield* InterlinkWindow.read(child.id)
        expect(view.root).toBe(a.session.id)
        expect(view.tasks).toHaveLength(22)
        expect(view.counts[a.session.id]?.open).toBe(1)
        expect(view.counts[b.session.id]?.open).toBe(21)
        expect(view.counts[c.session.id]).toBeUndefined()
        const held = view.tasks.find((task) => task.id === incoming.id)!
        expect(held.other?.identity?.scope).toBe("attempt")
        expect(held.other?.identity?.served).toMatchObject({
          state: "known",
          model: { providerID: "test", id: "parent" },
        })
        const sent = view.tasks.find((task) => task.sender === a.session.id)!
        expect(sent.other?.identity?.scope).toBe("selection")
        expect(sent.other?.identity?.selectedModel?.id).toBe(ref("test/child").id)
        expect(view.tasks.every((task) => task.age >= 0 && task.state === "open")).toBe(true)
        expect(extract(view)).not.toContain("message only")
      }),
    ),
)

enabled.live("B5 uses the root's Location switch, returns empty while cold, and never boots it", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const where = yield* location(dir)
      const a = yield* party(where, "principal")
      const b = yield* party(where, "principal")
      yield* call(a, "interlink", { sessionID: b.session.id, kind: "task", prompt: "open" })
      expect((yield* InterlinkWindow.read(a.session.id)).tasks).toHaveLength(1)
      const locations = yield* LocationServiceMap.Service
      yield* locations.invalidate(where)
      const interlink = yield* AcfInterlink.Service
      expect(yield* interlink.live(a.session)).toBe(false)
      expect(yield* InterlinkWindow.read(a.session.id)).toEqual({ root: a.session.id, counts: {}, tasks: [] })
      expect(yield* interlink.live(a.session)).toBe(false)
    }),
  ),
)

disabled.live("B5's disabled route is empty and an unknown ID retains the native not-found error", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const a = yield* party(yield* location(dir), "principal")
      expect(yield* InterlinkWindow.read(a.session.id)).toEqual({ root: a.session.id, counts: {}, tasks: [] })
      const missing = yield* InterlinkWindow.read(Session.ID.create()).pipe(Effect.flip)
      expect(missing._tag).toBe("Session.NotFoundError")
    }),
  ),
)

enabled.live(
  "B5 reads the viewed root's switch, not the caller's current Location; a populated service stays empty for an off root",
  () =>
    withDir((dir) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(dir), "principal")
          const b = yield* party(yield* location(dir), "principal")
          yield* call(a, "interlink", { sessionID: b.session.id, kind: "task", prompt: "on work" })
          const off = yield* party(
            yield* location(other, { ...configuration, experimental: { interlink: { enabled: false } } }),
            "principal",
          )
          expect((yield* InterlinkWindow.read(a.session.id).pipe(Effect.provide(off.scoped))).tasks).toHaveLength(1)
          expect(yield* InterlinkWindow.read(off.session.id).pipe(Effect.provide(a.scoped))).toEqual({
            root: off.session.id,
            counts: {},
            tasks: [],
          })
        }),
      ),
    ),
)

const extract = (value: unknown) => JSON.stringify(value)
