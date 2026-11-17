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
  const indexed = createMemo(() => new Map(members().map((item) => [item.sessionID as string, item])))
  // Only a native deletion event suppresses an open-task counterpart. A passive gated-empty read is not deletion.
  const [deleted, setDeleted] = createSignal<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = createSignal(false)
  const [problem, setProblem] = createSignal(false)
  const state = {
    root: undefined as string | undefined,
    epoch: 0,
    revision: 0,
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
  createEffect(() => {
    const id = scope()
    if (!id) return
    if (state.root !== id) {
      state.root = id
      setMembers([])
      setDeleted(new Set<string>())
    }
    state.epoch++
    untrack(refresh)
    const stop = client.event.listen((event) => {
      const value = event.details
      if (value.type === "server.connected") return refresh()
      if (value.type === "session.deleted") {
        setDeleted((before) => new Set([...before, value.data.sessionID]))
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
      state.epoch++
      stop()
    })
  })
  return {
    members: () => (scope() ? members().filter((item) => !deleted().has(item.sessionID)) : []),
    header: (id: string) => (scope() && !deleted().has(id) ? indexed().get(id) : undefined),
    deleted: (id: string) => deleted().has(id),
    enabled: () => scope() !== undefined,
    loading: () => scope() !== undefined && loading(),
    problem: () => scope() !== undefined && problem(),
  }
}
