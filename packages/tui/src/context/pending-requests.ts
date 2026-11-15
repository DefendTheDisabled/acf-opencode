import type { useData } from "./data"

type Data = ReturnType<typeof useData>

/**
 * Syncs the permission and form lists of every active session, and loads the root of every session that has one
 * pending, so a question from any session can be shown with its place. Called inside an effect, it re-runs as the
 * active set and the pending lists change. The Open dialog calls it while it is mounted; with `session.pending_asks`
 * on, the application calls it too (ACF CP-ocp-104 §2.4), so pending questions reach every view.
 */
export function syncActiveRequests(data: Data, input?: { known?: ReadonlySet<string>; roots?: readonly string[] }) {
  const active = data.session.active()
  active.forEach((id) => {
    void data.session.permission.sync(id).catch(() => undefined)
    void data.session.form.sync(id).catch(() => undefined)
  })
  new Set(
    [...data.session.permission.sessions(), ...data.session.form.sessions(), ...(input?.roots ?? [])].map((id) =>
      data.session.root(id),
    ),
  ).forEach((rootID) => {
    if (!input?.known?.has(rootID) && !data.session.get(rootID)) {
      void data.session.sync(rootID).catch(() => undefined)
    }
  })
}
