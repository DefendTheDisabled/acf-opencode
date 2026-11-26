---
name: sub-instance-interlink
description: "OpenCode instance orchestration through the `oc-interlink-v2` CLI. Load before setting up an isolated OpenCode test home or reaching, observing or delegating work on a separately selected OpenCode service. Covers changed-build testing, tracked viewers, guarded retirement and exact-record recovery where supported. Carries exact instance/generation/owner/dependency handles, confirms admission, and refuses port-only stop authority."
---

# Instance Interlink

In one OpenCode v2 home, one service runs every project's sessions. An isolated test home uses a separate service, XDG roots and database so you can try a different build or configuration. `task --directory` puts work inside the named project's scope on the selected service.

Use it for:

- **Dev/test and calibration feedback loops** — load changed source or plugin state in a fresh process, observe it, fix, restart, and re-measure.
- **Cross-project tasking on a separate service or test home** — task another project's agents under that project's AGENTS.md, SAMS state, skills, and file scope.
- **Managed observability** — attach a visible TUI client to the exact session being driven.

Use your host's native subagent delegation for ordinary same-service work and the dedicated ACF skills for relay-file exchange or correspondence. A Partner or other subagent may drive its own isolated test home with this CLI when assigned that work, even without native Interlink. A direct message to your Principal when they are your parent, or to any other direct parent, belongs to `interlink_parent` where permitted; if it is unavailable, use your task return, not this CLI. Native `interlink` handles authorized contact between top-level peers on one service. This CLI does not substitute for missing native peer permission.

`isc write --wake` requests a pointer from ISC itself, not from this CLI. It follows the ISC commission and its wake rules; it grants no permission to use Interlink.

## OpenCode v2

Use `oc-interlink-v2.ts` in this skill's directory (`$IL2`) with its adjacent `bunfig.toml` (`$ILCFG`). It reaches a session by ID and never starts, restarts or stops an unowned home's service. For an owned scratch home, invoke the driver in the source tree you want to run; a launch receipt distinguishes clean, dirty and no-Git source. Use the exact driver copy in the receipt for that generation. See **Owned scratch homes** in `references/instance-lifecycle-v2.md`.

In the PowerShell examples, set `$IL2` to the driver's absolute path and `$ILCFG` to `Join-Path (Split-Path -Parent $IL2) 'bunfig.toml'`. See [Source and Bun for local launches](references/instance-lifecycle-v2.md#source-and-bun-for-local-launches) for the Bun requirement.

```powershell
bun "--config=$ILCFG" --no-env-file --no-install $IL2 send --session $SID '…'              # a message: taken in at the session's next step, busy or not
bun "--config=$ILCFG" --no-env-file --no-install $IL2 task --session $SID --async '…'      # new work: waits until the session is idle
bun "--config=$ILCFG" --no-env-file --no-install $IL2 task --directory $DIR --async '…'    # new work in a new root session of that project
bun "--config=$ILCFG" --no-env-file --no-install $IL2 collect --session $SID --message $MID --wait 600 --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 busy --session $SID --message $MID --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 status --json
```

It uses your own home when run inside your turn on a v2 home; from anywhere else, pass the `--service-file` every receipt prints. Never resend under a new message ID: on `admission: "unknown"`, follow the receipt's `next`. Messaging a session you did not start, or a subagent, needs your commission's permission. Viewers, scratch homes for dev/test and the other v2 mechanics: `references/instance-lifecycle-v2.md`.

## Permanent trust boundary

The lifecycle protocol is scoped to a **single user, loopback-only endpoints, and cooperating agents**, not hostile-local-process authentication. Discovery redacts creator handles; raw lease files still contain them. Do not reconstruct ownership from a lease file.

On a v2 home every agent shares the service's one password, so this boundary is one of conduct, not access: Interlink offers messaging, reading and interrupting a session's turn. The lifecycle safeguards below govern owned scratch homes; a scratch home keeps no record of sent work, so its in-use report lists viewers, running sessions and unknown states. A new headless scratch service has class `agent-task`; handoff makes it permanently shared.

The server cannot enumerate arbitrary attached TUI clients or tell whether a user is reading an idle window. Safety comes from:

