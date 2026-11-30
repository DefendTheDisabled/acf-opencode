// Loads an older page while the reader pages up. The transcript's scroll anchoring (util/scroll-anchor.ts), or bottom
// following when the reader is at the end, keeps the reader's place as each page lays out, so only the reader's own
// page movement, deferred until the page is in, is applied here.
export function createHistoryPrepend(input: {
  sessionID: () => string
  more: (sessionID: string) => boolean
  loadMore: (sessionID: string) => Promise<void>
  afterLayout: (continuation: () => void) => void
  active: (sessionID: string) => boolean
  scrollBy: (amount: number) => void
  // ACF: a failed page was dropped silently, so a reader paging up through a slow or restarting service saw nothing
  // happen. The next page-up still retries; this only says so.
  onError?: (error: unknown) => void
}) {
  let pending: { scrollBy: number; continuation?: () => void; after?: () => void } | undefined

  return Object.assign(
    (scrollBy = 0, continuation?: () => void) => {
      const sessionID = input.sessionID()
      if (pending) {
        if (continuation || (!pending.scrollBy && scrollBy)) {
          pending.scrollBy = scrollBy
          pending.continuation = continuation
          return true
        }
        return false
      }
      if (!input.more(sessionID)) return false
      const current = { scrollBy, continuation }
      pending = current
      void input.loadMore(sessionID).then(
        () =>
          input.afterLayout(() => {
            if (pending !== current) return
            const after = pending.after
            pending = undefined
            if (!input.active(sessionID)) return
            input.scrollBy(current.scrollBy)
            current.continuation?.()
            after?.()
          }),
        (error) => {
          if (pending !== current) return
          const after = pending.after
          pending = undefined
          if (!input.active(sessionID)) return
          input.onError?.(error)
          after?.()
        },
      )
      return true
    },
    {
      cancel() {
        if (!pending) return
        pending.continuation = undefined
        pending.after = undefined
      },
      /** A jump (End, a message) replaces the deferred page movement and its continuation. */
      supersede() {
        if (!pending) return
        pending.scrollBy = 0
        pending.continuation = undefined
      },
      after(continuation: () => void) {
        if (!pending) return continuation()
        // A jump supersedes deferred scrolling, but must wait until the prepended page is laid out.
        pending.scrollBy = 0
        pending.after = continuation
      },
    },
  )
}
