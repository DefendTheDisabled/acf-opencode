import { createEffect, on, type Accessor } from "solid-js"

// ACF CP-ocp-057 (PERM-03). The session screen's bottom area shows the subagent/terminal picker in
// place of the permission prompt, so a request arriving while the picker is open would wait unseen.
// Close the picker when a new request becomes the first prompted one. Reopening the picker while that
// same request is pending keeps it open; the next new first request closes it again. `first` is read
// through the prompted-permissions list, which changes whenever any request is added, so the same-id
// guard is what keeps a second queued request from closing it. Child-session views never prompt.
export function closePickerOnPermission(input: {
  first: Accessor<string | undefined>
  open: Accessor<boolean>
  child: Accessor<boolean>
  close: () => void
}) {
  createEffect(
    on(input.first, (id, previous) => {
      if (!id || id === previous || input.child() || !input.open()) return
      input.close()
    }),
  )
}
