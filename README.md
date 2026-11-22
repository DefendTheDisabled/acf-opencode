# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not built by the OpenCode team and is
not affiliated with it.**

<a href="https://opencode.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg">
    <img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20">
  </picture>
</a>

Agentic Collaboration Framework for OpenCode (ACF-OC, repository `acf-opencode`) is the version of OpenCode, the open
source AI coding agent, that the Agentic Collaboration Framework (ACF) runs on: OpenCode v2 with the changes ACF's work
needed. ACF runs teams of AI agents on long-horizon, multi-step work. A lead agent plans the work and delegates parts of
it to subagents that research, review and build, often several at once and several levels deep. Lead agents in other
sessions and projects hand each other work, and the work goes on for hours, including while the user is away. ACF's
other parts, its agent roles, protocols and plugins, live in their own repositories (see _Part of ACF_); this repository
is the OpenCode they run on, and it also runs without them.

That kind of work exposed limits in OpenCode. A subagent's final answer might never reach the agent that asked for it.
An unanswered permission request left every agent depending on it waiting until someone came back. A short provider
outage could use up the retries and end a turn nobody was watching. Two things were missing altogether: a way for lead
agents in different sessions to give each other work inside OpenCode, and built-in support for saving and applying a
context-management plugin's decisions about what the model sees, so that a plugin such as ICM can supersede automatic
compaction. This fork addresses those cases, some through opt-in settings, and adds what was missing.

