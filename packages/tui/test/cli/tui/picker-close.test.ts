// ACF CP-ocp-057 T-6: a new permission prompt closes the subagent/terminal picker that would hide it.
// Driven through Solid signals shaped like the session screen's: `first` is read through a list that
// changes whenever any request is added, as promptedPermissions() is.
import { expect, test } from "bun:test"
import { createMemo, createRoot, createSignal } from "solid-js"
import { closePickerOnPermission } from "../../../src/routes/session/picker-close"

function harness(init: { open?: boolean; child?: boolean } = {}) {
  return createRoot((dispose) => {
    const [requests, setRequests] = createSignal<{ id: string }[]>([])
    const [open, setOpen] = createSignal(init.open ?? false)
    const [child] = createSignal(init.child ?? false)
    const [mode, setMode] = createSignal<"prompt" | "autoaccept">("prompt")
    const prompted = createMemo(() => (mode() === "autoaccept" ? [] : requests()))
    let closes = 0
    closePickerOnPermission({
      first: () => prompted()[0]?.id,
      open,
      child,
      close: () => {
        closes += 1
        setOpen(false)
      },
    })
    return {
      dispose,
      open,
      setOpen,
      setMode,
      closes: () => closes,
      add: (id: string) => setRequests((list) => [...list, { id }]),
      answer: (id: string) => setRequests((list) => list.filter((item) => item.id !== id)),
    }
  })
}

test("a first arrival closes the open picker", () => {
  const view = harness({ open: true })
  view.add("per_a")
  expect(view.open()).toBe(false)
  expect(view.closes()).toBe(1)
  view.dispose()
})

test("reopening for the same pending request keeps the picker open", () => {
  const view = harness({ open: true })
  view.add("per_a")
  view.setOpen(true)
  expect(view.open()).toBe(true)
  view.dispose()
})

test("a second queued request that does not change the first does not close it", () => {
  const view = harness({ open: true })
  view.add("per_a")
  view.setOpen(true)
  view.add("per_b")
  expect(view.open()).toBe(true)
  expect(view.closes()).toBe(1)
  view.dispose()
})

test("a new first request closes it again", () => {
  const view = harness({ open: true })
  view.add("per_a")
  view.add("per_b")
  view.setOpen(true)
  view.answer("per_a")
  expect(view.open()).toBe(false)
  expect(view.closes()).toBe(2)
  view.dispose()
})

test("a closed picker is left alone", () => {
  const view = harness({ open: false })
  view.add("per_a")
  expect(view.closes()).toBe(0)
  view.dispose()
})

test("auto-accept mode prompts nothing, so the picker stays open", () => {
  const view = harness({ open: true })
  view.setMode("autoaccept")
  view.add("per_a")
  expect(view.open()).toBe(true)
  expect(view.closes()).toBe(0)
  view.dispose()
})

test("a child session's view is unchanged", () => {
  const view = harness({ open: true, child: true })
  view.add("per_a")
  expect(view.open()).toBe(true)
  view.dispose()
})
