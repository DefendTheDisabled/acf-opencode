import type {
  AgentInfo,
  CommandInfo,
  SessionFormCancelInput,
  FormInfo,
  SessionFormReplyInput,
  IntegrationInfo,
  JobInfo,
  LocationRef,
  McpResource,
  McpServer,
  ModelInfo,
  OpenCodeClient,
  OpenCodeEvent,
  PermissionSavedInfo,
  PermissionRequest,
  Project,
  ProviderInfo,
  ReferenceInfo,
  SessionInfo,
  SessionMessageInfo,
  SessionInboxInfo,
  ShellInfo,
  SkillInfo,
  UsageLimitsInfo,
  VcsInfo,
} from "@opencode/client"
import type { ResolvedTheme } from "@opencode/theme/tui"
import type { CliRenderer, KeyEvent, MarkdownCodeBlockRenderer, Renderable, RGBA } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import type { Store } from "solid-js/store"

export interface Storage {
  /**
   * Durable JSON state: persisted to disk, survives hot reloads and TUI
   * restarts, and stays live-synced across running TUI instances.
   */
  store<Value extends object>(
    key: string,
    options: {
      readonly initial: Value
    },
  ): readonly [Store<Value>, (mutation: (draft: Value) => void) => Promise<void>]
  /**
   * Ephemeral in-memory state: survives plugin hot reloads (old and new
   * generations share the same live store) and is gone when the TUI exits.
   * Updates are synchronous and values need not be JSON-serializable.
   */
  memory<Value extends object>(
    key: string,
    options: {
      readonly initial: Value
    },
  ): readonly [Store<Value>, (mutation: (draft: Value) => void) => void]
}

interface LocationCollection<Value> {
  list(location?: LocationRef): Value[] | undefined
  sync(location?: LocationRef): Promise<void>
  invalidate(location?: LocationRef): void
}

type OpenCodeEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export interface Data {
  readonly on: <Type extends OpenCodeEvent["type"]>(
    type: Type,
    handler: (event: OpenCodeEventMap[Type]) => void,
  ) => () => void
  readonly listen: (handler: (event: { details: OpenCodeEvent }) => void) => () => void
  // ACF: CP-int-017
  /** Experimental: may change or be removed without a deprecated alias. */
  readonly experimental: {
    readonly eventStream: {
      /**
       * This TUI's own event-stream subscription ID: the one in its latest verified `server.connected` frame, or
       * undefined while the stream is not connected. Reactive when read in a Solid computation. Each connection gets a
       * new random ID, cleared when that connection ends, so read it before and after a server-info read and use the
       * pair only when both reads return the same ID. Advisory, like server info's `experimental.eventStreamIDs`: it is
       * not a credential, names no session, and no endpoint accepts it.
       */
      id(): string | undefined
    }
  }
  readonly session: {
    list(): SessionInfo[]
    get(sessionID: string): SessionInfo | undefined
    root(sessionID: string): string
    family(sessionID: string): string[]
    cost(sessionID: string): number
    status(sessionID: string): "idle" | "running"
    readonly pending: {
      list(sessionID: string): SessionInboxInfo[]
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    sync(sessionID: string): Promise<void>
    invalidate(sessionID: string): void
    readonly message: {
      list(sessionID: string): SessionMessageInfo[]
      get(sessionID: string, messageID: string): SessionMessageInfo | undefined
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    readonly permission: {
      list(sessionID: string): PermissionRequest[] | undefined
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    readonly form: {
      list(sessionID: string, location?: LocationRef): Array<FormInfo & { readonly location?: LocationRef }> | undefined
      sync(sessionID: string, location?: LocationRef): Promise<void>
      invalidate(sessionID: string, location?: LocationRef): void
      reply(input: SessionFormReplyInput, location?: LocationRef): Promise<void>
      cancel(input: SessionFormCancelInput, location?: LocationRef): Promise<void>
    }
  }
  readonly project: {
    list(): Project[]
    get(projectID: string): Project | undefined
    sync(): Promise<void>
    invalidate(): void
    readonly permission: {
      list(projectID: string): PermissionSavedInfo[] | undefined
      sync(projectID: string): Promise<void>
      invalidate(projectID: string): void
    }
  }
  readonly job: {
    /** Running background jobs owned by the session or any session below it. Experimental. */
    list(sessionID: string): JobInfo[]
  }
  readonly shell: {
    list(location?: LocationRef): ShellInfo[]
    get(id: string): ShellInfo | undefined
    sync(location?: LocationRef): Promise<void>
    invalidate(location?: LocationRef): void
  }
  readonly location: {
    default(): LocationRef
    sync(location?: LocationRef): Promise<void>
    invalidate(location?: LocationRef): void
    readonly vcs: {
      info(location?: LocationRef): VcsInfo | undefined
      sync(location?: LocationRef): Promise<void>
      invalidate(location?: LocationRef): void
    }
    readonly agent: LocationCollection<AgentInfo>
    readonly command: LocationCollection<CommandInfo>
    readonly integration: LocationCollection<IntegrationInfo>
    readonly mcp: {
      readonly server: LocationCollection<McpServer>
      readonly resource: LocationCollection<McpResource>
    }
    readonly model: LocationCollection<ModelInfo>
    readonly provider: LocationCollection<ProviderInfo>
    readonly reference: LocationCollection<ReferenceInfo>
    readonly skill: LocationCollection<SkillInfo>
    // ACF: the runtime Data object already carries this (client solid/data.ts); upstream's type omitted it.
    /** Experimental: may change or be removed without a deprecated alias. */
    readonly usage: {
      /** OpenCode Console limits: undefined until loaded, null when the location isn't signed in to Console. */
      limits(location?: LocationRef): UsageLimitsInfo | null | undefined
      sync(location?: LocationRef): Promise<void>
      invalidate(location?: LocationRef): void
    }
  }
}

export type Route =
  | { readonly type: "home" }
  | {
      readonly type: "session"
      readonly sessionID: string
      /** ACF CP-ocp-121: a message to scroll to once the session is open. Navigating records no User Task follow. */
      readonly messageID?: string
    }
  | {
      readonly type: "plugin"
      readonly id: string
      readonly name: string
      /** Terminal/tab display title for this navigation; when absent, uses the route name. */
      readonly title?: string
      readonly data?: Record<string, any>
    }

export type Destination = Route | Omit<Extract<Route, { readonly type: "plugin" }>, "id">

export interface Page {
  readonly name: string
  /** Use the originating session's native sidebar layout; full-screen when opened from home. */
  readonly layout?: "session"
  readonly render: (input: { readonly data?: Record<string, any> }) => JSX.Element
}

type PromptFooterInput = {
  readonly sessionID?: string
  readonly mode: "normal" | "shell"
  readonly showDetails: boolean
}

export type PanelPresentation = "panel" | "fullscreen"

/** Client-local state of the selected session panel. The host owns its layout and input scope. */
export interface PanelInput {
  /** Selected content name, set by ui.panel.open. Contributions decide whether to render it. */
  readonly name: string
  readonly sessionID: string
  readonly width: number
  readonly presentation: PanelPresentation
  readonly focused: boolean
  readonly focus: () => void
  readonly close: () => void
  readonly toggleFullscreen: () => void
}

/**
 * The host UI's slot tree. Every path is one slot: a named boundary a plugin
 * may render around, inside, or take over. Paths are absolute and
 * dot-separated, and a path contains every path it prefixes — replacing
 * `prompt.footer` owns everything under `prompt.footer.*`.
 *
 * Each slot publishes an input: reactive props passed to every claim render
 * targeting it. Inputs carry only what the SDK cannot answer — instance
 * identity and client-local state. Paths and their inputs are documented
 * API: coarse, few, and kept stable across host refactors.
 */
export interface SlotMap {
  readonly app: Readonly<Record<string, never>>
  readonly "home.footer": Readonly<Record<string, never>>
  readonly "home.footer.status": Readonly<Record<string, never>>
  readonly "prompt.footer": PromptFooterInput
  readonly "prompt.footer.status": PromptFooterInput
  readonly "prompt.footer.file": PromptFooterInput
  readonly "session.composer.top": { readonly sessionID: string }
  readonly "session.panel": PanelInput
  readonly "sidebar.content": { readonly sessionID: string }
  readonly "sidebar.footer": { readonly sessionID: string }
}
export type SlotPath = keyof SlotMap

/**
 * One contribution to the slot tree. Exactly one placement key names an
 * absolute target path:
 * - `prepend` / `append`: first/last inside the target's boundary
 * - `before` / `after`: siblings adjacent to the target, outside its boundary
 * - `replace`: take over the target. The boundary itself survives — siblings
 *   anchored `before`/`after` it still compose — but the original content and
 *   every claim inside the boundary are suppressed and recorded, never
 *   silently dropped. At the same target the last-enabled claim wins; an
 *   ancestor replacement beats a descendant one regardless of enable order.
 *
 * A claim aimed at a path the host no longer publishes degrades: additive
 * claims append to the nearest surviving ancestor, replacements are
 * suppressed. Several claims at one anchor coexist in plugin enable order.
 *
 * `render` receives the target slot's input, reactively. The `?: never`
 * fields make the variants mutually exclusive: a claim with two placement
 * keys is a type error, not a silent priority pick.
 */
export type SlotClaim<Path extends SlotPath = SlotPath> = Path extends SlotPath
  ? { readonly render: (input: SlotMap[Path]) => JSX.Element } & (
      | {
          readonly prepend: Path
          readonly append?: never
          readonly before?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly append: Path
          readonly prepend?: never
          readonly before?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly before: Path
          readonly prepend?: never
          readonly append?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly after: Path
          readonly prepend?: never
          readonly append?: never
          readonly before?: never
          readonly replace?: never
        }
      | {
          readonly replace: Path
          readonly prepend?: never
          readonly append?: never
          readonly before?: never
          readonly after?: never
        }
    )
  : never

export interface App {
  readonly version: string
  readonly channel: string
}

export type ToastVariant = "info" | "success" | "warning" | "error"

export interface ToastOptions {
  readonly title?: string
  readonly message: string
  readonly variant?: ToastVariant
  readonly duration?: number
  /** When this session's family is not open, the title defaults to the session title and the toast offers to open it. */
  readonly sessionID?: string
}

export interface Toast {
  show(options: ToastOptions): void
}

export type AttentionWhen = "always" | "focused" | "blurred"
export type AttentionSoundName = "default" | "question" | "permission" | "error" | "done" | "subagent_done"

export type AttentionNotification =
  | boolean
  | {
      readonly when?: AttentionWhen
    }

export type AttentionSound =
  | boolean
  | {
      readonly name?: AttentionSoundName
      readonly volume?: number
      readonly when?: AttentionWhen
    }

export interface AttentionNotifyOptions {
  readonly title?: string
  readonly message: string
  readonly notification?: AttentionNotification
  readonly sound?: AttentionSound
}

export type AttentionNotifySkipReason =
  | "attention_disabled"
  | "empty_message"
  | "blurred"
  | "focused"
  | "focus_unknown"
  | "renderer_destroyed"

export interface AttentionNotifyResult {
  readonly ok: boolean
  readonly notification: boolean
  readonly sound: boolean
  readonly skipped?: AttentionNotifySkipReason
}

export interface Attention {
  notify(options: AttentionNotifyOptions): Promise<AttentionNotifyResult>
}

export type DialogSize = "medium" | "large" | "xlarge"

export interface DialogOptions {
  readonly size?: DialogSize
  readonly centered?: boolean
}

export interface DialogAlertOptions {
  readonly title: string
  readonly message: string
}

export interface DialogConfirmOptions {
  readonly title: string
  readonly message: string
  readonly label?: {
    readonly confirm?: string
    readonly cancel?: string
  }
}

export interface DialogPromptOptions {
  readonly title: string
  readonly description?: string
  readonly placeholder?: string
  readonly value?: string
}

export interface DialogSelectOption<Value> {
  readonly title: string
  readonly value: Value
  readonly description?: string
  readonly footer?: string
  readonly category?: string
  readonly disabled?: boolean
}

export type DialogSelectAction<Value> = {
  readonly bind: string
  readonly title: string
  readonly side?: "left" | "right"
} & (
  | {
      /** Unavailable while no option is selected. */
      readonly selection?: "required"
      readonly onTrigger: (value: Value) => void
    }
  | {
      readonly selection: "none"
      readonly onTrigger: () => void
    }
)

export interface DialogSelectOptions<Value> {
  readonly title: string
  readonly placeholder?: string
  readonly options: readonly DialogSelectOption<Value>[]
  readonly current?: Value
  /** Returns matching options in display order, including for an empty query. Receives only enabled options. Results are listed flat. */
  readonly search?: (
    query: string,
    options: readonly DialogSelectOption<Value>[],
  ) => readonly DialogSelectOption<Value>[]
  /** Footer actions, also triggered by their bindings. Triggering one does not close the dialog. */
  readonly actions?: readonly DialogSelectAction<Value>[]
}

export interface Dialog {
  /** Shows a dialog. */
  show(render: () => JSX.Element, onClose?: () => void): void
  /** Sets the active dialog's presentation options. */
  set(options: DialogOptions): void
  /** Closes the active dialog. */
  clear(): void
  alert(options: DialogAlertOptions): Promise<void>
  confirm(options: DialogConfirmOptions): Promise<boolean | undefined>
  prompt(options: DialogPromptOptions): Promise<string | undefined>
  select<Value>(options: DialogSelectOptions<Value>): Promise<Value | undefined>
}

export interface KeymapCommand {
  /** Stable command and config keybind identifier. Omit for an inline command. */
  readonly id?: string
  /** Optional label used by command discovery and keyboard-help UI. */
  readonly title?: string
  /** Optional longer description. */
  readonly description?: string
  /** Groups the command in discovery and keyboard-help UI. */
  readonly group?: string
  /** Enables or disables the command. */
  readonly enabled?: boolean | (() => boolean)
  /** Configures automatic binding, or disables it for a named command. */
  readonly bind?: false | string
  /** Adds a named command to the command palette. */
  readonly palette?: true
  /** Adds a named command to prompt slash completion. */
  readonly slash?: {
    readonly name: string
    readonly aliases?: string[]
    /** Keeps the slash command in the prompt and passes its raw input to run. */
    readonly arguments?: true
  }
  /** Promotes the command in discovery UI. */
  readonly suggested?: boolean | (() => boolean)
  /** Executes the command. Keyboard dispatch includes its event; programmatic dispatch does not. Return false to continue. */
  readonly run: (input?: string, event?: KeyEvent) => void | false | Promise<void>
}

export interface KeymapLayer {
  /** Limits the layer to one OpenCode input mode. Use global to opt out; defaults to base. */
  readonly mode?: string
  /** Enables or disables the complete layer. */
  readonly enabled?: boolean | (() => boolean)
  /** Limits the layer to a focused renderable. */
  readonly target?: () => Renderable | null | undefined
  /** Resolves conflicts with other active layers. */
  readonly priority?: number
  /** Commands owned by this layer. */
  readonly commands?: readonly KeymapCommand[]
  /** IDs of commands whose configured bindings should be active in this layer. */
  readonly bindings?: readonly string[]
}

export interface KeymapPending {
  readonly key: string
  readonly token?: string
}

export interface KeymapActive {
  readonly key: string
  readonly title?: string
  readonly description?: string
  readonly group?: string
  readonly continues: boolean
}

export interface Keymap {
  /**
   * Creates a reactive keymap layer. It is removed when the plugin deactivates, or earlier when the component or reactive
   * computation that created it is disposed. The factory must be pure. It runs once untracked for initial command-shape
   * validation, then reactively. Initial command-shape errors throw synchronously. OpenTUI handles binding-parse errors.
   * Errors from later reactive updates follow Solid's error handling.
   */
  layer(factory: () => KeymapLayer): void
  /** Dispatches a reachable command by ID. */
  dispatch(id: string, input?: string): void
  /** Returns every formatted shortcut for a registered command. */
  shortcuts(id: string): readonly string[]
  /** Returns the currently reachable commands. Reactive when read in a Solid computation. */
  commands(): readonly KeymapCommand[]
  /** Returns the pending key sequence. Reactive when read in a Solid computation. */
  pending(): readonly KeymapPending[]
  /** Returns bindings reachable from the pending key sequence. Reactive when read in a Solid computation. */
  active(): readonly KeymapActive[]
  /** Controls mutually exclusive OpenCode input modes. */
  readonly mode: {
    /** Returns the active mode. */
    current(): string
    /** Pushes a mode until the returned cleanup is called. */
    push(mode: string): () => void
  }
}

export interface UI {
  readonly dialog: Dialog
  readonly toast: Toast
  readonly format: {
    path(value: string): string
  }
  readonly router: {
    register(page: Page): () => void
    navigate(destination: Destination): void
    current(): Route
  }
  readonly panel: {
    /** Opens the session.panel slot in the current session. */
    open(name: string, options?: { readonly presentation?: PanelPresentation }): boolean
    /** Closes this plugin's active panel. Other plugins' panels are unaffected. */
    close(): void
    /** This plugin's active panel, if any. Reactive when read in a Solid computation. */
    current(): { readonly name: string; readonly sessionID: string } | undefined
  }
  readonly tabs: {
    /** Opens/focuses a TUI-local tab; matching plugin/name/JSON data reuses it (title ignored).
     * Shown tabs follow same-plugin navigation, retaining JSON copies. Not persisted; false when tabs are disabled. */
    openRoute(destination: Extract<Destination, { readonly type: "plugin" }>): boolean
    /** This TUI's watched saved layout, not live-client presence. May include deleted IDs and unused directory strips. */
    scopes(): {
      readonly global: readonly string[]
      readonly cwd: Readonly<Record<string, readonly string[]>>
    }
    /** Returns whether session tabs are enabled for this TUI. */
    enabled(): boolean
    /** Returns the currently open root-session tabs. Reactive when read in a Solid computation. */
    list(): readonly {
      readonly sessionID: string
      readonly title?: string
      readonly active: boolean
      readonly busy: boolean
      readonly attention: boolean
      readonly unread?: "activity" | "error"
    }[]
    /** Opens a tab for a session without focusing it. Returns false when tabs are disabled. */
    open(sessionID: string): boolean
    /** Opens a tab when needed, then focuses it. Returns false when tabs are disabled. */
    focus(sessionID: string): boolean
    /** Moves an open tab to an index and returns false when it is not open. */
    move(sessionID: string, index: number): boolean
    /** Closes a session tab, or the active session tab when omitted; false when none matched (including on plugin tabs). */
    close(sessionID?: string): boolean
  }
  // ACF: CP-int-014b
  readonly agent: {
    /**
     * The host's resolved agent colour, reactive to its theme and experiments. Omit `agents` (or pass `undefined`) for
     * the current location, or pass a raw server list already held for another location. The host filters hidden agents,
     * preserves server order and uses its deduplicated palette, including its unknown-ID fallback. A caller without
     * another location's list should leave that location uncoloured. No fetch or cache mutation is performed.
     */
    color(id: string, agents?: readonly AgentInfo[]): RGBA
  }
  readonly model: {
    /** The prompt's selected model; variant is undefined for the model default. Reactive when read in a Solid computation. */
    current(): { readonly providerID: string; readonly modelID: string; readonly variant?: string } | undefined
    readonly variant: {
      /** Variant IDs of the selected model. Reactive when read in a Solid computation. */
      list(): readonly string[]
      /** Selects a variant of the selected model, or the model default when undefined. Returns false when no model is selected or the variant is unavailable. */
      set(variant: string | undefined): boolean
    }
  }
  /** Claims a place in the slot tree; see SlotClaim. */
  readonly slot: (claim: SlotClaim) => () => void
}

/**
 * Steps a plugin runs around the TUI's own session creation and forking. The TUI starts every
 * registered step synchronously, in registration order and in one tick, then awaits them together,
 * bounded at a few seconds. A registration ends when its returned function is called or the plugin
 * is deactivated.
 */
export interface SessionSteps {
  /**
   * Runs once the TUI has chosen a new session's ID and before it asks the server to create the
   * session. A step that rejects or does not finish in time abandons the creation: no session is
   * created, nothing is sent, and the draft returns to the message box.
   */
  beforeCreate(step: (input: { readonly sessionID: string }) => void | Promise<void>): () => void
  /**
   * Runs after the server has forked a session and before the TUI shows the fork. A step that
   * rejects or does not finish in time is reported in a warning; the fork is still shown.
   */
  afterFork(
    step: (input: { readonly sessionID: string; readonly sourceID: string }) => void | Promise<void>,
  ): () => void
}

export interface Context {
  readonly options: Readonly<Record<string, any>>
  readonly location: LocationRef | undefined
  readonly app: App
  readonly renderer: CliRenderer
  /**
   * The window's current client. Read it when you make a call: after a reconnect to a service that moved, it is a
   * new client with the new address and credentials. A client kept in a variable, a handle made from it (such as
   * `client.rpc(...)`) and a call already in flight stay with the service they were made for.
   */
  readonly client: OpenCodeClient
  readonly data: Data
  readonly session: SessionSteps
  readonly attention: Attention
  readonly theme: ResolvedTheme
  readonly themeMode: "dark" | "light"
  /** Raw clock preference; undefined follows the system locale. Reactive when read in a Solid computation. */
  readonly clock: "12h" | "24h" | undefined
  readonly markdown: {
    registerCodeBlockRenderer(language: string, render: MarkdownCodeBlockRenderer): () => void
  }
  readonly keymap: Keymap
  readonly storage: Storage
  readonly ui: UI
}
