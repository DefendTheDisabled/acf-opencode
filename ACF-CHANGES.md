# What ACF changes in OpenCode

This is the user-facing map of what the Agentic Collaboration Framework (ACF) fork adds to or changes in
[OpenCode](https://github.com/anomalyco/opencode). The fork is based on **OpenCode v2.2.5**. Each entry names the
group it comes from (`V2-n`) so that later release notes can point back to it.

How to read the status column:

- **Always on**: active with no configuration.
- **Opt-in**: off unless you set the named key. The [config template](acf/config/opencode.example.jsonc) turns on
  what ACF's own setup uses.
- **Departure**: changes something upstream OpenCode does by default. These are deliberate; each says what changes.
- **Plugin API**: a capability for plugins. It does nothing until a plugin uses it.

Many ACF groups are covered by tests that only run on this fork. Upstream tests still run and pass or fail as they
do upstream; see the README's *Platform status* for the known differences.

## Multi-agent work

| What it does | Status | Group |
|---|---|---|
| **Roles with model profiles.** Agents are four roles (`principal`, `partner`, `associate`, `assistant`), each with a list of model profiles (an alias plus a model and variant). A delegating agent picks a profile by alias for the task at hand; the model is not hard-wired to the agent's name. Old per-model agent names resolve to their role on their stored model. | Opt-in: `experimental.acf_role_profiles` | V2-4, V2-71 |
| **Delegation governance.** The subagent tool takes `async`, per-turn task budgets (`task_budget` on an agent), a nesting limit (`experimental.subagent_depth`) and shared delegation guidance in its description. | Always on (limits configurable) | V2-4 |
| **Async subagent protocol.** A run waits while its async subagents still owe it a result; results are bounded to the run that asked; Stop stops the live branch; each failure is reported once; receipts and a status line show what is outstanding. | Opt-in: `experimental.subagent_attached_return` | V2-17 |
| **Attached background commands.** A subagent can hold until a background shell command it started reports back, instead of returning early. | Opt-in (same switch) | V2-29, V2-62 |
| **Interlink.** Top-level sessions on one service can message and task each other (`interlink` and `session_status` tools), with sender markers, reply tracking, a pending-asks list, limits, reset asks and reconciliation after Stop, undo or restart. A subagent may message its own parent (`interlink_parent`). | Opt-in: `experimental.interlink.enabled` | V2-68, V2-69, V2-70 |
| **Delegation cache hold.** While a parent waits on a subagent, its Anthropic prompt cache is kept warm for a bounded number of holds. | Opt-in: `experimental.cache_hold` | V2-31, V2-60 |
| **Codex Fast per conversation.** Fast mode is chosen per root conversation, with a TUI switch and badges, and passed to its subagents. | Opt-in: `experimental.fast_models` | V2-30 |

## Sessions window and terminal UI

| What it does | Status | Group |
|---|---|---|
| **Sessions window replaces the bottom panel.** One window with Sessions, Shell and Terminals views shows the conversation tree (agents, tasks, subagents) with activity order and dates; the footer counts running sessions and out-of-sight terminals. Upstream's bottom panel and the `session.subagents` setting are removed. | **Departure** | V2-18, V2-24, V2-36, V2-51 |
| Interlink partners in the Sessions window: sent and received rows with titles and click-through. | With Interlink | V2-69, V2-70 |
| Context gauge as a share of the model's input; questions and forms drawn over the panel; subagent cards with a one-line live status; scroll anchoring that keeps your place while content above changes. | Always on | V2-18, V2-21 |
| Optional wall clock and `Agent@project` in the prompt; a 12- or 24-hour clock everywhere. | Opt-in TUI settings | V2-18, V2-24 |
| Notice rows open to their full text on click. | Always on; `session.notices` toggles | V2-33 |
| Named subagent continuations, a quieter subagent header, one-row tool summaries, short model IDs at turn end, `agent:model` labels, per-folder unsent drafts. | Always on | V2-67, V2-71, V2-72 |

## Safety and recovery

| What it does | Status | Group |
|---|---|---|
| **Accepted-response tool gate.** A tool call runs only after the model response that issued it has finished and been accepted. A refused, failed or aborted response runs nothing, and its calls are recorded as not run. | **Departure** (always on) | V2-11 |
| **Content-filter recovery.** When a provider's content filter blocks a response, the session retries, then continues on a configured fallback model, telling the agent what happened. | Opt-in: `experimental.content_filter_fallback` | V2-11 |
| **Persistent retries.** Outages are retried on a doubling ladder (2 s to 256 s) until a configured give-up time, with a visible status. | Opt-in: `retry.persistent` | V2-7 |
| **Safer undo.** `/undo` and `/redo` check every path before anything changes and refuse the whole request, with the reason, when a path crosses into another repository or submodule, is or passes through a link, is a directory or is otherwise unsafe; "No files were changed" is then shown. Removal never deletes a directory, and a Windows case-only rename keeps the only copy. Snapshot capture failures are typed and shown, redo uses exact authority, and where files cannot be restored a separately labelled messages-only undo is offered. | Always on | V2-5, V2-19, V2-61 |
| Git child processes get a constructed environment rather than the caller's. | Always on | V2-1 |
| The model catalog survives a failed cache read. | Always on | V2-2 |
| Literal zero-width joiners survive restore paths; step-limit warnings keep the request intact. | Always on | V2-27 |

## Permissions

| What it does | Status | Group |
|---|---|---|
| Permission prompts show the plugin's or MCP server's request details. | Always on | V2-6 |
| Unanswered permission requests time out on their own clock; agents can petition for exact-scope access (`request_access`); a rejection can carry a reason and let the agent continue. | Opt-in: `experimental.permission_timeout`, `experimental.continue_loop_on_deny` | V2-16 |
| "Allow until server restart" as a tier between once and always; a Saved approvals view; confirmation before Always. | Always on | V2-65 |
| Named shell scopes are asked and saved exactly. | Always on | V2-14 |

## Shells and working folders

| What it does | Status | Group |
|---|---|---|
| Agent shells get an approved scratch folder as `TEMP`; reads there need no prompt; the first write elsewhere in system temp gets guidance. | Always on | V2-14 |
| An optional separate folder for agents' working files. | Opt-in: `experimental.work_dir` or `OPENCODE_WORK_DIR` | V2-14 |
| Services and respawns started from a source checkout keep their Bun runtime flags (`--cwd`, `--no-env-file`, `--no-install`), so a project's `.env` or `bunfig.toml` is never loaded by accident. | Always on | V2-35 |

## Model requests and caching

| What it does | Status | Group |
|---|---|---|
| **Stored notices.** Notices from the host and plugins (status, reminders) are stored as model input and never start a turn. Every model defaults to stored delivery; request-only delivery remains available per model. | **Departure**: per-model `settings.notices.requestOnly: "allow"` restores request-only | V2-10, V2-25, V2-64 |
| A configured Anthropic cache TTL is applied to every generated cache marker; cache breakpoints stay before request-only messages. | Applies when configured | V2-3, V2-13 |
| ChatGPT subscription usage figures (5-hour and weekly windows) from Core's own ChatGPT sign-in, without exposing the sign-in. | Always on (API: `experimental.usage.subscription`) | V2-66 |

## Context management API

ACF adds a Core context subsystem for context-management plugins. A plugin that registers as the context owner
manages every session it accepts; native compaction is turned off for those sessions and is handed back only on a
deliberate signal. Plugins get rendered owner records, readings, prepared and late hooks, an output-limit fit to the
owner's projection, user-only notes that never reach the model, exact incremental history reads, and export and
import that keep context. Without such a plugin, OpenCode compacts as upstream does.

| What it does | Status | Group |
|---|---|---|
| Context owner, gated compaction and handover | Plugin API | V2-38, V2-39, V2-42, V2-47, V2-48, V2-49, V2-50, V2-52, V2-53, V2-59 |
| Context gauge before the first reading | Plugin API | V2-45 |
| Stale-tool settlement reads only candidate or changed rows (performance) | Always on | V2-41, V2-54 |
| User-only notes | Plugin API | V2-55 |
| Output-limit fit to the owner's projection | Plugin API | V2-57 |

[ICM (Intelligent Context Management)](HUB-LINK-PLACEHOLDER) is ACF's context-management plugin and uses this API.

## Plugin API

| What it does | Status | Group |
|---|---|---|
| Integration actions, sign-in row edits, located integration updates; one grouped entry for a method's saved sign-ins | Plugin API | V2-8, V2-9 |
| Plugin session steps before a session is created and after a fork | Plugin API | V2-20 |
| Request tail for plugins; plugin-requested instruction refresh; true session date lines | Plugin API | V2-13, V2-34 |
| Incremental whole stored history with exact revisions | Plugin API | V2-22, V2-23, V2-26 |
| TUI: route titles, a clock value, pages beside the native sidebar, plugin-route tabs and saved-scope view | Plugin API | V2-40, V2-44, V2-46 |
| `x-opencode-no-load: 1` reads that never load optional enrichment | API | V2-43 |

## Moving from OpenCode v1

| What it does | Status | Group |
|---|---|---|
| The v1 importer keeps history faithfully: permissions translated fail-closed (unsupported legacy rules narrowed), attachments, compaction counters, interrupted assistants settled, imported reasoning kept; re-importing a context-managed session is refused. | Used when importing | V2-15, V2-28, V2-32, V2-56, V2-58, V2-61, V2-63 |
| v1 `mcp.<name> = { enabled }` entries toggle the server an earlier config document defines. | Always on | V2-15 |

## Not included

- Launchers, deployment scripts and private configuration from ACF's own installation.
- Sign-in add-ons that are not published.
- ACF's skills, agent prompts and guidance documents. They live in the ACF hub repository:
  HUB-LINK-PLACEHOLDER.
