import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { interlinkSessions } from "@opencode/client/solid"
import { Schema } from "effect"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useClient } from "./client"
import { useData } from "./data"
import { interlinkOn } from "../util/interlink"

/** Window-local metadata, not a full Session.Info cache or another lease on the footer's open-task view. */
export function useInterlinkContacts(root: () => string, opened: () => boolean) {
  const data = useData()
  const client = useClient()
  const [members, setMembers] = createSignal<readonly AcfInterlinkView.Contact[]>([])
  const [headers, setHeaders] = createSignal<ReadonlyMap<string, AcfInterlinkView.ContactHeader>>(new Map())
  const [missing, setMissing] = createSignal<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = createSignal(false)
  const [problem, setProblem] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [ready, setReady] = createSignal<string>()
  const state = {
    root: undefined as string | undefined,
    epoch: 0,
    revision: 0,
    pending: new Set<string>(),
    failed: new Set<string>(),
  }
  const scope = createMemo(() => {
    if (!opened()) return
    const id = root()
    const session = data.session.get(id)
    return session && interlinkOn(data.location.config.list(session.location)) === true ? id : undefined
  })
  const current = (id: string, epoch: number) => scope() === id && state.epoch === epoch
  const refresh = () => {
    const id = scope()
    if (!id) return
    const epoch = state.epoch
    const revision = ++state.revision
    state.failed.clear()
    setFailed(false)
    setLoading(true)
    setProblem(false)
    void client.api.experimental.interlink
      .contacts({ sessionID: id })
      .then((value) => {
        if (!current(id, epoch) || revision !== state.revision) return
        setMembers(Schema.decodeUnknownSync(AcfInterlinkView.Contacts)(value).contacts)
      })
      .catch(() => {
        if (current(id, epoch) && revision === state.revision) setProblem(true)
      })
      .finally(() => {
        if (current(id, epoch) && revision === state.revision) setLoading(false)
      })
  }
  const ensure = (ids: readonly string[]) => {
    const id = scope()
    if (!id || ready() !== id) return
    const epoch = state.epoch
    const wanted = [...new Set(ids)].filter(
      (item) =>
        !data.session.get(item) &&
        !headers().has(item) &&
        !missing().has(item) &&
        !state.pending.has(item) &&
        !state.failed.has(item),
    )
    wanted.forEach((item) => state.pending.add(item))
    // A bounded URL and one primary-key projection per batch; inactive callers request only their explicit page.
    for (const batch of Array.from({ length: Math.ceil(wanted.length / 100) }, (_, index) =>
      wanted.slice(index * 100, (index + 1) * 100),
    )) {
      void client.api.experimental.interlink
        .headers({ sessionID: id, ids: batch })
        .then((value) => {
          if (!current(id, epoch)) return
          const result = Schema.decodeUnknownSync(AcfInterlinkView.ContactHeaders)(value)
          const next = new Map(headers())
          const absent = new Set(missing())
          const found = new Set<string>()
          for (const header of result.headers) {
            next.set(header.sessionID, header)
            found.add(header.sessionID)
          }
          for (const item of batch) if (!found.has(item)) absent.add(item)
          setHeaders(next)
          setMissing(absent)
        })
        .catch(() => {
          if (!current(id, epoch)) return
          batch.forEach((item) => state.failed.add(item))
          setFailed(true)
        })
        .finally(() => {
          if (current(id, epoch)) batch.forEach((item) => state.pending.delete(item))
        })
    }
  }
  createEffect(() => {
    const id = scope()
    if (!id) return
    if (state.root !== id) {
      state.root = id
      setMembers([])
      setHeaders(new Map<string, AcfInterlinkView.ContactHeader>())
      setMissing(new Set<string>())
    }
    state.epoch++
    // Downstream effects can request headers as scope changes, before this effect initializes its generation.
    setReady(id)
    untrack(refresh)
    const stop = client.event.listen((event) => {
      const value = event.details
      if (value.type === "server.connected") return refresh()
      if (value.type === "session.deleted") {
        setMissing((before) => new Set([...before, value.data.sessionID]))
        return
      }
      // Inbox enqueue precedes journal settlement. The committed tool receipt is the authoritative new-contact hint.
      if (value.type !== "session.tool.success") return
      const ids = interlinkSessions(value)
      if (!ids.includes(id)) return
      const known = new Set<string>(members().map((item) => item.sessionID))
      if (ids.some((other) => other !== id && !known.has(other) && data.session.root(other) !== id)) refresh()
    })
    onCleanup(() => {
      setReady(undefined)
      state.epoch++
      state.pending.clear()
      state.failed.clear()
      stop()
    })
  })
  return {
    members: () => (scope() ? members().filter((item) => !missing().has(item.sessionID)) : []),
    header: (id: string) => (scope() ? headers().get(id) : undefined),
    missing: (id: string) => missing().has(id),
    enabled: () => scope() !== undefined,
    loading: () => scope() !== undefined && loading(),
    problem: () => scope() !== undefined && problem(),
    failed: () => scope() !== undefined && failed(),
    ensure,
  }
}
