// CP-ocp-115: the service-loop heartbeat for C20(c)'s boot publication (CP-ocp-114 §14.13). Test-only; no imports and
// no effects until a carrier creates one. The owned carrier (`interlink-homes-child.ts`) runs the real service on this
// thread, so consecutive setImmediate callbacks here are that thread's event-loop iteration boundaries: the gap between
// two ticks is one loop turn, everything the service ran synchronously in that iteration plus this heartbeat's own
// tick. Ported from N-06 Form A's probe heartbeat (cp114-build worker-a scoped-tools/instruments.ts `Heartbeat`), on
// process.hrtime rather than performance.now, so its times share the cut stream's clock: a cut's `mono`
// (`fixtureClock`) is the same hrtime floored to milliseconds.
//
// Off the measured path except for its own timer: the measured starts run the unchanged carrier with one extra
// synchronous step per cut while the heartbeat runs (one hrtime read and one push, beside the cut's own IPC send).
// Nothing is sent until the heartbeat stops, after the window's end and its tail. Only the two controls add anything at
// the window: one setImmediate callback of their own, empty (no-op) or a synchronous block (known delay).

export const HEARTBEAT = {
  /** The cut that starts the heartbeat: the kept lease, before K's resume and N's publication, so ticks precede the window. */
  startAt: "n.lease.acquired",
  /** The window scored: N's publication hook through K's state publication (`network/transport.ts`, `peer/boot.ts`). */
  windowStart: "n.address.before-publish",
  windowEnd: "k.publish.after-state",
  /** Gaps shorter than this are counted, not kept: N-06's 0.25 ms. */
  keepUs: 250,
  /** Ticks continue this long after the window's end, so the turn holding that cut is closed by a later tick. */
  tailUs: 10_000,
  /** Never spin longer than this after the start cut: a start that never publishes stops here, its window uncovered. */
  capUs: 30_000_000,
  /** The known-delay control's synchronous block on this thread. */
  delayMs: 300,
} as const

export type HeartbeatControl = "no-op" | "known-delay"
export const heartbeatControls: readonly HeartbeatControl[] = ["no-op", "known-delay"]

/** A cut seen while the heartbeat ran: its stream sequence and name, and this clock's reading as it was sent. */
export type HeartbeatCut = { readonly sequence: number; readonly name: string; readonly us: number }

/** The control's own callback: scheduled at the window's start, then its begin and end on this clock. */
export type HeartbeatBlock = {
  readonly kind: HeartbeatControl
  readonly requestedMs: number
  scheduledUs: number | null
  beginUs: number | null
  endUs: number | null
}

/**
 * Microseconds are integers after `originNs` (process.hrtime.bigint at the start cut), floored. `gaps` are the kept
 * loop turns `[startUs, endUs]` in order; shorter ones are only counted in `small`. Every tick-to-tick interval is in
 * exactly one of the two, so `sumGapUs` is `lastUs - firstUs`.
 */
export type HeartbeatReport = {
  readonly type: "heartbeat"
  readonly clock: "process.hrtime.bigint; integer microseconds after originNs, floored"
  readonly originNs: string
  readonly startAt: string
  readonly windowStart: string
  readonly windowEnd: string
  readonly keepUs: number
  readonly tailUs: number
  readonly capUs: number
  readonly ticks: number
  readonly firstUs: number | null
  readonly lastUs: number | null
  readonly sumGapUs: number
  readonly gaps: readonly (readonly [number, number])[]
  readonly small: { readonly count: number; readonly sumUs: number; readonly maxUs: number }
  readonly cuts: readonly HeartbeatCut[]
  readonly stopped: "tail" | "cap"
  readonly control: HeartbeatBlock | null
}

/**
 * One heartbeat for one boot. `cut` is called with every cut event as the carrier sends it; the heartbeat starts at
 * `HEARTBEAT.startAt` and stops at the first tick `tailUs` after `windowEnd` (or `capUs`), then sends its report once.
 * `control` is called by the two controls only, just after the window's start cut.
 */
export function serviceHeartbeat(control: HeartbeatControl | undefined, send: (report: HeartbeatReport) => void) {
  let origin: bigint | undefined
  let ticks = 0
  let firstUs: number | null = null
  let lastUs: number | null = null
  let previous = 0
  let sumGapUs = 0
  const gaps: [number, number][] = []
  const small = { count: 0, sumUs: 0, maxUs: 0 }
  const cuts: HeartbeatCut[] = []
  let stopAt: number | undefined
  let done = false
  const block: HeartbeatBlock | null = control === undefined ? null
    : { kind: control, requestedMs: control === "known-delay" ? HEARTBEAT.delayMs : 0, scheduledUs: null, beginUs: null, endUs: null }
  const now = (origin_: bigint) => Number((process.hrtime.bigint() - origin_) / 1000n)

  const finish = (stopped: "tail" | "cap") => {
    done = true
    send({
      type: "heartbeat", clock: "process.hrtime.bigint; integer microseconds after originNs, floored",
      originNs: String(origin), startAt: HEARTBEAT.startAt, windowStart: HEARTBEAT.windowStart, windowEnd: HEARTBEAT.windowEnd,
      keepUs: HEARTBEAT.keepUs, tailUs: HEARTBEAT.tailUs, capUs: HEARTBEAT.capUs,
      ticks, firstUs, lastUs, sumGapUs, gaps, small, cuts, stopped, control: block,
    })
  }
  const tick = () => {
    const us = now(origin!)
    if (ticks === 0) firstUs = us
    else {
      const wall = us - previous
      sumGapUs += wall
      if (wall >= HEARTBEAT.keepUs) gaps.push([previous, us])
      else {
        small.count++
        small.sumUs += wall
        if (wall > small.maxUs) small.maxUs = wall
      }
    }
    ticks++
    previous = us
    lastUs = us
    if (stopAt !== undefined && us >= stopAt) return finish("tail")
    if (us >= HEARTBEAT.capUs) return finish("cap")
    setImmediate(tick)
  }
  return {
    cut(event: { readonly name: string; readonly sequence: number }) {
      if (done) return
      if (origin === undefined) {
        if (event.name !== HEARTBEAT.startAt) return
        origin = process.hrtime.bigint()
        setImmediate(tick)
      }
      const us = now(origin)
      cuts.push({ sequence: event.sequence, name: event.name, us })
      if (event.name === HEARTBEAT.windowEnd && stopAt === undefined) stopAt = us + HEARTBEAT.tailUs
    },
    /**
     * The controls' one callback, scheduled once at the window's start: a turn of its own, empty or a synchronous block.
     * The carrier's publication hook awaits it, so the block lies inside the window whatever the Worker's timing.
     */
    control(): Promise<void> {
      if (!block || origin === undefined || done || block.scheduledUs !== null) return Promise.resolve()
      const from = origin
      block.scheduledUs = now(from)
      return new Promise<void>((resolve) =>
        setImmediate(() => {
          block.beginUs = now(from)
          if (block.requestedMs > 0) {
            const end = process.hrtime.bigint() + BigInt(block.requestedMs) * 1_000_000n
            while (process.hrtime.bigint() < end) {
              /* the known delay: a synchronous block on this thread */
            }
          }
          block.endUs = now(from)
          resolve()
        }),
      )
    },
  }
}
