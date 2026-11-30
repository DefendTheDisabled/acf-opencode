import { mergeProps } from "solid-js"
import { createSimpleContext } from "./helper"

export interface Args {
  model?: string
  agent?: string
  prompt?: string
  continue?: boolean
  sessionID?: string
  newSessionID?: string
  fork?: boolean
  auto?: boolean
}

export const { use: useArgs, provider: ArgsProvider } = createSimpleContext({
  name: "Args",
  init: (props: Args) => {
    // The first new session created from home takes this ID; later ones mint their own.
    let pending = props.newSessionID
    // ACF: CP-ocp-104 2.1. The start-up message (`--prompt`) is sent by itself at most once per launch, from the draft it
    // was put into, and only while that draft is unchanged. Once it is sent or changed, the text is the user's draft,
    // and only Enter sends it. It belongs to the session a launch opens (`--session`, `--continue`); Home is given it
    // only by a launch that opens none, so a Home opened while that session is still being found cannot send it.
    let launch = props.prompt
    let home = props.sessionID === undefined && !props.continue
    let homeFilled = false
    return mergeProps(props, {
      launchPrompt() {
        return launch
      },
      endLaunchPrompt() {
        launch = undefined
      },
      /** Fill at most one Home composer per launch, without consuming the one-shot send. */
      takeHomeLaunchPrompt() {
        if (!home || homeFilled || !launch) return
        homeFilled = true
        return launch
      },
      /**
       * `--continue` found no session to resume: the start-up message goes to the next Home, as before, unless the
       * launch also named a session (`--session`), which keeps it.
       */
      giveLaunchHome() {
        if (props.sessionID === undefined) home = true
      },
      takeNewSessionID() {
        const id = pending
        pending = undefined
        return id
      },
      restoreNewSessionID(id: string) {
        pending ??= id
      },
    })
  },
})