ACF changes OpenCode's behaviour only where safety or a needed feature requires it. Many changes stay off until a
setting turns them on, and ACF's configuration template turns several of them on; others do nothing until a plugin uses
them. [ACF-CHANGES.md](ACF-CHANGES.md) describes the main changes, their defaults and how they differ from upstream.
Work a plugin can do stays in a plugin, and a change to OpenCode itself has to be worth carrying through every upstream
merge. Many of these changes began as patches that ACF's agents used daily on OpenCode 1.x. To try the fork, start at
[Requirements](#requirements).

## What ACF adds

Each feature below has one of five statuses:

- _On by default_: active without any setting. The entry says how it differs from upstream.
- _On in ACF's configuration_: off by default, and turned on by ACF's [configuration
  template](acf/config/opencode.example.jsonc). The template applies only when you use it as your configuration (see
  _Configure_).
- _Off unless you turn it on_: off by default and in the template.
- _For plugins_: does nothing until a plugin uses it.
- _Separate tool_: not part of OpenCode; you install it and run ACF through it.

| Feature | What it does | Status |
| --- | --- | --- |
| [Async subagent protocol](#async-subagent-protocol) | A subagent that waits on its own background subagents yields instead of returning its waiting message as its answer; Stop reaches them too | On by default (no switch) |
| [Model profiles](#model-profiles) | A caller can pick one of the target agent's named models for each task | On in ACF's configuration |
| [Interlink](#interlink) | Top-level sessions on one OpenCode service task and message each other, with tracked replies | On in ACF's configuration |
| [Sessions window](#sessions-window) | One view of the session tree, with what is waiting for you | On by default |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response) | OpenCode waits for a response to finish normally before starting the tools it controls | On by default |
| [Safer undo](#safer-undo) | Undo deletes only individual files, never directories, and won't restore files across a failed snapshot | On by default |
| [Permission prompts that show the request](#permission-prompts-that-show-the-request) | The fallback permission prompt shows the details supplied with plugin and MCP requests; the full TUI lists saved approvals | On by default |
| [A busy service is waited for](#a-busy-service-is-waited-for) | A window or command waits for a busy background service instead of ending it, and a failed reload keeps its session tab open | On by default |
| [Permission request timeouts](#permission-request-timeouts) | Unanswered tool permission requests can expire, so work can continue | On in ACF's configuration |
| [Persistent retries](#persistent-retries) | Longer retry waits give a provider outage more time to clear | On by default |
| [Content-filter recovery](#content-filter-recovery) | OpenCode can retry the request after a `content-filter` finish and switch to a configured fallback after repeated blocks | Off unless you turn it on |
| [Stored notices](#stored-notices) | Supported notices are stored as messages in the conversation, removing one cause of invalidated thinking blocks on Claude models and of prompt-cache misses on GPT models | On by default |
| [MCP boot wait](#mcp-boot-wait) | An existing conversation can wait for slow MCP servers to connect, so missing tools at startup don't needlessly invalidate its cached prompt or preserved thinking | On by default for sessions with recorded model usage |
| [Delegation cache keep-alive](#delegation-cache-keep-alive) | Re-sending a waiting agent's last eligible request can keep its prompt cache alive while it waits for subagents, so resuming need not write it again | Off unless you turn it on |
| [Context-management API](#context-management-api) | OpenCode saves and applies a context plugin's decisions for the sessions it manages | For plugins |
| [Click a path to show it](#click-a-path-to-show-it) | A plain click on a full file path in a reply shows that file selected in your file manager; nothing runs until you click | On by default |
| [Update and rollback launcher](#update-and-rollback-launcher) | Prepare a release or your own build while you keep working, switch to it with one command, and go back with one | Separate tool |

The incidents and figures below come from ACF's own records of its work; [ACF-CHANGES.md](ACF-CHANGES.md) gives each
with the change it prompted. Its _Plugin API_ section lists what ACF adds for plugin authors; TUI plugins should read
`ctx.client` when they call it, because it follows a managed reconnect.

### Delegation and coordination

#### Async subagent protocol

_Always on; there is no switch._ ACF's subagents often start subagents of their own in the background and keep working
while those run; in a 14-day sample on ACF's OpenCode 1.x build, subagents made 1,792 asynchronous delegation calls. In
upstream OpenCode v2.2.5, when such a subagent ends its turn to wait for its background subagents, its caller receives
that waiting message as the subagent's answer, and the answer the subagent writes once their results arrive is not
forwarded (upstream issue [#48826](https://github.com/anomalyco/opencode/issues/48826)). Upstream fixed that lost answer
in v2.3.0 with a different design: a subagent reports to its caller each time it goes idle, and an interim report is
labelled as still running. With ACF's protocol, a turn that ends while the subagent's background subagents still owe
results is a _yield_, not a reply: the call does not complete, the run stays open while those results are owed, and the
answer the subagent writes after they arrive is the one returned. Stop is a separate difference: upstream's interrupt
stops only the session it is given and, by design, leaves its background subagents running; in this fork, stopping a
session also stops the subagents running under it. The subagent tool explains the yield rule to the agents, and a status
line tells a subagent when every async subagent of its current run has reported. A background shell command that a
subagent starts with `attach: true` holds it the same way.

#### Model profiles

_On in ACF's configuration: an agent uses profiles once its configuration lists them, and the template lists example
profiles to fill in._ For a given target agent, stock OpenCode has one configured default model. Its subagent tool tells
the caller to override that target's model only when the user explicitly asks, using a full provider and model
identifier. In this fork an agent's configuration can list named model profiles, for example one from Anthropic and one
from OpenAI, and the caller can pick one of that agent's profiles by name or use its default: a smaller model for
routine work, a stronger one when the stakes are high, or, for a review, a model from a different family than the
author's. Profiles alone give only this choice. ACF's role features, model-specific sections in an agent's prompt,
per-model permission rules and retired agent IDs, turn on for the whole configuration once it declares one of them
anywhere; then every agent, including one that declares none, gets role semantics (see
[ACF-CHANGES.md](ACF-CHANGES.md)).

#### Interlink

_On in ACF's configuration (`interlink.enabled`)._ Interlink makes the top-level sessions on one OpenCode service peers
when it is on for both; a `--standalone` run is outside the service. A lead agent tasks or messages another session's
lead with one call to the Interlink tool (`interlink`). A task expects an answer, which comes back through the Interlink
tool as a tracked reply; a message informs and needs none. OpenCode stamps each delivery with its sender and time, keeps
the list of tasks still owed, and reconciles it after Stop, undo or a restart. By default a message can reach a busy
agent between its model requests and a task waits until the agent's current turn ends; the sender can choose either
delivery. The `session_status` tool shows an agent the sessions it may contact and its open tasks; per-turn and per-pair
limits keep an exchange from running away, the pair limit by asking you before it goes on; and permission rules decide
which agents may reach which. A subagent that can delegate can message its own parent with the `interlink_parent` tool.
While Interlink is on, input from your terminal, a script or another client carries a label naming the origin it states,
so agents can tell it from each other's messages; the label marks origin, it does not authenticate it
(`interlink.marker: false` turns it off).

_Off by default (`interlink.user_tasks`); ACF's example configuration turns it on._ An agent can send you a **User
Task** when it needs a decision that is yours or input it cannot continue without. It explains in its own message, then
sends a short subject pointing at that message. Every open User Task on the service is listed for you: the palette's
*User Tasks* (or `keybinds."session.user_tasks"`), a count on the home screen and a strip above the prompt in each
session view. Choosing one opens its session at that message, and your next reply there from the terminal closes the
task you chose, while User Tasks are on in that session's project; a reply from Mini or the web app closes nothing.
The agent sees which of its User Tasks are still open, and can close one it no longer needs. Turned off after use, the
setting stops new User Tasks and stops replies closing them; tasks already sent stay listed, and the agent can still
close them.

This is what lets ACF work as a team of leads rather than one hierarchy under one session. Leads in different projects,
each with its own context and state, hand each other work and get answers back while their own work goes on. This
release's preparation was coordinated that way, across ACF's component projects. Stock OpenCode's delegation reaches
only a session's own subagents. Before Interlink, ACF's leads used an external messaging script that could not see a
session stop, its work undone or OpenCode restart, and that came with a long written procedure.

The fork also ships the `/sub-instance-interlink` skill with its command-line client, in `acf/skills`. Agents use it to
reach a session by its ID, on their own service or on another one, and to set up and retire isolated test homes for
trying a changed build; it works without native Interlink and grants no Interlink permission. The first-run guide's
registration step lists `acf/skills` in a new home's `skills`; for an existing home, add the checkout's absolute
`acf/skills` path to `skills` yourself. A home run through the [launcher](#update-and-rollback-launcher) needs neither
step: the launcher adds the current build's `acf/skills` each time it starts ACF.

_In development: Interlink networking._ Its design is approved, and its first phase is being built: it links separate
OpenCode homes, each running its own service, on one computer, over loopback with mutual TLS. It is not part of this
release; it lands in a later one, after two-home tests pass on Windows and WSL and a field test is done. Later phases,
the same owner's other machines and then team networks, are direction only.

For a shared plan, a message log and reservations of machine time among cooperating sessions, ACF uses ISC (see _Part
of ACF_).

#### Sessions window

_On by default in the full TUI (not `mini`); it replaces upstream's bottom panel._ When many agents work at once, you
need to see what each is doing and which one is waiting for you. Stock OpenCode 2's panel lists either the running or
the inactive subagents of a session, up to five rows high, without the session at the top. ACF's Sessions window shows
the session tree, from the top session through its agents' tasks and subagents, ordered by recent activity, and marks
sessions with a permission request or question waiting for you. Its other views list the background shell commands of
the session and its subagents, and the current session's terminals. You can stop a running subagent or command from the
window. Separately, the sidebar toggle (`<leader>b`) is per window; Settings → Sidebar sets the default for every
window.

### Safety

#### Tools wait for a finished response

_On by default._ Stock OpenCode starts a response's tool calls, such as a shell command or a subagent task, while the
response is still streaming. ACF's OpenCode 1.x build did the same. In October 2026 a provider refused one response
within seconds, but OpenCode learned of it only when the subagent task the response had started finished, about 54
minutes later. Because that response was recorded as refused, the task's result was left out of later requests to the
model, and when the session was told to continue, the lead agent ran the task again. In this fork, tools that OpenCode
itself starts from a response wait until the response has finished normally; if it is refused, fails or is stopped, they
never run and are recorded as not run. Tools that the provider executes or drives itself, such as server-side tools, are
not covered.

#### Safer undo

_On by default; some undo requests that upstream would carry out are refused._ OpenCode snapshots your files as agents
work, so that `/undo` can put them back. When undo has to remove a path the snapshot does not have, stock OpenCode 2
deletes it recursively, which can erase a directory and any Git repositories inside it. A failed snapshot could also go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a reserved device name on Windows, made the
snapshot step fail without a warning. While it failed, that project's snapshots kept old content, and restoring from
them put files back to versions about two weeks old. In this fork undo and redo check every selected path first and
refuse the whole request if any path is unsafe, such as a directory, a symbolic link or junction, or a path inside
another repository. They remove only individual files absent from the snapshot. A failed snapshot is reported in the
conversation, and undo refuses to restore files across that gap. A messages-only undo, where OpenCode offers one, does
not restore files from the history it undoes.

#### Permission prompts that show the request

_On by default._ A plugin can send details with a permission request, such as what it will do and why; for an MCP tool,
OpenCode includes the tool's arguments. Stock OpenCode 2's fallback permission prompt, which shows requests that have no
presentation of their own, shows only the tool name: a request from ACF's state plugin (SAMS) to run database
maintenance shows as `Call tool sams_sql:maintenance`, without the reason, the table, the expected number of rows or the
SQL. This fork's fallback prompt also shows the details supplied with the request. The full TUI also offers _Allow until
restart_ (until OpenCode's background service restarts) for requests whose scope can be saved, asks you to confirm
_Always allow_, and has a Saved approvals view to review and remove what _Always allow_ saved for a project; upstream's
TUI has no such view.

#### A busy service is waited for

_On by default; departs from upstream._ The windows, agents and commands connected to OpenCode's managed background
service share it, and while one piece of work holds the service's thread, it answers no one. Stock OpenCode v2.2.5
treats about six seconds without an answer as a dead service: a window or command that connects then, including a window
reconnecting after 45 seconds without stream data, stops the service and starts another, which interrupts every running
session and loses its persistent terminals. Upstream issue [#64274](https://github.com/anomalyco/opencode/issues/64274)
reports this. In this fork no window or command ends a service for being silent. A window keeps reconnecting until the
service answers; a command waits through about three minutes of silence, then reports that the service may be busy and
was left running, and names `service restart` for when you choose to replace it. Apart from replacing a settled service
of another version, a new service starts only when none is registered or the registered address refuses connections.
When a session fails to reload, its tab stays open with a notice instead of closing, and a failed page of older history
says so. Two local diagnostics come with this: a service started by the CLI or its TUI keeps its error output in
`service-output.log`, and the service logs event-loop delays of a second or more, with the work it had recorded as
running. _Troubleshooting_ covers the messages you may see.

### Unattended work

#### Permission request timeouts

_On in ACF's configuration, after 10 minutes._ While a tool waits for permission, its agent stops, and so does every
agent waiting on its result. Stock OpenCode 2 has no timeout for a permission request, so if you are away the work waits
until you return, even when no window is showing the request. In ACF's use on OpenCode 1.x, most such requests were ones
the user did not want to grant, usually for malformed paths. In this fork an unanswered tool permission request expires
after the set time, and the agent can continue without that access. For a request to use a folder outside the project,
it is told which folders its rules already allow, so it can correct a mistyped path. If it needs the same access, it can
raise the request again with the `request_access` tool, giving its reason; that request waits for your answer with no
time limit.

#### Persistent retries

_On by default; `retry.persistent: false` restores the standard policy._ When a request keeps failing and the provider
gives no wait time, stock OpenCode waits about 84 seconds in all if it uses all ten of its standard retries, then ends
the turn. That suits a chat someone is watching. In unattended work a short outage can use up those retries, and a lead
agent waiting on that subagent is left without its result. Persistent retries use exponential backoff, with nominal
delays (before jitter) from 2 seconds to about 4 minutes and up to eight retries in an outage streak: about eight and a
half minutes of scheduled waits if all eight are used, against about 84 seconds for stock's schedule. Retrying an
incomplete response resets the outage retry count. So does a wait that a provider plugin explicitly identifies as a
usage-limit wait and supplies a delay for. A separate time limit (3 hours by default, 15 minutes in ACF's template)
starts at the first retryable outage failure and is checked at later failures rather than enforced as a deadline. On an
outage failure, OpenCode stops retrying and returns the error if all eight retries in that streak have already been used
or the outage time budget has expired.

#### Content-filter recovery

_Off unless you turn it on; the omission of refused responses described below is always on._ A provider can end a
response with a content-filter finish reason. Stock OpenCode then ends the turn, and inside delegated work the lead
agent waiting on that subagent does not get its result. In this fork, OpenCode omits a response recorded as a
content-filter refusal when it serializes session history for later model requests, even when recovery is off. With
recovery configured for a model, OpenCode can tell the agent and retry, and after repeated blocks it can switch to the
fallback model you paired with it. Only a response with a `content-filter` finish reason takes this recovery path. A
content-policy error does not, whether the provider rejects the request itself or blocks the reply. The template leaves
recovery off because the fallback model is yours to choose.

### Model requests and context

#### Stored notices

_On by default; a model can opt back into request-only notices in its settings._ OpenCode and its plugins add short
notices for the model: status lines, reminders and warnings. Stock OpenCode can add a notice to one request without
saving it, and moving or omitting such a notice in later requests can interfere with two provider features. The main one
is Anthropic's [preserved thinking][preserved-thinking]: when a request to a Claude model that uses it sends earlier
thinking blocks back, Anthropic runs a prefix check on each block, which fails if the system prompt, the tools or an
earlier message changed after the model wrote the block. Moving or removing an earlier notice is such a change;
depending on the model and settings, the API then rejects the request, drops the block, or gives the model reasoning
about content that has since changed. The other is OpenAI's prompt caching, which can reuse a matching cached prefix
from an earlier request: in one GPT session on ACF's OpenCode 1.x build, follow-up requests reused only a 37,120-token
prefix while notices were added to each request without being stored; once notices were stored, the next request reused
272,128 of the preceding request's 272,255 tokens. In this fork OpenCode stores supported built-in notices and plugin
notices with valid `stored_notice` metadata as messages where they occur in the conversation. Unless a model has opted
back into request-only notices, OpenCode removes request-only text that an external plugin adds to a session's model
requests through its `context` hook, and warns when it does.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### MCP boot wait

_On by default for sessions with recorded model usage._ When a project starts after a service restart or is reopened
after idle eviction, its MCP servers connect in the background. If a model request goes out before they are ready,
the missing tools can invalidate the session's cached prompt prefix and Claude's [preserved thinking][preserved-thinking].
A new chat has no earlier reply to protect, so its first request keeps upstream's two-second grace. The longer wait uses
recorded token usage from earlier requests, including title generation and compaction, not a count of saved replies.
Sessions without recorded usage, including a fork that has not yet recorded its own usage, keep the two-second grace.

For a qualifying session, a request can wait up to 15 seconds from the start of the project's first connection attempts,
not 15 seconds per server or per request. It proceeds once those servers connect or fail. Disabled servers do not hold
it up, and a later reconnect still gets two seconds. If time runs out, the request goes ahead with tools that are ready.
Set top-level `mcp_boot_wait_ms` to change the cap; `0` through `2000` turn off the extension without shortening the
two-second grace. Use a nonnegative whole number. The setting is read when the project starts, and does not change
any server's connection timeout.

#### Delegation cache keep-alive

_Off unless you turn it on with `cache_hold.enabled`; `agents.<name>.cache_hold` turns it on or off for one
agent._ At [Claude API prices](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing), a cache
read costs a tenth of the base input price or less, depending on the model, and a one-hour cache write costs twice the
base input price. The Claude API defaults to a five-minute TTL and supports a one-hour TTL. Subagent work can outlast
the five-minute default TTL; in ACF's own use it has stayed outstanding for more than an hour. When the waiting agent
resumes after the cache expires, a long prompt prefix, in ACF's use often hundreds of thousands of tokens, may have to
be written into the cache again. With this feature on, while an agent waits on a subagent, OpenCode sends a _hold_
before the cache expires: the agent's last eligible request again, with a short ping added, every 50 minutes by default
and up to three times per wait, so the provider can read the prefix from the cache and keep it. Holds require OpenCode's
native HTTP transport (not WebSocket), a supported request format, and explicit cache breakpoints whose TTLs exceed the
hold interval. Five-minute breakpoints do not qualify at the default 50-minute interval. Set
`providers.<id>.settings.cache.ttl` to `"1h"` to request a one-hour TTL on supported breakpoints. At the default INFO
level, look for `prompt-cache-hold` in the service log (`acf debug paths log` prints its directory). `event=armed`
confirms OpenCode captured a native HTTP request for a possible hold; its absence does not identify the transport.
`event=read` records a full cache read, `event=miss` means a full read was not verified, and `event=declined` means the
hold was not sent. OpenCode skips requests with server-side tools or other recognized options that can start additional
work at the provider. It checks the hold response for cache usage and discards the reply content. The formats held are
Anthropic Messages (Anthropic's API and Claude on Vertex), Amazon Bedrock Converse and OpenRouter Chat. The `anthropic`
provider on Anthropic Messages needs no separate provider opt-in; other provider IDs, including Anthropic-compatible
gateways, must each be enabled with `cache_hold.providers.<id>.enabled`. OpenAI requests are not held;
support for caches without explicit breakpoints is planned. A hold goes only to the destination of the request it
repeats, with its authentication applied afresh. Each hold is a real request, billed or counted against usage limits
like other requests. Even on a full cache hit, usage includes the cached prefix read, any uncached input (including the
ping), and the generated output. A hold is an attempt, not a guaranteed cache hit: it can spare a cache write when the
agent resumes after the cache would otherwise have expired, and it costs extra when it does not. The net effect on cost
is not yet quantitatively measured.

#### Context-management API

_For plugins; ACF's ICM plugin (Intelligent Context Management) uses it._ Long agent sessions outgrow the model's
context window. Stock OpenCode's answer is compaction: by default, a summary of the older conversation plus recent
message text, sized against a configurable token target. With ICM, the agent running the session manages its own
context: it decides how parts of its conversation are shown to the model, for example 200 messages as a summary or a
long tool output as a short note, and ICM records those decisions, while the stored conversation stays as it was. For
the sessions it manages, ICM supersedes automatic compaction. OpenCode had no built-in way to save and apply such
decisions. ICM's first version for OpenCode 2 worked around that by repeating OpenCode's whole conversion of the
conversation into a request on every model call, about 2.4 seconds at 20,000 messages; `/compact` brought back what ICM
had removed from view; and undo, forking a session or a restart could lose its decisions. The API lets a plugin take
ownership of a session's context: OpenCode saves the plugin's decisions with the session and applies them when it
prepares each request. Native compaction stays off while a plugin manages a session. When preparing the session,
OpenCode can hand it back to native compaction if the plugin declines it or OpenCode confirms the plugin was disabled or
removed; a load failure alone does not hand it back.

### In the terminal interface

#### Click a path to show it

_On by default in the full TUI._ Agents' replies often name files and folders by their full paths. A plain click on such
a path in a reply or its reasoning, or on a Markdown link to a local file, shows that file or folder selected in your
file manager: Explorer, Finder, or on Linux a file manager that answers the freedesktop request (otherwise the parent
folder opens). It never opens or runs the file, and nothing happens until you click. Written network addresses such as
`\\server\share` are refused, since Windows would connect to that server with your sign-in. Relative paths, tool output
and your own messages are not handled; ACF-CHANGES.md lists the limits. Stock OpenCode does nothing on a click on a
plain path, and refuses a link to a local file as not a web link.

### Running ACF

#### Update and rollback launcher

_A separate tool in `acf/launcher`; it changes nothing in OpenCode._ Prepare a release while you keep working, switch
to it with one command, and go back with one. ACF's own daily build is updated the same way, by the launcher this one
generalizes.

When you run ACF from a clone, moving to a new build means checking it out and installing its packages in the folder
you run from, while OpenCode's background service keeps running the code it started with; going back means doing it
again.

The launcher keeps two builds, called slots, as Git worktrees of your clone. `acf-update prepare <release>` checks a
release, or any branch or commit of your own, out into the slot not in use, installs its packages and test-starts it in
a throwaway folder while you keep working. `acf-update apply` holds new ACF windows, waits for open ones to close, asks
before stopping sessions that are still running, switches to the prepared build and lets the held windows open once its
service answers. `acf-rollback` returns to the build you updated from. The `acf` command it installs runs the current
build with the launcher's own folders.

If the new build does not start, the launcher returns to the one you had, or, if it cannot do that safely, leaves ACF
stopped and tells you why; to fix forward, prepare a corrected build and run the same command again. The launcher
stops only a service it identifies as its own home's, through OpenCode's own `service stop`. A window opened with `acf`
while no switch runs connects as OpenCode's windows do; that it cannot end a service that is slow to start relies on
the client fix in this release, [A busy service is waited for](#a-busy-service-is-waited-for).

A newer build can change the tables in OpenCode's database (a migration), and an older build should not open the
database afterwards. The launcher switches freely between builds that leave the database as it is, such as releases on
the same OpenCode base; it refuses a build that would migrate the database before stopping anything, and you stay on the
build you have. `acf-update apply --migrate` goes ahead anyway: it is one-way, the launcher makes no copy of the
database, and afterwards `acf-rollback` cannot return to the build you had; if you want a way back, close ACF's windows,
stop ACF and copy `~/acf-oc-home/data` yourself first. Going back runs the older build on your current configuration, so settings
only the newer build knows are not applied; release notes say when going back between releases needs a configuration
change, and for your own builds that is yours to check. It does not undo files changed on disk or actions taken through
tools or providers.

```bash
git fetch --tags                         # in your clone, for a new release
acf-update prepare <release or commit>
acf-update apply
acf-rollback                             # only if you need to go back
```

On Windows the commands are `.cmd` files, and `acf-rollback.cmd` can be double-clicked; on Linux they are shell
scripts. TODO(release): Linux was tested on Ubuntu 24.04 under WSL 2; macOS is not supported yet. Run `apply` and
`acf-rollback` in a terminal of your own, not in a shell inside OpenCode, and close ACF windows you started some other
way, including the desktop app. [docs/acf/launcher.md](docs/acf/launcher.md) has the details, including
[what a switch costs running sessions](docs/acf/launcher.md#what-a-switch-costs-running-sessions).

## Part of ACF

ACF itself, the protocols, roles and skills its agents work by, lives in the [ACF
hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework); its [Why ACF
exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists) sets out the larger
premise. ACF's plugins have their own repositories:

- ICM, Intelligent Context Management, with which agents manage their own context; it supersedes automatic compaction:
  <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System, ACF's state system, which keeps a project's understanding across sessions; it
  is off until you name the project folders it covers:
  <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, InterSession Coordination, which gives cooperating sessions on one machine a shared plan, an append-only message
  log and a queue for work that needs to reserve machine time:
  <https://github.com/DefendTheDisabled/intersession-coordination>

ISC and Interlink do different jobs. The Interlink tool, part of this fork, sends messages or tasks to another top-level
session on the same OpenCode service and tracks task returns. ISC gives the sessions in a job a shared plan and message
log they can consult, and a queue for work that needs to reserve machine time.

When you install one of ACF's plugins, use the acf-opencode release its README names as tested; see _Releases_.

## Status

- **Upstream base:** OpenCode v2. Each release names the upstream release it builds on (see
  [Releases](https://github.com/DefendTheDisabled/acf-opencode/releases)); ACF-CHANGES.md states the current base and
  lists the [upstream fixes applied ahead of it](ACF-CHANGES.md#upstream-fixes-applied-ahead-of-the-base).
- **Windows:** ACF's daily platform.
- **Linux:** tested on Ubuntu 24.04 (WSL); see _Platform status_.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read [ACF-CHANGES.md](ACF-CHANGES.md)
before relying on a feature. ACF applies its own migrations to its session database; read _Your data_ before reusing an
existing one.

## Requirements

- [Git](https://git-scm.com).
- [Bun](https://bun.sh) 1.4.4, the version `package.json` declares (`packageManager`). The source run described here
  also works with Bun 1.4.2 (see _Platform status_), but the build and release scripts require `^1.4.4` and `bun run
  typecheck` uses `bun check`, so use 1.4.4 for those. The launcher prepares a build only with the Bun version that
  build declares.
- [Node.js](https://nodejs.org) on `PATH` if you run the test suites; a few tests start it (tested with 24.12).

## Get the source

```bash
git clone https://github.com/DefendTheDisabled/acf-opencode.git
cd acf-opencode
git tag --list '*-acf.*'        # ACF's releases
git checkout <release>          # one of those tags: the release your plugins name
bun install --frozen-lockfile   # for the tests and the manual first run; the launcher installs each build it prepares
```

## First run: keep it separate

A source checkout uses OpenCode's usual config, data, state and cache folders unless you override them, and an existing
OpenCode installation keeps its settings, plugins and sign-ins there. Source checkouts that share a data folder and keep
the default database for source runs open the same `opencode-local.db` file. The
[launcher](#update-and-rollback-launcher) gives ACF folders, a database and a service port of its own. Install it from
your clone, giving the release to start with, and add the folder it prints to your `PATH`:

```bash
bun --no-env-file --no-install acf/launcher/launcher.ts install <release>   # creates ~/acf-oc-home, starts ACF's service
acf auth login                         # connect a model provider
acf models                             # list the models it can use
acf /home/you/project                  # on Windows: acf C:\Users\you\project
acf-update stop                        # stop ACF's service when you are done
```

TODO(release): confirm after the fresh-install qualification on Windows and Linux. Start in a project you trust:
OpenCode reads configuration from the project and the folders above it. To set things up by hand instead, follow the
[first-run guide](docs/acf/first-run.md), which defines its own `acf` command. If you set a home up that way first,
stop its service with that `acf service stop` and close its windows before you install the launcher there. Then turn
on ACF's features as _Configure_ describes.

## Configure

Start from [acf/config/opencode.example.jsonc](acf/config/opencode.example.jsonc). Copy it, fill in the values in angle
brackets, and save it as `opencode.jsonc` in OpenCode's config folder: `acf-update status` prints it, or, after the
manual first run, `acf debug paths` does. With the manual route you can instead set `OPENCODE_CONFIG` to its path in the
shell that starts the background service; the launcher clears that variable and uses its own folder. Save it while ACF's
service is stopped (`acf-update stop`, or `acf service stop` on the manual route), so the service reads it when it
starts. One provider and one model profile per agent are enough to begin. The launcher adds the skills bundled with the
build it runs, its `acf/skills`, through `OPENCODE_CONFIG_CONTENT` rather than a file; the skills your own configuration
lists still load beside them, and for a skill of the same name the bundled copy is normally the one used. The agents'
prompts come from the ACF hub: put its prompts folder next to your copy of the template, or delete the template's
`system` lines to use OpenCode's default prompt. OpenCode logs a warning if a referenced prompt file is missing or
unreadable; an agent whose `system` resolves to empty uses OpenCode's default system prompt. The template's
`<OpenCode temp folder>` is the path `acf debug paths` prints as tmp. Six settings moved from `experimental.*` to the
top level: `interlink`, `permission_timeout`, `continue_loop_on_deny`, `work_dir`, `content_filter_fallback` and
`cache_hold`. Their old names still work and log a deprecation warning; within one file, a valid top-level value
replaces its old name. `experimental.acf_role_profiles` is ignored with a warning.

By default OpenCode looks for configuration in the project's folder and in every folder above it, up to the root of the
drive the project is on: `opencode.json` and `opencode.jsonc` files, and `.opencode` folders, which can hold plugins.
`.claude` and `.agents` folders on that path can supply skills. This is upstream behaviour. If other accounts can create
folders or files along that path, check it, including the drive root, for unexpected files or folders of these names
before opening the project.

OpenCode's own documentation applies to everything ACF does not change:
[configuration](https://opencode.ai/v2/docs/config), [providers](https://opencode.ai/v2/docs/providers) and the [command
line](https://opencode.ai/v2/docs/cli).

## Troubleshooting

- **"The background service (PID n) has not answered for 180 s and was left running"**: the service did not answer its
  health checks. It may be busy or stuck; the message does not say which. Wait and try again. If it stays stuck, run
  `acf service restart`. Restart tries to close the service's persistent terminals and interrupts every session using
  the service, so check with anyone else using it first; it refuses if it cannot confirm which process holds the
  service's address.
- **"The background service registration … exists but could not be read"**: while that file can't be read, normal
  startup and stop refuse to act on the service it names. `acf service status` can't tell you whether one is running: it
  reads the same file and reports `stopped`. Close every window and command that uses this state folder and make sure
  nothing is starting the service. Then look in your system's process list, with command lines shown (on Windows, Task
  Manager's Details tab), for an OpenCode or Bun process whose command line has both `serve` and `--service`; they are
  usually together, but other options can come between them. If you run more than one OpenCode installation, such a
  process may belong to another one. A service that can't read its own registration shuts itself down; it checks about
  every five seconds, and stopping can take longer. If you can't confirm that the service for this state folder has
  exited, leave the file alone; once it has, delete only the named file and try again.
- **Session tabs:** the TUI saves them in `tabs.json` under `<channel>/tui` in OpenCode's state folder (`acf debug paths
  state`; the channel is `local` for a source run). If `tabs.json` can't be read at startup, the TUI shows a usable
  last-good copy if there is one, otherwise an empty layout, and doesn't save over the file. Before each save it tries
  to keep the previous layout as `tabs.last-good.json` beside it; that copy may be missing, unusable or older than your
  latest tabs. To restore it, close every TUI window that uses this state folder and check that `tabs.last-good.json`
  opens as valid JSON and holds the tabs you want. If it doesn't, leave `tabs.json` as it is; if it does, move the
  current `tabs.json` aside and copy `tabs.last-good.json` to `tabs.json`.
- **Logs:** `acf debug paths log` prints the log folder. A service started by the CLI or its TUI appends its error
  output to `service-output.log` there, if it can open the file; it can contain plugins' raw error text, so treat it as
  private. "event loop delayed" warnings are in the main log, `opencode-local.log` for a source run (`opencode.log` for
  a release build), with labels of the work that was recorded as running. The labels are not redacted, so read the log
  before sharing it.
- **"sqlite lock wait" in the main log**: another process held the database's write lock, and Core waited for it, up to
  30 seconds, instead of freezing; past that the write fails. A Bun script that exits with a `bun:sqlite` connection to
  the database still open checkpoints the database on exit, holding the write lock for about a second, even with a
  read-only connection. To read the database while ACF runs, use Python's `sqlite3` with `mode=ro`, or finalize every
  statement and call `close(true)` before the script exits.

## Tests

From the repository root, each package runs its own tests, for example:

```bash
bun run --cwd packages/core test
bun run --cwd packages/tui test
```

Most packages use `bun run --cwd packages/<name> test`. _Platform status_ lists the failures ACF knows about.

The launcher's tests run from its folder, `bun test` in `acf/launcher`; they start and stop real processes and take
several minutes on Windows. [docs/acf/launcher.md](docs/acf/launcher.md#tests) describes them.

On Windows, if your user folder holds a `.opencode` folder, run the suites with `TEMP` set outside your user folder. Config discovery walks up from each test's temporary project, so two upstream config tests otherwise find that folder and fail.

## Platform status

This release's code was tested with Bun 1.4.4, the version the repository declares, and Node.js 24.12: the test
suites of all 14 packages on Windows 10 and on Ubuntu 24.04 under WSL 2 (ext4 file system), and the repository's
type check (`bun run typecheck`). Failures are compared by test name. A failing test that also exists upstream was
run on upstream OpenCode v2.2.5.

| Platform |   Pass | Fail |  Skip |
| -------- | -----: | ---: | ----: |
| Windows  | 15,673 |   13 | 1,186 |
| Linux    | 16,438 |    5 |   428 |

**Windows:**

- 11 tests that create symbolic links fail with a permission error (EPERM): 3 in `packages/core`, 8 in
  `packages/tui`. By default Windows lets a program create symbolic links only with Developer Mode on or with
  administrator rights; these runs had neither.
- 2 tests can time out while the machine is busy and pass when it is not: one in
  `packages/tui/test/acf-client-header.test.tsx` (seen with Bun 1.4.2 as well) and one in
  `packages/script/test/git-environment.test.ts` (seen with Bun 1.4.4 only; its work takes about 1.5 seconds against
  a 5-second limit). The cause is not established.
- The type check fails in `packages/app` and `packages/desktop` on `packages/app/src/custom-elements.d.ts`, which
  upstream stores as a symbolic link. Git for Windows checks such links out as small text files unless
  `core.symlinks` is enabled. Every other package passes.

**Linux:**

- 3 upstream tests fail only when the suites run as root, and pass as an ordinary user. Upstream v2.2.5 fails them
  as root too.
- 2 upstream tests failed on timing. `packages/core/test/config/reload.test.ts` waits about one second for a
  configuration reload; run alone 20 times, it had one failing test in 4 runs on upstream v2.2.5 and in 3 runs on
  this release, a different test each time. A lock test in `packages/core/test/util/flock.test.ts` failed in the
  full run and passed 5 times alone, as it does on upstream v2.2.5.
- The type check passes in every package.

**Bun 1.4.2:** running from source works. The suites also ran with Bun 1.4.2 on both platforms, before this
release's last code changes. Apart from the timeouts above, the only differences were 4 tests in `packages/script`
that check for Bun 1.4.4 and fail on 1.4.2.

In a shallow clone, 2 tests that compare a file with an earlier ACF commit are skipped.

TODO(release): the launcher's tests (`acf/launcher`) and its qualification on a real build, on both platforms.

macOS has not been tested.

## Releases

Use a tagged release of this repository ([Releases](https://github.com/DefendTheDisabled/acf-opencode/releases)), not
the tip of a branch. ACF's plugins each name the acf-opencode release they were tested against, and that release is the
one to run them with. Release notes list what changed and how it was tested.

Releases are named after the upstream OpenCode release they build on, for example `v2.2.5-acf.1` for a first
release on OpenCode v2.2.5. When ACF moves to a newer upstream release, each change is checked again on the new
base: some are carried forward and retested, and some are retired because upstream now does the same thing.

ACF's commits are published as they were made, on top of OpenCode's history. Their messages cite ACF's internal
change proposals and coordination records, which are not all public.

Report problems with ACF's changes here. If a problem also happens in upstream OpenCode, report it upstream:
<https://github.com/anomalyco/opencode/issues>. Offering ACF's changes upstream is separate from these releases.

## Your data

ACF adds its own tables and records to the database it opens, and opening a database applies ACF's migrations to it.
Do not point ACF at a database that another OpenCode is using, and do not assume upstream OpenCode can open a
database after ACF has used it. To move existing data into ACF, work on a copy and keep the original unchanged.

## License

MIT, like OpenCode. See [LICENSE](LICENSE) and [NOTICE](NOTICE). OpenCode and the OpenCode logo are trademarks of
Anomaly; their use here names the software this fork is built on and does not suggest endorsement.
