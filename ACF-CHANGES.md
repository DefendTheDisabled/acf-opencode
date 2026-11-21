# What ACF changes in OpenCode

This is a user-facing map of the material changes the Agentic Collaboration Framework (ACF) fork makes to
[OpenCode](https://github.com/anomalyco/opencode). It is not a full patch inventory. The fork is based on
**OpenCode v2.2.5**, plus the upstream fixes listed under *Upstream fixes applied ahead of the base*. Each row
names its group in ACF's change index (`V2-n`) so later release notes can point back to it.

The columns:

- **Default**: *On* works with no configuration; *Off* needs the named key; *Plugin* does nothing until a plugin uses
  it. ACF's [configuration template](acf/config/opencode.example.jsonc) turns on `permission_timeout`,
  `continue_loop_on_deny` and `interlink`, and its roles' prompts declare role features. The other *Off* rows stay
  off in it. ACF's settings sit at the top level of the configuration; their earlier `experimental.*` names still work
  and log a deprecation warning, and `experimental.acf_role_profiles` is ignored with a warning.
- **Departs from upstream**: *Yes* means it changes something upstream OpenCode does by default; the row says what.

ACF adds its own tests and changes some upstream ones. The README's *Platform status* lists the suites run for this
release and the failures ACF knows about.

## Multi-agent work

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **Model profiles.** An agent can list `model_profiles`, each an alias and a `provider/model#variant` reference; the first is its default model. The subagent tool picks one by alias (`model_profile`), so the caller chooses the model for each task. Upstream gives an agent one configured model, which a caller can override only with a raw model ID. | When configured | No | V2-4 |
| **Roles and retired agent IDs.** Role features turn on for the whole configuration once it declares one of them anywhere: a section marked `<acf-model ids="…">` in an agent's prompt, `model_permissions`, or a `superseded_by` or `unavailable` entry. Then every agent, including one that declares none, gets role semantics; `model_profiles` alone gives profile selection only. With role features on, an agent's identity matches its provider and model (not the variant); a role's prompt file can carry sections marked `<acf-model ids="…">` that reach only the `provider/model` IDs they list; a retired agent ID can point to a `role#alias` with `superseded_by` (its stored model and effort are kept) or be refused with `unavailable`; and `model_permissions` adds permission rules per model. Four example roles are configuration, shown in the [template](acf/config/opencode.example.jsonc). | Off: a role declaration in the configuration | No | V2-71 |
| **Delegation limits.** The subagent tool can start a subagent asynchronously (`async`). An agent's `task_budget` caps the fresh subagents it may start per turn when it runs as a subagent (`0` turns off nested delegation), and `experimental.subagent_depth` limits nesting. | On; limits when configured | **Yes**: the subagent tool takes `async` and refuses upstream's `background` | V2-4 |
| **Async subagent protocol.** Fixes a defect in OpenCode v2.2.5, the fork's base (upstream issue [#48826](https://github.com/anomalyco/opencode/issues/48826)): when a subagent ends its turn while its own background subagents still run, v2.2.5 returns that interim reply to the caller as the subagent's answer and does not forward the answer written later. Upstream fixed that lost answer in v2.3.0 with a different design: a subagent reports to its caller each time it goes idle, and an interim report is labelled as still running. Stop is a separate difference: upstream's interrupt stops only the session it is given and, by design, leaves its background subagents running. With ACF's protocol, a yield does not complete the call: a run waits while its asynchronous subagents still owe it a result; results stay with the run that asked; Stop stops the live branch; receipts record each launch, and a status line tells a subagent when every async subagent of its current run has reported. A configuration that still sets the former switch, `experimental.subagent_attached_return`, loads; the key is ignored with a warning in the service log. In a 14-day sample on ACF's OpenCode 1.x build, subagents made 1,792 asynchronous delegation calls. | On, no switch | **Yes**: a subagent's turn end while attached work is owed is a yield, not its answer; a follow-up to a running subagent keeps the first call's mode; Stop closes the live branch; the subagent tool's description carries the protocol | V2-17 |
| **Attached background commands.** A shell command a subagent starts with both `background` and `attach: true` holds that subagent until the command reports back, instead of letting it return early. A background command without `attach` does not hold it. Do not attach a server or watcher. | Per command: `attach: true` | No | V2-29, V2-62 |
| **Interlink.** Top-level sessions on the same background service can message and task each other (`interlink` and `session_status` tools), with sender identity, reply tracking, a pending-asks list, limits, and reconciliation after Stop, undo or restart. Both sessions must run on the background service, not `--standalone`, and `interlink` permission rules decide who may reach whom. While Interlink is on (unless `interlink.marker` is `false`), input that reaches a session over HTTP (your terminal, a script, another program) is labelled with where it came from before the model reads it. A subagent whose delegation tool is available may message its own parent (`interlink_parent`). Upstream's delegation reaches only a session's own subagents; for sessions on one service, Interlink replaces an external messaging script that could not follow OpenCode's Stop, undo or restart. | Off: `interlink.enabled` | No | V2-68, V2-69, V2-70 |
| **Delegation cache keep-alive.** While an agent waits on a subagent, ACF can re-send its last eligible request with a short ping, so the provider can serve the agent's prompt prefix from its cache when the agent resumes instead of writing it again: by default every 50 minutes, up to `max_holds` (3) times per wait. Each hold is a real request, billed or counted against usage limits like other requests, and an attempt, not a guaranteed cache hit. Holds require requests sent over OpenCode's native HTTP transport (not WebSocket) with explicit cache breakpoints whose TTLs exceed the hold interval, so five-minute breakpoints do not qualify at the default 50-minute interval; `providers.<id>.settings.cache.ttl: "1h"` requests a one-hour TTL on supported breakpoints. Each hold goes to the same destination with its authentication applied afresh. OpenCode skips requests with server-side tools or other recognized options that can start additional work at the provider; it checks the hold response for cache usage and discards the reply content. The service logs `prompt-cache-hold` at INFO. `event=armed` records a capture for a possible hold, not a send. `event=read` records a full cache read, `event=miss` means a full read was not verified, and `event=declined` means the hold was not sent. An attempt can be preempted without a read or miss. Formats held: Anthropic Messages (Anthropic's API and Claude on Vertex), Amazon Bedrock Converse and OpenRouter Chat. The `anthropic` provider on Anthropic Messages needs no separate provider opt-in; other provider IDs, including Anthropic-compatible gateways, qualify only after `cache_hold.providers.<id>.enabled`. OpenAI requests are not held; support for caches without explicit breakpoints is planned. Turn it on or off per agent with `agents.<name>.cache_hold`. The net effect on cost is not yet quantitatively measured. | Off: `cache_hold` | No | V2-31, V2-60, V2-75 |
| **Fast per conversation.** A root conversation can opt into OpenAI priority ("Fast") requests with a TUI switch; its subagents follow the root's current choice. `experimental.fast_models` replaces the built-in list of eligible model IDs (`[]` turns it off). The request asks for priority; speed and billing are the provider's. | Off per conversation | No | V2-30 |

## Sessions window and terminal UI

TUI settings live in `cli.json` in OpenCode's config folder.

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **Sessions window replaces the bottom panel.** One window with Sessions, Shell and Terminals views shows the conversation tree (agents, tasks, subagents) in activity order with dates, and folds idle branches; the footer counts running sessions and out-of-sight terminals. Upstream's panel lists either the running or the inactive subagents, up to five rows high, without the root session. | On | **Yes**: upstream's bottom panel and its `session.subagents` setting are removed | V2-18, V2-24, V2-36, V2-51 |
| **Stop and navigation in subagents.** In a subagent's view, Esc and Ctrl+C go to the parent session and never quit the app; the interrupt command stops the subagent on screen, and the Sessions window stops the selected session or shell (`session.tree.interrupt`, Ctrl+D). | On | **Yes**: Esc and Ctrl+C act differently in a subagent | V2-18, V2-51 |
| Context gauge as a share of the model's input; questions and forms drawn over the panel; subagent cards with a one-line live status; scroll anchoring that keeps your place while content above changes. | On | **Yes**: the gauge divides by the model's input limit, when known, instead of its whole context window | V2-18, V2-21 |
| Wall clock under messages (`session.timestamps`), `agent@project` below the prompt (`prompt.project`), and a 12- or 24-hour clock everywhere (`clock`). | Off: those `cli.json` keys | No | V2-18, V2-24 |
| Described notices show one line that opens to the full text on click; `session.notices: "show"` opens them all. | On | No | V2-33 |
| Named subagent continuations, a quieter subagent header, one-row tool summaries. In the full TUI, each folder keeps its unsent new-session text, saved to disk shortly after you type (best effort). | On | No | V2-67, V2-72 |
| Short model IDs at turn end and `agent:model` labels in task cards, the Sessions window and contacts. | On when the configuration declares a role feature; otherwise off | No | V2-71, V2-72 |

## Safety and recovery

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **Accepted-response tool gate.** A tool that OpenCode itself starts from a model response starts only after that response has finished and been accepted. If that response is refused, fails or is stopped, no such tool runs and its calls are recorded as not run. Tools the provider runs on its own side, or drives outside OpenCode's handling of the response, are not held, so a failed response does not prove nothing happened there. Prompted by an incident on ACF's OpenCode 1.x build, which also started tools while the response streamed: a subagent task ran for 54 minutes before OpenCode received the refusal of the response that started it. | On | **Yes**: local tools start later than upstream, after the whole response | V2-11 |
| **Content-filter recovery.** OpenCode omits a response recorded as a content-filter refusal when it serializes session history for later model requests, even when recovery is off; older saved compaction text is not rewritten. With recovery configured for a model, OpenCode can notify the agent and retry. After repeated blocks it can switch to a configured fallback. Only a response with a `content-filter` finish reason takes this recovery path; a content-policy error does not. A hard crash before the refusal is recorded can leave its response in later requests. The OpenCode 2 path was checked with a simulated refusal on an Anthropic model configuration. Upstream ends the turn, leaving a waiting parent agent without its result. | Off: `content_filter_fallback` | No | V2-11 |
| **Persistent retries.** Outage failures are retried with exponential backoff, with nominal waits from 2 to 256 seconds. Retrying stops at the failure after eight retries in one outage, or once `give_up_after` milliseconds of failing time have passed (default three hours); that budget is checked at each failure and is not a wall-clock deadline. Usage-limit waits that a provider plugin vouches for are not counted and can each last up to seven days (see [Known limits](#known-limits)); such a wait, or an incomplete-response retry, starts a new outage streak. Upstream's standard policy waits about 84 seconds in total, over up to ten retries, when the provider gives no wait time; `retry.persistent: false` restores it. | On (`retry.persistent: false` turns it off) | **Yes**: with no retry setting, provider failures are retried longer than upstream retries them | V2-7 |
| **Safer undo.** Before changing anything, `/undo` and `/redo` check every path and refuse the whole request, with the reason, when a path is inside another repository or submodule, is or passes through a link, is a directory, or is otherwise unsafe; such a refusal changes no files or messages. Removal never deletes a directory: a file missing from the snapshot is unlinked alone, where upstream removes the path recursively, which can erase a directory and any repositories in it. A Windows case-only rename keeps the only copy. Snapshot capture failures are shown, redo uses exact saved state, and a separately labelled messages-only undo, where offered, does not restore files from the selected history; it can still reset file changes from a previous pending undo. Undo refuses to restore files across work it failed to capture. Prompted in part by an incident on ACF's OpenCode 1.x build in January 2026: a file named `nul` made the snapshot step's `git add` fail and the error was discarded; while it was failing, that project's snapshots kept old content, and restoring files from them put them back to versions about two weeks old. | On | **Yes**: some undo and redo requests that upstream would carry out are refused | V2-5, V2-19, V2-61 |
| Git child processes get a constructed environment rather than the caller's. | On | No | V2-1 |
| The model catalog survives a failed cache read. | On | No | V2-2 |
| While the TUI owns the terminal, process warnings are written to the log instead of over the screen. | On | No | V2-12 |
| Literal zero-width joiners survive restore paths; step-limit warnings keep the request intact. | On | No | V2-27 |
| **Config watcher stopgap.** Writes under the `logs` folder of OpenCode's global config folder (`config` in `debug paths`) no longer reload the configuration; the watcher still passes them to its other subscribers, and other writes in the config folders reload it as before. With ICM's request snapshots turned on (`"snapshots": "all"`; ICM's diagnostics are off by default), ICM writes a file there on each model request, and each write reloaded the configuration of every open project. This is ACF's own code standing in for upstream [#62158](https://github.com/anomalyco/opencode/pull/62158), which reloads only when a configuration input changes (merged into upstream `dev` on 2026-11-18, after v2.3.2); it is removed once that change reaches the base. | On | **Yes**: a `{file:}` source kept under that `logs` folder no longer reloads the configuration when it changes | V2-78 |

## Permissions

Permission rules decide what a tool may do after OpenCode recognizes it. They are approvals, not a sandbox: an
allowed shell command runs with your user's rights.

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| The fallback permission prompt, used for requests that have no presentation of their own, shows the details supplied with plugin and MCP requests, where upstream's shows only the tool name. Example: in upstream's fallback prompt, a request from ACF's state plugin to run database maintenance shows only as `Call tool sams_sql:maintenance`, without its reason, target table, expected row count or SQL. | On | No | V2-6 |
| **Timeouts and petitions.** When `permission_timeout` is set, an unanswered tool permission request expires after that many minutes. After expiry the agent can petition for the same access (`request_access`); a petition has no timeout. Separately, with `continue_loop_on_deny`, a top-level Reject asks for a reason and the agent continues with it. Prompted by ACF's use on OpenCode 1.x: a request could wait where no window showed it, and most requests the user saw were not ones to grant, malformed paths most often. | Off: each key on its own | No | V2-16 |
| **Allow until restart and Saved approvals.** "Allow until restart" (until the background service restarts) sits between "Allow once" and "Always allow"; it is kept in memory only, for the root session and its subagents in that folder. "Always allow" now asks for confirmation. A Saved approvals view lists what is saved and removes an approval. Restart-scoped approval and Saved approvals are in the full TUI; upstream keeps "Always allow" approvals for the whole project with no view to review them. | On | **Yes**: "Always allow" needs a confirmation | V2-65 |
| Named shell scopes are asked and saved exactly; a scope that cannot be saved exactly is offered Once only. | On | **Yes**: some requests offer Once only | V2-14 |

## Shells and working folders

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **Temp folder handling.** For local agent shells, OpenCode sets `TEMP`, `TMP` and `TMPDIR` to its own temp folder (`tmp` in `debug paths`); shell hooks can override them. For projects in a local folder, read-only file access anywhere under the system temp folder skips the outside-folder (`external_directory`) check; the tool's own permission still applies. Writes and shell use inside OpenCode's temp folder follow the `external_directory` rules, so a general outside-folder Ask covers them too; ACF's template adds an Allow for that folder after its Ask. Elsewhere under system temp, the first write outside the project is refused once, with guidance to use OpenCode's temp folder or, when one is set, the work folder; repeating the same request then follows the permission rules. | On | **Yes**: local read-only temp access skips `external_directory`, and local agent shells get a different `TEMP` | V2-14 |
| An optional separate folder for agents' working files. | Off: `work_dir` or `OPENCODE_WORK_DIR` | No | V2-14 |
| **The service's own registration file.** Every shell command the service starts through its shell service (agent tool shells, a session's `!` shell and the HTTP shell route, `POST /api/shell`) gets `OPENCODE_SERVICE_FILE`, the absolute path of the registration file the running background service wrote, so a plugin's command can reach the service that runs it without repeating OpenCode's rules for where that file lives. OpenCode sets it after the shell's plugin hooks run, so a hook cannot substitute another path. A value supplied by a client or inherited by the service is replaced, or removed when the service has no registration (`--standalone` and foreground runs); on Windows that includes any differently cased copy of the name. It is a path only: the file's contents, including its password, never enter the environment. Persistent PTY terminals are not covered: the PTY daemon starts them with the environment their client sends, outside the shell service and its hooks. ISC's `--wake` uses it. | On | No | V2-79 |
| When a source run is started with Bun's `--cwd`, `--no-env-file` and `--no-install` flags, the background service and the respawns it starts keep them, so a project's `.env` or `bunfig.toml` is not loaded by accident. | On | No | V2-35 |

## Model requests and caching

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **Stored notices.** Supported notices from OpenCode and plugins (status lines, reminders, warnings) are stored once where they occur, as model input in the conversation, and never start a turn; they remain subject to history selection, undo, compaction and context management. On primary requests under this default, an external plugin's change to the conversation's messages is kept only if the plugin declares it, and never if it moves a message, adds to the separate request-only tail or adds a message marked request-only; such changes are undone before the request is sent, with a warning. The system prompt, tool definitions, request options and compaction, title and generate requests are outside this. The main reason is Anthropic's [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks): on Claude models that use it, Anthropic's API runs a prefix check on each thinking block sent back, which fails if the system prompt, the tools or an earlier message changed after the block was written, and a notice moved or removed from there is such a change; depending on the model and settings, the API then rejects the request, drops the block, or gives the model reasoning about content that has since changed. A second reason is OpenAI's prompt cache: in one GPT session on ACF's OpenCode 1.x build, while notices were re-added to each request, requests reused only a 37,120-token cached prefix; with notices stored, the next request reused 272,128 of the previous request's 272,255 tokens. | On | **Yes**: every model defaults to stored delivery; per-model `settings.notices.requestOnly: "allow"` restores request-only delivery | V2-10, V2-25, V2-64 |
| A configured Anthropic cache TTL is applied to every generated cache marker; cache breakpoints stay before request-only messages. | When configured | No | V2-3, V2-13 |
| **ChatGPT usage figures.** An experimental API (`experimental.usage.subscription`) returns 5-hour and weekly usage figures for Core's own ChatGPT sign-in, on request. It does not poll in the background or expose the sign-in. | On (API) | No | V2-66 |

## Context management API

ACF adds a Core context subsystem for context-management plugins. A plugin that registers as the context owner
manages every session it accepts; native compaction is turned off for those sessions and is handed back only on a
deliberate signal. Plugins get rendered owner records, readings, prepared and late hooks, an output-limit fit to the
owner's projection, user-only notes that never reach the model, exact incremental history reads, and export and
import that keep context. Sessions that no such plugin manages still use native compaction; ACF's retry settings apply to it too.

Prompted by ICM's early port to OpenCode 2. With no place in OpenCode for its decisions, it had to repeat OpenCode's
request conversion itself, about 2.4 seconds per call at 20,000 messages; native `/compact` could bring back what it had
removed, and undo, fork or a restart could lose its decisions.

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| Context owner, gated compaction and handover | Plugin | No | V2-38, V2-39, V2-42, V2-47, V2-48, V2-49, V2-50, V2-52, V2-53, V2-59 |
| Context gauge before the first reading | Plugin | No | V2-45 |
| Stale-tool settlement reads only candidate or changed rows (performance) | On | No | V2-41, V2-54 |
| User-only notes | Plugin | No | V2-55 |
| Output-limit fit to the owner's projection | Plugin | No | V2-57 |

ICM (Intelligent Context Management) is ACF's context-management plugin and uses this API. Its repository:
<https://github.com/DefendTheDisabled/intelligent-context-management>.

## Plugin API

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| Integration actions, sign-in row edits, located integration updates; one grouped entry for a method's saved sign-ins | Plugin | No | V2-8, V2-9 |
| Plugin session steps before a session is created and after a fork | Plugin | No | V2-20 |
| Request tail for plugins; plugin-requested instruction refresh; true session date lines | Plugin | No | V2-13, V2-34 |
| Incremental whole stored history with exact revisions | Plugin | No | V2-22, V2-23, V2-26 |
| TUI: route titles, a clock value, pages beside the native sidebar, plugin-route tabs and saved-scope view | Plugin | No | V2-40, V2-44, V2-46 |
| **Agent colours for TUI plugins.** `ctx.ui.agent.color(id, agents?)` returns, as an RGBA value, the colour the TUI gives an agent, from the same resolver its native conversation view uses, so it follows the theme and the TUI's `new-designs` experiment. Without `agents` it colours the current location's agents; pass another location's agent list to colour that location's. | Plugin | No | V2-80 |
| Specific reads accept `x-opencode-no-load: 1`, skip loading optional enrichment and say so in their response; the header does not make other reads non-loading. | API | No | V2-43 |
| **Event-stream clients and their IDs.** `GET /api/info` reports `experimental.eventStreamClients`, how many `/api/event` subscriptions the server holds when it answers (filtered by type or not, from any client: TUI and app windows, web and SDK clients, collectors and viewers), and `experimental.eventStreamIDs`, those subscriptions' IDs from the same instant. Each stream's first `server.connected` frame carries its own ID in `data.experimental.subscription`. An ID is random, carries no credential and no session or location, and no endpoint accepts one. Both fields are advisory and instantaneous, and in-process plugins are not counted. A stream stays listed until its subscription ends: a disconnected client until the server observes the close or a failed write, an overflowed stream until its output has drained. The 15-second heartbeat surfaces many dead connections but is not a deadline. A tool can use them to see whether any other event stream is counted. ACF's console offers Stop only when the one ID listed is the one from the latest `server.connected` on its own stream, and reads the count and IDs again right before it acts. Clients built before this change decode the new frame and ignore the key; a server without the fields omits them. | API | No | V2-81 |
| **Own event-stream ID for TUI plugins.** `ctx.data.experimental.eventStream.id()` returns this TUI's own `/api/event` subscription ID, from its latest verified `server.connected` frame, or `undefined` while the stream is not connected. It is reactive, cleared when a connection ends, and new for every connection. A plugin reads it before and after a server-info read and uses the pair only when both match. Experimental: it may change or be removed without a deprecated alias. Advisory and not a credential; no endpoint accepts it. | Plugin | No | V2-81 |

## Moving from OpenCode v1

| What it does | Default | Departs from upstream | Group |
|---|---|---|---|
| **The v1 importer** brings sessions over with permissions translated conservatively (valid legacy rules that cannot be expressed are narrowed; malformed ones stop the import), attachments, compaction counters and reasoning, and settles answers that were interrupted. It does not recreate v1's snapshot data, so imported history cannot restore files (messages-only undo). Re-importing a context-managed session is refused. | Used when importing | No | V2-28, V2-32, V2-56, V2-58, V2-61, V2-63 |
| v1 `mcp.<name> = { enabled }` entries toggle the server an earlier config document defines. | On | No | V2-15 |

## Upstream fixes applied ahead of the base

These are upstream OpenCode changes the fork carries before its base reaches the upstream release that contains them.
They are not ACF features. At each move to a newer upstream base, check whether each is already in the new base and
can be dropped.

| Upstream change | Upstream PR and commit | Applied here |
|---|---|---|
| MCP startup grace: before a model call, OpenCode waits briefly for MCP servers that are still starting. | [#60490](https://github.com/anomalyco/opencode/pull/60490), commit `c811c0cb51` (upstream v2.2.6) | commit `d33aa7d8d5` |

## Known limits

- **Vouched retry waits.** With persistent retries on, which is the default, a retryable failure outside the
  incomplete-response lane takes the vouched-wait path if it carries `x-opencode-retry: limit` and a usable stated
  wait. Provider plugins are meant to supply the mark, but OpenCode does not verify its origin. OpenCode caps its
  proposed delay at seven days per wait, not per operation; repeated marked failures have no total retry cutoff in this
  lane, and a retry hook may change the delay. The wait shows as retrying; Stop interrupts it, and
  `retry.persistent: false` selects the standard policy. Follow-up after this release: honour the mark only when a
  plugin hook set it, or cap vouched waits.

## Not included

- Launchers, deployment scripts and private configuration from ACF's own installation.
- Sign-in add-ons that are not published.
- ACF's skills, agent prompts and guidance documents. They live in the ACF hub repository:
  <https://github.com/DefendTheDisabled/agentic-collaboration-framework>.
- ACF's plugins (ICM, SAMS, ISC). Each has its own repository; see the README.
- Interlink networking, which links separate OpenCode homes. It is in development and lands in a later release;
  see the README's Interlink section.