1. **Exact target** — home + instance + generation, verified process/start/listener, and home and port locks; never port alone.
2. **Who may stop it** — only the creator of a headless, unhanded-over `agent-task`, holding its own creating receipt while no nonreleased client remains on it, needs no ask. Recover that receipt from your own session history, never discovery or lease files. Every other managed case needs the user's yes and `--reason 'user-approved: …'` alone, not `--owner`; the creator need not be the caller. If the user declared themselves unavailable, investigate whether to wait or act and report afterwards. Never ask the user to run a script or type confirmation. An unrecoverable handle follows the ask/unavailable rule.
3. **In-use report** — open viewers, running sessions and unknown states are reported. Stopping over them requires the exact current items in `--accept`, `--accept-active` and `--accept-incomplete`; these grant no authority or bypass of identity/health.
4. **Proof-based cleanup** — any agent may clear a positively dead record, or a dependency proved finished or whose client processes are proved dead, without asking. Cleanup kills nothing.

Managed `watch` needs no handoff. Reuse returns `owner:null`; it grants no creator handle and does not reload changed config or plugins. An owned scratch home's handoff is permanent and stopping it afterwards takes `--reason`, even for its creator. The unavailable path uses `--reason 'user-unavailable: <declaration and why acting now serves the work>'`. Reasons are agent statements, not verified consent. Acceptance grants no authority or identity bypass; never kill a terminal host, process name or port range. OpenCode's own `service stop` stops the service registered under the invoking shell's `XDG_STATE_HOME` (or its default when unset), whatever home Interlink selects: from your agent shell, normally the service your own session runs on. On Windows it ends that process without a graceful shutdown.

## Identity in JSON session reads

`sessions --json`, `where --json` and `busy --json` include the native session's selected `agent` and `model` (`{providerID,id,variant?}`), with `agentReason` and `modelReason`. Missing selections are `null` with `no-agent-in-session` / `no-model-in-session`; an unavailable queried record fails the query, and known values have a null reason. They use session records already read: **identity adds no extra HTTP or transcript reads**. These labels are current selections, not the sender header's last-observed model, title parsing, authenticated identity or execution ownership. `where`/`busy` label the requested session, not its root. Session lists keep native pages/cursors and the single-home boundary.

### Activity in sessions rows

Each `sessions --json` row adds `activity:{state,reason,scope}` from at most one extra status-map GET per nonempty list; an unavailable/malformed map yields `unknown` with `status-unavailable`, preserving the fetched rows. `scope:{endpoint}` names the selected service: its home-wide running set produces `running` or `idle`, with `home-wide-running-set`; idle describes the session itself, not its family. An incomplete session page does not imply `Waiting on N`. These are sampled observations, not routing, presence or lifecycle authority. No per-row queries are added.

## Focus an existing watch

`focus` uses watch's home/service-file and session selectors but needs no owner or client build. It resolves the requested child's root, as watch does. It checks nonreleased matching marks newest-first, skipping one only after both exact runner and client identities are positively dead or reused in two observations. It does not fall back to `watch` or change any server/dependency state.

The receipt is `focused` (foreground verified), `not-open` (no matching mark, or all positively closed), `stale-record` (starting, unfocusable or uncertain identity: see its evidence and dependency state), or `not-raised` (launch/foreground not confirmed). `closedDependencies` and `repair` identify proved-closed marks without releasing them. Only `not-open` offers a clean choice to invoke `watch`; do not turn legacy/unknown evidence into duplicate viewers. A timed-out launcher has unknown outcome and may still act. Other platforms return `unsupported: <platform>` without a Windows action.

New WT watches have a private unique name and recorded handle/terminal PID/birth, checked alongside the live runner and client. Windows raises tab 0; a minimized watch gets restore then focus. Do not rename these windows, move their tabs or add tabs. A window closing between the last check and WT's dispatch remains an OS race: WT may open an empty replacement window; its visibility is unqualified. An absolute no-new-window guarantee is **not** established. Use focus only for the user's click or explicit request, never on an agent's own initiative. Focus grants no stop authority.

## Orchestration modes

| Mode | Driver blocks? | Watches? | Use when |
|---|---|---|---|
| Sync return | Yes | Optional/default for attended `task` | Result gates the next step |
| Async detached | No | No | Independent work; collect later |
| Async supervised | No | Yes | Long/risky run where intervention may save work |

