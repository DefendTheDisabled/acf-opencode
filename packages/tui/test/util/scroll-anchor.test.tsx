/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import { createSignal, For, Index, Show } from "solid-js"
import type { ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { anchorScroll } from "../../src/util/scroll-anchor"

// Ported from v1's tests (acf-main 59a3033282, packages/tui/test/util/scroll-anchor.test.tsx), with v2's additions:
// holding at the bottom while following is off, the near-end cases, pausing under another owner's anchor (opentui 0.8).

let testSetup: Awaited<ReturnType<typeof testRender>> | undefined

afterEach(() => {
  testSetup?.renderer.destroy()
  testSetup = undefined
})

const VIEWPORT = 5

/** A bottom-sticky transcript of labelled rows whose heights can change, like live subagent cards. */
async function mount(heights: number[], options: { anchored?: boolean; paused?: () => boolean } = {}) {
  const [rows, setRows] = createSignal(heights)
  const state: { scroll?: ScrollBoxRenderable; anchor?: ReturnType<typeof anchorScroll> } = {}
  function Transcript() {
    return (
      <scrollbox
        ref={(r: ScrollBoxRenderable) => {
          state.scroll = r
          if (options.anchored === false) return
          state.anchor = anchorScroll(r, { paused: options.paused })
        }}
        stickyScroll={true}
        stickyStart="bottom"
        height={VIEWPORT}
        width={40}
      >
        <Index each={rows()}>
          {(height, index) => (
            <box height={height()} flexShrink={0}>
              <text>row {index}</text>
            </box>
          )}
        </Index>
      </scrollbox>
    )
  }
  testSetup = await testRender(() => <Transcript />, { width: 40, height: VIEWPORT })
  await settle()
  return {
    scroll: state.scroll!,
    anchor: state.anchor,
    resize(index: number, height: number) {
      setRows((current) => current.map((value, at) => (at === index ? height : value)))
    },
  }
}

async function settle() {
  await testSetup!.renderOnce()
  await testSetup!.renderOnce()
}

/** One frame only: a correction that waited for a later frame would show the shifted view here. */
async function frame() {
  await testSetup!.renderOnce()
  return view()
}

/** The transcript text, without the scrollbar column: its thumb legitimately moves when the content height changes. */
function view() {
  return testSetup!
    .captureCharFrame()
    .split("\n")
    .map((line) => line.slice(0, 36).trimEnd())
    .join("\n")
    .trimEnd()
}

const rows = (count: number, height = 1) => Array.from({ length: count }, () => height)

describe("TUI scroll anchoring", () => {
  test("a row above the viewport growing does not move the view", async () => {
    const t = await mount(rows(20))
    t.scroll.scrollTo(10)
    const before = await frame()
    expect(before.split("\n")[0]).toBe("row 10")

    t.resize(3, 4)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(13)
  })

  test("a row above the viewport shrinking does not move the view", async () => {
    const t = await mount([...rows(3), 4, ...rows(16)])
    t.scroll.scrollTo(13)
    const before = await frame()
    expect(before.split("\n")[0]).toBe("row 10")

    t.resize(3, 1)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(10)
  })

  test("repeated changes above keep the view through every frame", async () => {
    const t = await mount(rows(30))
    t.scroll.scrollTo(15)
    const before = await frame()
    for (const height of [2, 3, 1, 4, 2, 1]) {
      t.resize(4, height)
      t.resize(8, 5 - height)
      expect(await frame()).toBe(before)
    }
  })

  test("a row below the viewport changing leaves the scroll position alone", async () => {
    const t = await mount(rows(20))
    t.scroll.scrollTo(5)
    const before = await frame()

    t.resize(15, 4)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(5)
  })

  test("content height unchanged: one row above grows while one below shrinks", async () => {
    const t = await mount([...rows(10), 3, ...rows(9)])
    t.scroll.scrollTo(4)
    const before = await frame()
    expect(before.split("\n")[0]).toBe("row 4")

    t.resize(1, 3)
    t.resize(10, 1)
    expect(t.scroll.scrollHeight).toBe(22)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(6)
  })

  test("a correction past the old scroll range near the bottom is not clamped", async () => {
    const t = await mount(rows(20))
    const max = t.scroll.scrollHeight - t.scroll.viewport.height
    t.scroll.scrollTo(max - 2)
    const before = await frame()

    t.resize(2, 6)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(max + 3)
  })

  test("a row above shrinking near the bottom does not drag the reader to the tail", async () => {
    const t = await mount([...rows(3), 4, ...rows(16)])
    const max = t.scroll.scrollHeight - t.scroll.viewport.height
    t.scroll.scrollTo(max - 2)
    const before = await frame()

    t.resize(3, 1)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(max - 5)
  })

  test("one row above the end: a shrink above keeps the place instead of snapping to the end", async () => {
    // opentui re-engages bottom following when the range update leaves the position within one row of the new end.
    const t = await mount([...rows(3), 4, ...rows(16)])
    const max = t.scroll.scrollHeight - t.scroll.viewport.height
    t.scroll.scrollTo(max - 1)
    const before = await frame()

    t.resize(3, 1)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(max - 4)
    // Left in manual mode: new output at the end does not pull the reader down.
    t.resize(19, 3)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(max - 4)
  })

  for (const anchored of [false, true]) {
    test(`one row above the end: a change only below keeps upstream's behaviour (anchored ${anchored})`, async () => {
      // opentui 0.8 sticks only at the end itself or in a range of at most one row; 0.6.8 also re-engaged within one
      // row of the new end. Either way the anchored transcript leaves a change below to upstream.
      const t = await mount([...rows(19), 3], { anchored })
      const max = t.scroll.scrollHeight - t.scroll.viewport.height
      t.scroll.scrollTo(max - 2)
      await frame()

      // The last row shrinks by one: the position is now one row above the new end, and nothing above it moved.
      t.resize(19, 2)
      await frame()
      expect(t.scroll.scrollTop).toBe(t.scroll.scrollHeight - VIEWPORT - 1)
    })
  }

  test("at the bottom the transcript keeps following instead of anchoring", async () => {
    const t = await mount(rows(20))
    expect(t.scroll.scrollTop).toBe(t.scroll.scrollHeight - VIEWPORT)

    t.resize(3, 4)
    await frame()
    expect(t.scroll.scrollTop).toBe(t.scroll.scrollHeight - VIEWPORT)
    expect(view().split("\n").at(-1)).toBe("row 19")

    // New output at the end, like a streaming answer: the view follows it (row 19 moves up three rows).
    t.resize(19, 4)
    await frame()
    expect(t.scroll.scrollTop).toBe(t.scroll.scrollHeight - VIEWPORT)
    expect(view().split("\n").at(-1)).toBe("row 19")
    expect(view().split("\n").length).toBe(2)
  })

  test("at the bottom with following turned off, the place is held", async () => {
    // The transcript route turns following off itself (paging, message navigation) and then asks for a fresh anchor.
    const t = await mount(rows(20))
    t.scroll.stickyScroll = false
    t.anchor!.reselect()
    const before = await frame()

    t.resize(3, 4)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(18)
  })

  for (const shift of [2, 4]) {
    test(`a correction reaching the bottom does not later pull the view away from End (shift ${shift})`, async () => {
      const t = await mount([...rows(18), 6, 1])
      const max = t.scroll.scrollHeight - VIEWPORT
      t.scroll.scrollTo(max - 2)
      await frame()

      // Balanced change moving row 18, the anchor, down: the view lands on the end (shift 2) or stops there (shift 4).
      t.resize(1, 1 + shift)
      t.resize(18, 6 - shift)
      await frame()
      expect(t.scroll.scrollTop).toBe(max)
      // End while already there moves nothing, so no scroll event marks it.
      t.scroll.scrollTo(t.scroll.scrollHeight)
      await frame()

      t.resize(1, 1)
      t.resize(18, 6)
      await frame()
      expect(t.scroll.scrollTop).toBe(max)
    })
  }

  test("the reader's own scroll re-selects the anchor rather than being undone", async () => {
    const t = await mount(rows(30))
    t.scroll.scrollTo(10)
    await frame()
    t.scroll.scrollBy(-4)
    const before = await frame()
    expect(before.split("\n")[0]).toBe("row 6")

    t.resize(2, 3)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(8)
  })

  test("a scroll made together with a layout change keeps its target", async () => {
    const t = await mount(rows(30))
    t.scroll.scrollTo(20)
    await frame()

    t.scroll.scrollTo(10)
    t.resize(25, 3)
    expect((await frame()).split("\n")[0]).toBe("row 10")
    expect(t.scroll.scrollTop).toBe(10)
  })

  test("a scroll made together with a layout change above the view keeps its target row", async () => {
    const t = await mount(rows(30))
    t.scroll.scrollTo(20)
    await frame()

    t.scroll.scrollTo(10)
    t.resize(5, 3)
    expect((await frame()).split("\n")[0]).toBe("row 10")
    expect(t.scroll.scrollTop).toBe(12)
  })

  test("a scroll during a layout pass with no content resize re-selects the anchor at the end of the turn", async () => {
    const heights = rows(30)
    heights[25] = 2
    const t = await mount(heights)
    t.scroll.scrollTo(10)
    await frame()
    // Another owner scrolls inside the pass, after the anchor's own hook; the total height does not change.
    const root = testSetup!.renderer.root
    const scroll = () => {
      root.off("layout-changed", scroll)
      t.scroll.scrollTop = 15
    }
    root.on("layout-changed", scroll)
    t.resize(25, 1)
    t.resize(26, 2)
    expect((await frame()).split("\n")[0]).toBe("row 15")

    t.resize(3, 3)
    expect((await frame()).split("\n")[0]).toBe("row 15")
    expect(t.scroll.scrollTop).toBe(17)
  })

  test("released in the middle of a pass, it corrects nothing afterwards", async () => {
    const t = await mount(rows(20))
    t.scroll.scrollTo(10)
    const before = await frame()
    const root = testSetup!.renderer.root
    const release = () => {
      root.off("layout-changed", release)
      t.anchor!.release()
    }
    root.on("layout-changed", release)
    t.resize(3, 4)
    // The pass's own hook ran before the release.
    expect(await frame()).toBe(before)

    t.resize(4, 3)
    expect(await frame()).not.toBe(before)
  })

  test("following turned off without a scroll holds nothing until the anchor is picked (control)", async () => {
    const t = await mount(rows(20))
    t.scroll.stickyScroll = false
    const before = await frame()
    t.resize(3, 4)
    expect(await frame()).not.toBe(before)
  })

  test("following turned off without a scroll, then picked, holds the view", async () => {
    const t = await mount(rows(20))
    t.scroll.stickyScroll = false
    t.anchor!.reselect()
    const before = await frame()
    t.resize(3, 4)
    expect(await frame()).toBe(before)
  })

  test("while paused another owner keeps the position; afterwards the anchor is picked again", async () => {
    const [paused, setPaused] = createSignal(false)
    const t = await mount(rows(20), { paused })
    t.scroll.scrollTo(10)
    await frame()

    // Like a toggled disclosure: the other owner holds row 12, two rows below the reader's row 10.
    setPaused(true)
    const other = t.scroll.anchor(t.scroll.getChildren()[12]!)
    t.anchor!.reselect()
    t.resize(11, 3)
    await frame()
    // Row 12 kept its place, so the growth between the two rows moved the view; holding row 10 would have kept 10.
    expect(t.scroll.scrollTop).toBe(12)

    other()
    setPaused(false)
    t.anchor!.reselect()
    const before = await frame()
    t.resize(4, 3)
    expect(await frame()).toBe(before)
    expect(t.scroll.scrollTop).toBe(14)
  })

  test("releasing a superseded anchor leaves the newer owner's hold in place", async () => {
    const t = await mount(rows(20))
    t.scroll.scrollTo(10)
    await frame()

    t.scroll.anchor(t.scroll.getChildren()[12]!)
    t.anchor!.release()
    t.resize(11, 3)
    await frame()
    expect(t.scroll.scrollTop).toBe(12)
  })

  test("without anchoring the same change moves the view (control)", async () => {
    const t = await mount(rows(20), { anchored: false })
    t.scroll.scrollTo(10)
    const before = await frame()

    t.resize(3, 4)
    expect(await frame()).not.toBe(before)
  })

  test("release stops compensating", async () => {
    const t = await mount(rows(20))
    t.scroll.scrollTo(10)
    const before = await frame()
    t.anchor!.release()

    t.resize(3, 4)
    expect(await frame()).not.toBe(before)
  })
})

/** The session transcript's shape: a leading one-row spacer, then one row per loaded message. */
async function mountMessages(count: number) {
  const [items, setItems] = createSignal(Array.from({ length: count }, (_, id) => ({ id })))
  const state: { scroll?: ScrollBoxRenderable } = {}
  function Fixture() {
    return (
      <scrollbox
        ref={(r: ScrollBoxRenderable) => {
          state.scroll = r
          anchorScroll(r)
        }}
        stickyScroll={true}
        stickyStart="bottom"
        height={VIEWPORT}
        width={40}
      >
        <box height={1} />
        <For each={items()}>
          {(item) => (
            <box flexShrink={0}>
              <text>message {item.id}</text>
            </box>
          )}
        </For>
      </scrollbox>
    )
  }
  testSetup = await testRender(() => <Fixture />, { width: 40, height: VIEWPORT })
  await settle()
  return {
    scroll: state.scroll!,
    older: (count: number) =>
      setItems((current) => [...Array.from({ length: count }, (_, at) => ({ id: 100 + at })), ...current]),
    evict: (count: number) => setItems((current) => current.slice(count)),
  }
}

describe("TUI scroll anchoring when rows come and go above", () => {
  test("rows added and evicted above the viewport do not move the view", async () => {
    const t = await mountMessages(30)
    t.scroll.scrollTo(13)
    const before = await frame()
    expect(before.split("\n")[0]).toBe("message 12")

    t.older(6)
    expect(await frame()).toBe(before)
    t.evict(9)
    expect(await frame()).toBe(before)
  })

  test("history loading in while the view is at the very top keeps the first message in place", async () => {
    const t = await mountMessages(30)
    t.scroll.scrollTo(0)
    const before = (await frame()).split("\n")
    expect(before.slice(0, 2)).toEqual(["", "message 0"])

    t.older(6)
    const after = (await frame()).split("\n")
    expect(t.scroll.scrollTop).toBe(6)
    // The spacer row scrolls out above; the messages being read stay where they were.
    expect(after.slice(1)).toEqual(before.slice(1))
  })
})

describe("TUI scroll anchoring of separator rows", () => {
  test("a titled separator at the top stays put when a row is inserted just below it", async () => {
    const [extra, setExtra] = createSignal(false)
    const state: { scroll?: ScrollBoxRenderable } = {}
    function Fixture() {
      return (
        <scrollbox
          ref={(r: ScrollBoxRenderable) => {
            state.scroll = r
            anchorScroll(r)
          }}
          stickyScroll={true}
          stickyStart="bottom"
          height={VIEWPORT}
          width={40}
        >
          <Index each={rows(10)}>{(_, index) => <text>row {index}</text>}</Index>
          {/* Like the transcript's Compaction separator: a childless box drawn by its own border and title. */}
          <box border={["top"]} title=" Compaction " titleAlignment="center" />
          <Show when={extra()}>
            <box flexShrink={0}>
              <text>inserted</text>
            </box>
          </Show>
          <Index each={rows(20)}>{(_, index) => <text>row {10 + index}</text>}</Index>
        </scrollbox>
      )
    }
    testSetup = await testRender(() => <Fixture />, { width: 40, height: VIEWPORT })
    await settle()
    state.scroll!.scrollTo(10)
    const before = (await frame()).split("\n")
    expect(before[0]).toContain("Compaction")

    setExtra(true)
    const after = (await frame()).split("\n")
    expect(state.scroll!.scrollTop).toBe(10)
    expect(after.slice(0, 3)).toEqual([before[0], "inserted", before[1]])
  })
})

describe("TUI scroll anchoring when the anchored row is replaced or hidden", () => {
  for (const change of ["replaced", "hidden"] as const) {
    test(`the enclosing message holds when its innermost row is ${change}`, async () => {
      const [older, setOlder] = createSignal<number[]>([])
      const [flag, setFlag] = createSignal(false)
      const [head, setHead] = createSignal("head")
      const state: { scroll?: ScrollBoxRenderable } = {}
      function Fixture() {
        return (
          <scrollbox
            ref={(r: ScrollBoxRenderable) => {
              state.scroll = r
              anchorScroll(r)
            }}
            stickyScroll={true}
            stickyStart="bottom"
            height={VIEWPORT}
            width={40}
          >
            <For each={older()}>
              {(id) => (
                <box flexShrink={0}>
                  <text>older {id}</text>
                </box>
              )}
            </For>
            <box flexShrink={0}>
              <text>earlier</text>
            </box>
            <box flexShrink={0}>
              <text>{head()}</text>
              {change === "replaced" ? (
                <Show when={flag()} fallback={<text>status a</text>}>
                  <text>status b</text>
                </Show>
              ) : (
                <text visible={!flag()}>status a</text>
              )}
              <Index each={rows(12)}>{(_, index) => <text>line {index}</text>}</Index>
            </box>
            <box flexShrink={0}>
              <text>latest</text>
            </box>
          </scrollbox>
        )
      }
      testSetup = await testRender(() => <Fixture />, { width: 40, height: VIEWPORT })
      await settle()
      const scroll = state.scroll!
      // The status row is the top row; the message it sits in starts one row above.
      scroll.scrollTo(2)
      const before = (await frame()).split("\n")
      expect(before[0]).toBe("status a")

      // Older history arrives above in the same update that replaces or hides the status row.
      setOlder([1, 2, 3, 4, 5, 6])
      setFlag(true)
      const after = (await frame()).split("\n")
      expect(scroll.scrollTop).toBe(8)
      expect(after[0]).toBe(change === "replaced" ? "status b" : "line 0")
      expect(after.slice(1, 4)).toEqual(change === "replaced" ? before.slice(1, 4) : before.slice(2, 5))

      // The anchor is chosen afresh inside the message, so a later change above the visible part is compensated too.
      setHead("head\nwith a second line")
      expect((await frame()).split("\n")).toEqual(after)
    })
  }
})

describe("TUI scroll anchoring inside a straddling message", () => {
  test("a row changing above the visible part of a tall message does not move the text below it", async () => {
    const [status, setStatus] = createSignal("status")
    const [extra, setExtra] = createSignal(false)
    let scroll: ScrollBoxRenderable | undefined
    function Fixture() {
      return (
        <scrollbox
          ref={(r: ScrollBoxRenderable) => {
            scroll = r
            anchorScroll(r)
          }}
          stickyScroll={true}
          stickyStart="bottom"
          height={VIEWPORT}
          width={40}
        >
          <box flexShrink={0}>
            <text>earlier message</text>
          </box>
          <box flexShrink={0}>
            <text>{status()}</text>
            <Show when={extra()}>
              <text>retry notice</text>
            </Show>
            <Index each={rows(12)}>{(_, index) => <text>line {index}</text>}</Index>
          </box>
          <box flexShrink={0}>
            <text>latest message</text>
          </box>
        </scrollbox>
      )
    }
    testSetup = await testRender(() => <Fixture />, { width: 40, height: VIEWPORT })
    await settle()
    scroll!.scrollTo(8)
    const before = await frame()
    expect(before).toContain("line ")

    setStatus("status\non two lines")
    expect(await frame()).toBe(before)
    setExtra(true)
    expect(await frame()).toBe(before)
    setStatus("status")
    setExtra(false)
    expect(await frame()).toBe(before)
  })
})
