import { createEffect, createMemo, onCleanup } from "solid-js"
import { useData } from "./data"
import { interlinkOn } from "../util/interlink"

/** B5's family view: shared client cache, existing Location configuration, no poller or project activation. */
export function useInterlinkView(sessionID: () => string | undefined) {
  const data = useData()
  const root = createMemo(() => {
    const id = sessionID()
    return id ? (data.session.root(id) ?? id) : undefined
  })
  const enabled = createMemo(() => {
    const id = root()
    const session = id ? data.session.get(id) : undefined
    return session && interlinkOn(data.location.config.list(session.location)) === true ? id : undefined
  })
  createEffect(() => {
    const id = enabled()
    if (!id) return
    onCleanup(data.session.interlink.watch(id))
    void data.session.interlink.sync(id).catch(() => undefined)
  })
  return () => {
    const id = enabled()
    return id ? data.session.interlink.get(id) : undefined
  }
}

/** Foreign asks use the same metadata-only route; children never inherit their root's held-task context. */
export function useInterlinkAsks(sessionIDs: () => readonly string[], enabled: () => boolean) {
  const data = useData()
  createEffect(() => {
    if (!enabled()) return
    for (const id of new Set(sessionIDs())) {
      const session = data.session.get(id)
      if (!session || session.parentID) continue
      onCleanup(data.session.interlink.watch(id))
      void data.session.interlink.sync(id).catch(() => undefined)
    }
  })
  return (id: string) => (enabled() && !data.session.get(id)?.parentID ? data.session.interlink.get(id) : undefined)
}