On v2, scratch homes included, a busy session takes a message at its next step and queues a new task, so there is no one-in-flight-prompt limit. Across different sessions, concurrency is permitted. On timeout or ambiguity, collect/read—never resend under a new ID. For a same-ID `--message-id` resend, follow the receipt's `next` under **OpenCode v2** and the reference's **Sending** section. Keep your own list of fired tasks and their receipts, and collect each before ending.

## Cross-project scoping

`--directory` names the exact project root for session creation and its agents, SAMS injection, and file/shell tools. A session command needs no `--directory`; given, it only checks the session's project. `task --directory` names a new session's project. Interlink never moves an existing session.

`send`/`task` head the delivered text with `«interlink message from agent[:model]@project:session»`. A full identity comes from the caller's `OPENCODE_SESSION_ID` proved running on its own home: agent, project and model come from the **sender's** record and recent messages, never the destination's `--session`, `--agent` or `--model`. Project naming follows SAMS's stored project name then path-component fallback; an unresolved model is omitted. No session hint gives `(no session)`; an unresolved known caller gives `(unresolved sender ses_…)`, never a guessed creator. Without `OPENCODE_SESSION_ID`, conflicting `ISC_SESSION` / `ICM_SESSION_ID` values refuse before submission; an invalid chosen ID or mismatched native session record also refuses. This is cooperating host-context attribution, not authentication against a forged environment.

`--from 'Agent@project'` remains an optional human-readable **free-text label**, shown separately on one line with header delimiters neutralized. Even a UUID-looking label cannot select or replace the sender identity; neither the label nor the header grants authority. V2 sessions keep their own selection natively; explicit selection flags follow the reference's **Sending** rules.

## Interrupt

`interrupt --session <id>` stops that session's current turn and its running subagents in one step through OpenCode's stable interrupt route. It exists for the user's console: **agents do not run it**, including on their own subagents, until native multi-caller provides that control. It stops no server and closes no window. V2 keeps queued prompts parked and may resume waiting steering input at once. `stopped` and `not-running` are observations, not proof of cause; `active` means activity was still observed after the request. On `unknown`, inspect before asking again. An interrupted turn can leave a `collect` unresolved and ISC's idle time unknown.

## Dev/test feedback loops

Use an owned scratch home for changed runtime code on a supported platform. Task an agent to run the real behaviour, collect every turn, then retire under **Who may stop it** and serve a new generation to load the next change. Changed config or plugins are not reloaded by reuse (`owner:null`). The creating receipt permits creator retirement only once no nonreleased client remains; otherwise the reason/acceptance path applies. See **Owned scratch homes** in `references/instance-lifecycle-v2.md` for setup and a local model for tests without credentials.

## Diagnosing a quiet session — preserve epistemic limits

Before calling an interlinked session stalled, failed, or complete:

1. send nothing more to it while diagnosing;
2. carry the receipt's service file, session and message handles, plus a scratch home's instance and generation;
3. run read-only `inspect --session SID` with those selectors;
4. interpret bounded scan coverage literally;
5. treat unresolved ToolParts as persisted facts, not automatic liveness;
6. follow only source-confirmed Task linkage; v2 turn closure, independent-input ties and `terminal-merged`/`terminal-detached` proofs are defined in the reference's **Collecting and checking** section;
7. treat `busy`/`retry` as positive process-local activity;
8. treat status absence, silence, and one timeout as non-evidence;
9. read, collect, inspect, watch, or ask—do not blindly resend.

| Classification | Minimum positive evidence | What does **not** establish it | Action |
|---|---|---|---|
| `WAITING_ON_DELEGATION` | Unresolved Task fact **plus exact linked child currently `busy`/`retry`** | Unresolved part + busy parent, title, call ID, historical child | Wait/read/inspect/watch; do not send parent |
| `WORKING` | Parent `busy`/`retry` or direct current progress, unless stronger delegation threshold is met | Healthy server or message count alone | Continue collection; say invocation liveness unverified when appropriate |
| `UNKNOWN` | Evidence incomplete, contradictory, unavailable, stale-possible, or scan-limited | Silence, timeout, status-map absence | Preserve session; broaden bounded observation or ask |
| `STALLED/FAILED` | Explicit assistant terminal error, terminating tool/Task failure, or breached declared liveness threshold with no live evidence | One failed ToolPart, duration estimate, unresolved Task + busy parent | Name failed layer and escalate |
| `COMPLETED` | Completed assistant return or terminal Task result collected normally | Silence or status-map absence | Collect canonical result; completion releases the dependency, not stop authority |

## Watch-window terminal

Tracked viewers use Windows Terminal (`wt`), the default when no terminal option is set. If it is unavailable or the user's preference does not allow it, continue headless; do not open a substitute window.

Managed scratch lifecycle and HTTP commands cover Windows and Linux (Ubuntu 24.04 on WSL2 with native Linux Bun). Tracked viewers, `watch`, `focus` and `repair-dependency` are Windows-only. On Linux use `--headless` or `--async` for a task: the ordinary synchronous task defaults to a managed watch and is unsupported there. An operator can attach a native client in their own Linux terminal as described in the reference; it is not a tracked viewer or evidence of an Interlink viewer acknowledgment or blocker. Linux retirement is graceful only: if exit cannot be proved, the generation stays held for its owner.

## Error recovery

V2 marks only `agents` and exact-session metadata GETs and classifies their own replies, without a capability probe; authenticated `/api/info` identity checks are unchanged. Its optional JSON `noLoad` covers attempted marked reads only: `true` when every reply acknowledges, `false` when a reply does not, or `null` when unanswered reads leave the guarantee unknown. Ordinary database pages are already non-loading and unmarked. An exact echo acknowledges no-load handling, not success or readiness. A reply without acknowledgment retains legacy handling and may have loaded the project, never triggering a retry. Failed reads remain unavailable, not idle.

| Condition | Response |
|---|---|
| No-load observation unavailable, malformed or failed, including `native HTTP 503 (/api/agent)` | Unknown is not idle. Repeat a bounded observation for a transient failure or report the named scope to whoever directs that session/project; do not task, attach or launch merely to force an observation. Pass `--directory` for `agents`. Deliberately chosen work/opening actions retain their existing authority and may initialize their chosen project. |
| Scratch home's expected instance/generation missing or changed (an unowned home's restarted service is the same home) | Refuse before HTTP/mutation; rediscover, never adopt replacement |
| `admission: "unknown"` (exit 1) | Follow the receipt's `next`; never resend under a new message ID |
| Watch spawn/cleanup ambiguous | Keep the mark; repair requires exact runner-and-child death proof; stop acceptance is a different disposition |
| Reuse returns `owner:null`, creating receipt is unrecoverable, or a handed-off generation | Reason alone follows **Who may stop it**; discovery cannot restore the handle |
| Owner stop selects a nonreleased managed client | Creator-only retirement refuses; use reason alone under **Who may stop it**, with exact acceptance; do not add it to `--owner` |
| Open viewers, running sessions or unknown states | Exact items are reported; stopping over them requires exact acceptance and separate authority |
| Identity/listener/health/process/record/lock probe fails | Refuse; acceptance cannot bypass a hard target guard |
| Recorded scratch generation is positively dead with zero listeners | Any agent may `recover-instance`; exact-generation cleanup only, no disposal or kill |
| Empty/malformed lock or ambiguous creator claim | Preserve evidence; never reclaim by age or infer ownership from discovery |
| HTTP 401 | Use the selected home's matching registration; port-only diagnostics read `OPENCODE_PASSWORD`, then `OPENCODE_SERVER_PASSWORD` |
| Suspected split: one session or its subagents reported busy by two services, duplicate callbacks, or alternating ICM context figures | Send nothing more to that session or its subagents. Report the evidence to whoever directs the session and to the user. Stopping a loop is theirs to direct, through its exact service and session, never by killing a process |

## Reference

- V2 mechanics, collecting and scratch homes: [`references/instance-lifecycle-v2.md`](references/instance-lifecycle-v2.md)
- Implementation: `oc-interlink-v2.ts`, `v2/`; shared viewer focus: `watch-window.ts`
- Fixture suites: `oc-interlink-v2*.test.ts`, `watch-window.test.ts`, `v2/test/loopback-model.test.ts`
