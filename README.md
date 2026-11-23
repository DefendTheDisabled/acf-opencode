# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not built by the OpenCode team and is
not affiliated with it.**

<a href="https://opencode.ai">
  <picture>
<source media="(prefers-color-scheme: dark)"
srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg"> <img alt="Built with OpenCode"
src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20"> </picture> </a>

The Agentic Collaboration Framework for OpenCode (ACF-OC, repository `acf-opencode`) is a fork of OpenCode v2. The
Agentic Collaboration Framework (ACF) runs teams of AI agents on long-horizon, multi-step work. A lead agent plans the
work and delegates parts of it to subagents that research, review and build, often several at once and several levels
deep. A lead agent can be a primary agent or a subagent with broad Task permission, that is, permission to start a wide
range of subagents of its own (in OpenCode v2, the `subagent` permission). The lead agents of different top-level
sessions (sessions that are not subagents), in one project or several, also hand each other work, and the work can go
on for hours, often with a limited need for user oversight.

ACF's other parts live in their own repositories: its agent roles, protocols and skills in the ACF hub, and each of its
plugins in a repository of its own (see _Part of ACF_). acf-opencode is the version of OpenCode that ACF's plugins
require. However, acf-opencode also runs without them, and its innovations and fixes are meant to be merged into upstream
OpenCode or patched into a user's own build.

Delegation-heavy work focused on agentic collaboration exposed limits in OpenCode. Three stood out in OpenCode v2.2.5.
First, a subagent's final A2A return (the agent-to-agent return of its final answer to its parent) failed to deliver if
the subagent had ended its turn while work it had started in the background, such as an asynchronous subagent (one left
running while its caller keeps working), was still running. The parent received the message that ended that turn as
the subagent's answer; when the background work finished, the subagent was woken and wrote its final answer, which never
reached the parent. Upstream fixed this in v2.3.0 with a different design (see _Async subagent protocol_). Second, a
tool permission request that nobody answered kept the agent that made it, and every agent waiting on that agent's
result, waiting until the user answered it. Third, OpenCode retries an agent's model request automatically when it fails
with a retryable error, such as a rate limit, a provider server error or a dropped connection; when the provider gave no
wait time, those retries, ten at most, were scheduled to wait about 84 seconds in all. A sustained provider outage could
use them up and end the turn, even when nobody was watching and a lead agent was waiting on that turn's result.

Two capabilities were missing from OpenCode itself. One was a way for lead agents in different top-level sessions to
give each other or the user work inside OpenCode (see _Interlink_, which includes User Tasks). The other was support for context
management: letting the agent decide what stays in the context its model sees, instead of leaving automatic compaction
to summarize the conversation for it. ACF's context-management plugin, ICM (Intelligent Context Management), first ran on
OpenCode v1, where it applied the agent's decisions by rewriting each request's messages in a plugin hook, work that grew
with the length of the conversation. On OpenCode v2 that approach was even less efficient, and it ran into problems that
came from OpenCode having no place to keep ICM's decisions. ICM had to repeat OpenCode's conversion of the stored conversation
into a request on every model call; OpenCode's `/compact` command could put back into the model's view what ICM had
removed from it; and undo, forking a session or a restart could lose ICM's decisions. So rather than work around
OpenCode again, we, ACF's developers, gave OpenCode full support for context management: an API through which OpenCode
keeps a context-management plugin's decisions with the session and applies them itself whenever it loads the session's
history for a model request. With that support, a context-management plugin such as ICM can keep what the work needs
better than automatic compaction can, because the agent that will continue the work, rather than a separate summarizer,
chooses what its context keeps. [Context-management API](#context-management-api) explains what the API does, the case
for that approach and what it costs.

In changing OpenCode we followed three rules. Where we found a defect that was harming our work, we fixed it. Where a
new feature was warranted, we built it. Where efficiency could be improved, we iterated to realize the gains. Many
changes stay off until a setting turns them on, and ACF's [configuration template](acf/config/opencode.example.jsonc)
turns several of them on; others do nothing until a plugin uses them. Work a plugin can do stays in the plugin, and a
change to OpenCode itself has to be worth carrying through every merge of a new upstream release into the fork. Many of
these changes began as patches that ACF's agents used daily on OpenCode 1.x. [ACF-CHANGES.md](ACF-CHANGES.md) describes
the main changes, their defaults and how they differ from upstream. To try the fork, start at
[Requirements](#requirements).

## What ACF adds

This section covers the changes that matter most for long-running, multi-agent work. ACF changes much more of OpenCode
than this section shows: [ACF-CHANGES.md](ACF-CHANGES.md) is the authoritative list of the fork's material changes, with
each one's default and how it differs from upstream. Unless an entry links another source, the incidents and figures
below come from ACF's own records of its work, and ACF-CHANGES.md gives each with the change it prompted.

Each feature has one of five statuses:

- _On by default_: active without any setting. The entry says how it differs from upstream.
- _On in ACF's configuration_: off by default, and turned on by ACF's [configuration
  template](acf/config/opencode.example.jsonc). The template applies only when you use it as your configuration (see
  _Configure_).
- _Off unless you turn it on_: off by default and in the template.
- _For plugins_: does nothing until a plugin uses it.
- _Separate tool_: not part of OpenCode; you install it, and it starts ACF and switches it between builds.

| Feature | What it does | Status |
| --- | --- | --- |
| [Async subagent protocol](#async-subagent-protocol) | A subagent that ends its turn while its asynchronous subagents still run keeps its caller's call open until it has their results, so the caller receives its final answer, not the message that ended the turn; stopping a session stops those subagents too | On by default (no switch) |
| [Model profiles](#model-profiles) | The agent delegating a task can pick one of the target agent's model profiles (named model choices) for it | On in ACF's configuration |
| [Interlink](#interlink) | Top-level sessions on one OpenCode service give each other tasks and messages, with tracked replies to tasks | On in ACF's configuration |
| [Sessions window](#sessions-window) | One view of a session and every subagent under it, marking the ones with a permission request or question waiting for you | On by default |
| [Permission request timeouts](#permission-request-timeouts) | An unanswered tool permission request expires after a set time; the tool call is refused and the agent continues without that access | On in ACF's configuration |
| [Persistent retries](#persistent-retries) | When a model request in an agent's turn keeps failing during a provider outage, OpenCode waits longer between retries, so the outage has time to clear | On by default |
| [A busy service is waited for](#a-busy-service-is-waited-for) | A window or command waits for a busy background service instead of ending it, and a session view that fails to reload keeps its tab open unless the session is gone | On by default |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response) | Tools that OpenCode runs itself start only after the response that called them has finished and been accepted | On by default |
| [Safer undo](#safer-undo) | Undo deletes only individual files, never directories, and won't restore files across work a failed snapshot missed | On by default |
| [Stored notices](#stored-notices) | Supported notices are stored as messages in the conversation instead of being added to a single request. A notice added that way can move or disappear in later requests, which can invalidate thinking blocks on Claude models and cause prompt-cache misses on GPT models | On by default |
| [MCP boot wait](#mcp-boot-wait) | A session with recorded model usage can wait for slow MCP servers to connect, so missing tools at startup don't needlessly invalidate its cached prompt or preserved thinking | On by default for sessions with recorded model usage |
| [Context-management API](#context-management-api) | OpenCode keeps a context-management plugin's decisions with each session it manages and applies them whenever it loads that session's history for a model request | For plugins |
| [Update and rollback launcher](#update-and-rollback-launcher) | Prepare a release or your own build while you keep working, switch to it with one command and, unless the new build migrated the database, go back with one | Separate tool |

### Delegation and coordination

#### Async subagent protocol

_Always on; there is no switch._ ACF's subagents often start subagents of their own asynchronously, with the subagent
tool's `async` option, and keep working while those run; upstream calls such subagents background subagents. In a
14-day sample on ACF's OpenCode 1.x build, subagents made 1,792 asynchronous delegation calls. In upstream OpenCode
v2.2.5, when a subagent ends its turn while background work it started, a background subagent or a background shell
command, is still running, its caller receives the message that ended the turn as the subagent's answer. When that work
finishes, the subagent is woken and writes its final answer, which is never forwarded to the caller (upstream issue
[#48826](https://github.com/anomalyco/opencode/issues/48826)). Upstream fixed that lost answer in v2.3.0 with a
different design: a subagent reports to its caller when it goes idle, which can happen before its work is done, and an
interim report is labelled as still running. In this fork, a turn that ends while the subagent's asynchronous subagents
still owe it results is a _yield_, not a reply: the caller's call stays open, and the answer the subagent writes after
their results have reached it is the one its caller receives. A background shell command that a subagent starts with
`attach: true` counts the same way, as work the subagent's caller waits for; one started without `attach` does not.
Stopping a session also stops the subagents running under it; upstream's interrupt stops only the session it is given
and, by design, leaves its background subagents running.

#### Model profiles

_On in ACF's configuration: an agent uses profiles once its opencode.json lists them, and the template lists example
profiles to fill in._ Stock OpenCode gives an agent one configured default model, and its subagent tool instructs the
caller, the agent delegating the task, to override that model only when the user explicitly asks, with a full provider
and model identifier. In this fork an agent's configuration can list model profiles, each an alias for a provider and
model, optionally with a variant, for example one from Anthropic and one from OpenAI; the first one listed is the
agent's default. The caller can pick one of the target agent's profiles by its alias for each task, or use that default:
a smaller, cheaper model for routine work, a stronger one when the stakes are high, or, for a review, a model from a
different family than the author's, which is less likely to share the author's blind spots. Profiles alone give only
this choice. ACF's role features, such as model-specific sections in an agent's prompt and per-model permission rules,
turn on separately, for the whole configuration, once it declares any of them; ACF-CHANGES.md describes them.

#### Interlink

_On in ACF's configuration (`interlink.enabled`)._ In OpenCode v2, a managed background service holds the sessions, and
TUI windows and commands connect to it as clients; a session started with `--standalone` runs outside it. ACF runs lead
agents in several top-level sessions at once, often in different projects, each session with its own context. Interlink
makes the top-level sessions on one OpenCode service peers, able to give each other work directly, when it is on for
both sessions' projects; `--standalone` sessions cannot use it. A lead agent tasks or messages another session's lead
with one call to the Interlink tool (`interlink`), which returns without waiting. A task expects an answer: the
recipient answers by sending a return that names the task, and the return reaches the sender as a tracked reply. A
message expects no reply. If the recipient is busy, by default a task waits until its current turn ends, and a message
or return reaches it between its model steps; the sender can choose either. OpenCode stamps each delivery with its
sender and time, keeps the list of tasks still owed, and brings that list up to date after Stop, undo or a restart: for
example, stopping a session closes the tasks it was holding and tells their senders, while the tasks it had sent stay
open. The `session_status` tool shows an agent the sessions it may contact and its open tasks. Two limits keep an
exchange between agents from running unchecked. By default an agent can send at most 64 Interlink tasks and messages in
one turn, User Tasks (below) included. And when the tasks and messages sent between two sessions, in both directions,
reach 100, OpenCode asks you whether to reset the count before the next one is sent; a return that closes a task is not
counted. Both limits can be configured. `interlink` permission rules decide which agents may reach which. A subagent
that can delegate can also message its own parent with the `interlink_parent` tool, where its permission rules allow
that. While Interlink is on, conversation input that reaches a session over HTTP, from your terminal, a script or
another client, carries a label naming where it came from, as far as OpenCode can tell (input from an ordinary client
may be labelled unidentified, and system input is not labelled), so agents can tell it from each other's messages; the
label marks origin, it does not authenticate it (`interlink.marker: false` turns the label off).

Peer tasking with tracked replies is what lets ACF work as a team of leads rather than one hierarchy under one session:
leads in different projects hand each other work and get answers back while their own work goes on. This fork's first
release was prepared that way, across ACF's component projects. Stock OpenCode's delegation reaches only a session's own
subagents. Before Interlink, ACF's leads used an external messaging script that could not tell when a session had been
stopped, its work undone or OpenCode restarted.

_User Tasks: off unless `interlink.user_tasks` is `true`, and they need Interlink on._
ACF's example configuration turns them on.
An agent can send you a User Task when it needs a decision only you can make or input it cannot continue without: it
explains in its own message, then sends a short subject, which appears in the User Tasks list and points at that
message. In the full TUI (OpenCode's full-screen terminal interface; not `opencode mini`, its minimal interactive
interface, or the web app), the *User Tasks* palette entry lists open tasks across the service. Choosing one opens its
session at that message; while User Tasks are on in that session's project, your next reply there in the full TUI
closes the task you chose.

_In development: Interlink networking._ Its design is approved, and its first phase is being built: it will link
separate OpenCode homes on one computer, over loopback with mutual TLS. A home is a set of configuration, data and state
folders with its own service and database. Networking is not part of this release. Later phases, linking a user's homes
on their other machines and then team networks, are direction only.

#### Sessions window

_On by default in the full TUI; it replaces upstream's bottom panel._ When many agents work at once, you need to see
what each is doing and which one is waiting for you. Stock OpenCode v2's bottom panel lists either the running or the
inactive subagents of a session, up to five rows high, without the session at the top. ACF's Sessions window shows the
session tree, from the top session through its agents' tasks and subagents, ordered by recent activity, and marks
sessions with a permission request or question waiting for you. Its other views list the background shell commands of
the session and its subagents, and the current session's terminals. You can stop a running subagent or command from the
window.

### Unattended work

#### Permission request timeouts

_On in ACF's configuration (`permission_timeout`, 10 minutes in the template)._ While a tool call waits for your
permission, the agent that made it waits too, and so does any agent waiting on that agent's result. Stock OpenCode
v2.2.5 has no timeout for a permission request, so if you are away the work waits until you answer, even when no window
is showing the request. In ACF's use on OpenCode 1.x, most of the requests the user saw were ones the user did not want
to grant, usually for malformed paths. In this fork an unanswered tool permission request expires after the set time:
the tool call is refused as unanswered, and the agent can continue without that access. For a request to use a folder
outside the project, the agent is told which folders its rules already allow, so it can correct a mistyped path. If it
still needs the access, it can raise that request again with the `request_access` tool, naming the expired request and
giving its reason; the raised request waits for your answer with no time limit.

#### Persistent retries

_On by default; `retry.persistent: false` restores the standard policy._ When a model request in an agent's turn fails
with an error OpenCode classifies as retryable, such as a rate limit, a provider server error or a dropped connection,
OpenCode retries it automatically; errors such as a failed sign-in or an invalid request are not retried by default. The
standard policy retries up to ten times; when the provider gives no wait time and all ten retries fail, their scheduled
waits add up to about 84 seconds, and then the turn ends with the error. That suits a chat someone is watching, who can
retry by hand. In unattended work a sustained outage can use up those retries, and a lead agent waiting on the failed
turn's result is left without it. Persistent retries use exponential backoff for up to eight retries in one outage, a
run of consecutive retryable failures. OpenCode computes each wait by doubling, nominally from 2 seconds to about 4
minutes, varies it by up to 20%, and raises it to any wait time the provider states, up to 15 minutes; if all eight
retries are used with the nominal waits, that is about eight and a half minutes of waiting. A response cut off partway
has its own, separate retry allowance and can be continued from the output already recorded. A separate limit on failing
time (`give_up_after`: 3 hours by default, 15 minutes in ACF's template) starts at an outage's first failure (a marked
usage-limit wait or a response cut off partway, both described here, does not start it); OpenCode compares it with the
elapsed failing time only when a later failure arrives, so it never cuts short a wait already scheduled. ACF-CHANGES.md
gives the full rules. Its [Known limits](ACF-CHANGES.md#known-limits) describe a separate path for usage-limit waits. A
retryable failure, other than a response cut off partway, that carries a mark meant to be set by a provider plugin
(`x-opencode-retry: limit`) and states a usable wait time makes OpenCode normally propose waiting that time, capped at
seven days per wait. Such a wait resets the count of eight retries, and its time is not counted toward the failing-time
limit. OpenCode does not check who set the mark, and repeated marked waits have no total cutoff.

#### A busy service is waited for

_On by default; departs from upstream._ The windows, agents and commands connected to OpenCode's managed background
service share it, and the service's JavaScript runs on one thread, its event loop: while one piece of work holds that
thread, the service answers no one, health checks included. Stock OpenCode v2.2.5's client treats three two-second
health checks in a row without an answer, about six seconds, as a dead service: a window or command connecting then,
including a window reconnecting after its event stream has received no data for 45 seconds, could stop the service and
start another. That interrupts every running session, and the service's persistent terminals are not handed over to the
new one. Upstream issue [#64274](https://github.com/anomalyco/opencode/issues/64274) reports this. In this fork silence
alone never makes a window or command end the service. A window keeps reconnecting until the service answers; a command
waits through about three minutes of silence, then reports that the service may be busy and was left running. When a
session's view fails to reload, for example after the connection to the service drops, its tab stays open with a notice
instead of closing; it closes only if a fresh read confirms that the session no longer exists.
[Troubleshooting](docs/acf/troubleshooting.md) covers the messages you may see and the logs that come with this.

### Safety

#### Tools wait for a finished response

_On by default._ Stock OpenCode starts the tool calls it runs itself, such as a shell command or a subagent task, while
the response that made them is still streaming. ACF's OpenCode 1.x build did the same. In October 2026 a provider
refused one response within seconds, but the subagent task that response had started ran for about 54 minutes before
OpenCode received the refusal. Because that response was recorded as refused, the task's result was left out of later
requests to the model, and when the session was told to continue, the lead agent ran the task again. In this fork, tools
that OpenCode itself starts from a response wait until the response has finished and been accepted; if the response is
refused, fails, is stopped or ends without a finish status, they never run, and the session records them as not run.
Tools that the provider runs on its own side, or drives outside OpenCode's handling of the response, are not covered, so
a failed response does not prove that nothing ran there.

#### Safer undo

_On by default; some undo requests that upstream would carry out are refused._ OpenCode snapshots your files as agents
work, so that `/undo` can put them back. When undo has to remove a path the snapshot does not have, stock OpenCode v2
deletes it recursively, which can erase a directory and any Git repositories inside it. A failed snapshot could also go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a reserved device name on Windows, made the
snapshot step fail without a warning, and restoring from the stale snapshots put files back to versions about two weeks
old. In this fork undo and redo first check every path they would change and refuse the whole request if any path is
unsafe, such as a directory, a symbolic link or junction, or a path inside another repository; they remove only
individual files absent from the snapshot. A snapshot step that fails is reported in the conversation, and undo refuses
to restore files across the work it failed to capture.

### Model requests and context

#### Stored notices

_On by default; a user can set a model back to request-only notices in its settings (`settings.notices.requestOnly:
"allow"`)._ OpenCode and its plugins add short notices for the model: status lines, reminders and warnings. Stock
OpenCode can add a notice to a single request without storing it in the conversation (a request-only notice), so a later
request can carry it in a different place or not at all, which can interfere with two provider features. The main one is
Anthropic's [preserved thinking][preserved-thinking]: when a request to a Claude model that uses it sends earlier
thinking blocks back, Anthropic runs a prefix check on each block, which fails if the system prompt, the tools or an
earlier message changed after the model wrote the block. Moving or removing an earlier notice is such a change;
depending on the model and settings, the API then rejects the request, drops the block, or gives the model reasoning
about content that has since changed. The other is OpenAI's prompt caching, which reuses only the part of a request that
matches the start of an earlier one, so a notice that moves ends the match there: in one GPT session on ACF's OpenCode
1.x build, follow-up requests reused only a 37,120-token prefix while notices were added to each request without being
stored; once notices were stored, the next request reused 272,128 of the preceding request's 272,255 tokens. In this
fork OpenCode stores supported notices as messages where they occur in the conversation. Unless a model has been set
back to request-only notices, an external plugin's change to the messages of an agent's model request, made through its
`context` hook, is kept only if the plugin declares it by naming the messages it changed, and never if it moves a
message or adds request-only text; OpenCode undoes such a change before the request is sent, with a warning.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### MCP boot wait

_On by default for sessions with recorded model usage._ When the service starts a project, after a service restart or
when the project is reopened after the service unloaded it for being idle, the project's MCP servers connect in the
background. If a model request goes out before they are ready, the tools they provide are missing from it, and that
change to the tool list can invalidate the session's cached prompt prefix and Claude's [preserved
thinking][preserved-thinking]. In this fork a request in a session that has recorded model usage, meaning token usage
from earlier model requests (title generation and compaction included), can wait up to 15 seconds, counted from the
start of the project's first connection attempts and shared by all its servers, not per server or per request; it goes
ahead with the tools that are ready if time runs out. A new chat has no earlier reply to protect, so its first request
keeps upstream's two-second grace. [docs/acf/configuration.md](docs/acf/configuration.md#mcp-boot-wait) has the
details and the setting.

#### Context-management API

_For plugins; ACF's ICM plugin uses it._ Long agent sessions outgrow the model's context window. Stock OpenCode's answer
is compaction. In its default, summary-based form, when the conversation's estimated size reaches the model's input
limit less a reserve kept for the last reply and the summary (the `compaction.buffer` setting can change it), a separate
summarization request condenses the older conversation into one summary. The summary replaces that conversation in what
the model sees, beside a text transcript of the most recent exchanges with reasoning left out and long tool outputs
truncated; the original messages stay in storage. The next compaction summarizes that summary again, with the recent
text kept beside it and the conversation since, without reopening the originals.

The API lets a plugin take over, for the sessions it chooses, control of how a session's history is shown to the model,
in place of native compaction. A plugin registers as the context owner, one per location (the folder a session runs in,
within its workspace if it has one), and its `owns` check decides which sessions it manages. For those sessions OpenCode
turns native compaction off, automatic, on overflow and by `/compact` alike. It hands compaction back only when the
plugin declines the session or is disabled or removed, and only before the session's next fresh agent request (on a
retry that reuses the existing response, the handover is deferred) or when you run `/compact` there; a plugin that fails
to load does not turn compaction back on. The plugin's decisions are stored with the session as records over the
unchanged history, and OpenCode applies them whenever it loads that history for a model request. After an undo or a
fork, the decisions that apply to the remaining history still hold, and all of them survive a restart. As OpenCode
prepares each request of an agent's turn, it calls the plugin's request-preparation hooks: before it loads the managed
history, with the latest token usage recorded from a response that was not refused, if there is one, and after it has
assembled the request. Other requests built from the history, such as session generation, get the saved decisions
applied without running those hooks. The plugin can also have OpenCode fit a response's output limit to the plugin's
estimate of the context, add notes that the user sees and the model does not, read changes to the stored history without
rereading all of it, and export and import sessions with their context-management records. Sessions that no plugin
manages keep native compaction. The API is built to serve other context-management plugins as well as ICM.

With ICM, the agent running the session manages its own context. At points ICM sets, or on the agent's own initiative,
the agent assesses what its context holds against the work ahead and decides, item by item (a single tool output, or a
range of messages), what to keep as it is, what to reduce to exact passages or a summary it writes, and what to remove;
the stored conversation stays as it was. A stretch of work followed by such applied management is one management cycle.
This is the case for ICM over automatic compaction: the agent that will continue the work decides what it needs, with
that work in view, and a deliberate edit changes only what the agent names, whereas compaction's separate summarizer
decides for it and replaces everything outside the recent transcript at once. ICM itself selects what to remove in one
case only, overflow protection: when the next request risks exceeding the model's input limit, ICM first applies any
usable staged edits (edits the agent has queued but not yet applied), and if there still is not enough room, it can set
aside eligible recent tool output, which stays in storage. In ICM's replay study, compaction from an earlier OpenCode
build was run on copies of four recorded sessions at the points where the agent had managed its context. A fresh Claude
Opus 5.5 model, given each context and no tools, answered 88–94% of selected questions about earlier session material
from ICM's context after three and after six management cycles, against 29–63% from compaction's context in two settings
(averaged by the working agent's model family). The study measures what was answerable from context, not task
performance. The older build passed at most 2,000 characters of each tool output to its summarizer, and the questions
favoured early material and detail beyond that cap; ICM's contexts were also larger at the later points ([ICM's
benchmarks](https://github.com/DefendTheDisabled/intelligent-context-management#benchmarks)).

Keeping the decisions in OpenCode also removed most of ICM's work on ordinary requests, because OpenCode now applies the
decisions as it loads the history instead of ICM rewriting or reconverting it. In ICM's benchmark, run on synthetic
20,000-message sessions with a mock model on one Windows machine, ICM's own part of an ordinary request took about 0.6
to 0.8 seconds on OpenCode v1 and takes about 20 milliseconds with this API ([ICM's performance
figures](https://github.com/DefendTheDisabled/intelligent-context-management#performance)). ICM's first port to OpenCode
v2, before this API, had taken about 2.4 seconds per model call at 20,000 messages, a separate measurement. In the same
benchmark, ICM's own part of three kinds of request still took longer than on OpenCode v1: one that opens a management
phase (the stretch in which ICM's editing tools can run), the one after the agent applies its edits, and one on which
overflow protection acts. Preparing the first request after a restart took a median of about 3 seconds there. Management
has other costs: assessing and editing take the agent's turns, and an applied edit changes earlier content, so the next
request cannot reuse a cached prompt prefix that spans the change and, on Claude models with preserved thinking, the
thinking blocks after the change are invalidated. ICM's README sets out these costs.

### Running ACF

#### Update and rollback launcher

_A separate tool in `acf/launcher`; it leaves OpenCode's defaults unchanged._ When you run ACF from a clone, moving to a
new build means checking it out and installing its packages in the folder you run from, while OpenCode's background
service keeps running the code it started with; going back means doing it again. The launcher keeps two builds, called
slots, as Git worktrees of your clone. `acf-update prepare <release>` checks a release, or any branch or commit of your
own, out into the slot not in use, installs its packages and test-starts it in a throwaway folder while you keep
working. `acf-update apply` holds new ACF windows, waits for open ones to close, asks before stopping sessions that are
still running, switches to the prepared build and lets the held windows open once its service answers. `acf-rollback`
returns to the build you updated from. The `acf` command it installs runs the current build with the launcher's own
folders. ACF's own daily build is updated the same way, by the private launcher this one generalizes.

If the new build does not start, the launcher returns to the one you had, or, if it cannot do that safely, leaves ACF
stopped and tells you why. Before stopping anything, it refuses a build that would change the tables in OpenCode's
database (a migration), because an older build should not open the database afterwards. `acf-update apply --migrate`
goes ahead anyway: it is one-way, the launcher makes no copy of the database, and afterwards `acf-rollback` cannot
return to the build you had ([the database](docs/acf/launcher.md#the-database)). Going back does not undo files changed
on disk or actions taken through tools or providers.

```bash
git fetch --tags                         # in your clone, for a new release
acf-update prepare <release or commit>
acf-update apply
acf-rollback                             # only if you need to go back
```

On Windows the commands are `.cmd` files, and `acf-rollback.cmd` can be double-clicked; on Linux they are shell scripts.
TODO(release): Linux was tested on Ubuntu 24.04 under WSL 2; macOS is not supported yet. Run `apply` and `acf-rollback`
in a terminal of your own, not in a shell inside OpenCode, and close ACF windows you started some other way, including
the desktop app. [docs/acf/launcher.md](docs/acf/launcher.md) has the details, including [what a switch costs running
sessions](docs/acf/launcher.md#what-a-switch-costs-running-sessions).

### Also changed

These are some of the smaller changes; [ACF-CHANGES.md](ACF-CHANGES.md) covers these and the fork's other material
changes.

- **Permission prompts that show the request** (on by default): the fallback permission prompt, used for requests
  without a prompt of their own, shows the details a plugin or MCP request supplies, whereas upstream's shows only the
  tool's name. The full TUI offers _Allow until restart_ (until the background service restarts) for scopes OpenCode
  can save exactly, asks you to confirm _Always allow_ and lists saved approvals.
- **Content-filter recovery** (off unless you turn it on): when a provider ends a response with the `content-filter`
  finish reason, OpenCode can retry the request, and after a configured number of blocks within a configured period
  (earlier blocks also count while no response from that model has got through since) switch to a fallback model you
  pair with that model; a content-policy error does not take this path. Even with recovery off, a response recorded as
  a content-filter refusal is left out when OpenCode builds later requests from the session's history; compaction
  summaries written earlier are not rewritten.
- **Delegation cache keep-alive** (off unless you turn it on): while an agent waits for subagents, OpenCode can send a
  _hold_, its last eligible request again with a short ping, timed to arrive before the cache lifetime that request
  asked for runs out, so the agent's prompt prefix can be read from the provider's cache, rather than written to it
  again, when the agent resumes. Only requests that use Anthropic Messages, Amazon Bedrock Converse or OpenRouter Chat
  over OpenCode's HTTP transport, with explicit cache breakpoints whose lifetimes exceed the hold interval, can be held,
  and the settings list further conditions; OpenAI requests are not held. A hold is an attempt and can miss; each hold
  is a real request, billed or counted against usage limits, and the net effect on cost is not yet quantitatively
  measured ([settings](docs/acf/configuration.md#delegation-cache-keep-alive)).
- **Click a path to show it** (on by default in the full TUI): click a supported absolute file path in a reply to select
  it in your file manager. On Linux, if selection is unavailable, it opens the parent folder. It never opens or runs the
  file.
- **Faster first open of the Sessions window:** it reads only the child lists a session family (a root session and the
  sessions under it) still lacks; on ACF's benchmark the first open of a 697-session family took about 0.2 seconds
  instead of 5.
- **Sidebar per window:** the sidebar toggle (`<leader>b`) changes only its window; Settings → Sidebar sets the default
  for every window, and changing it replaces each window's own toggle.
- **Locked database:** for its SQLite database in WAL (write-ahead logging) mode, OpenCode waits out another process's
  write lock in short attempts for up to 30 seconds rather than blocking the service for the whole wait, and fails the
  write if the lock is held longer. Upstream can block every session for up to 5 seconds, then fails the write if the
  lock is still held.
- **Bundled Interlink skill:** `acf/skills` ships the `/sub-instance-interlink` skill and its own command-line client,
  `oc-interlink-v2.ts`, separate from native Interlink. An agent loads the skill when it needs it and runs the client
  with Bun. The client talks to a service over its HTTP interface, so it works whether or not native Interlink is on,
  and it does not enforce native Interlink's permission rules: the skill tells agents not to use it to get around them.
  With them, agents send messages and tasks to a session by its ID and collect a task's reply, on their own OpenCode
  service or another one running on the same computer, and set up test homes: separate OpenCode folders, a new database
  and a service, which the client starts for testing ([registering the
  skill](docs/acf/configuration.md#skills-bundled-with-the-fork)). Test homes the client starts have no model-provider
  credentials. For tests with a real provider, set up a separate home with the [first-run guide](docs/acf/first-run.md),
  but instead of `acf auth login`, sign in with `/connect` only inside that home's own OpenCode window, titled
  `ACF TEST HOME`; the client then reaches that home's service through the registration file the running service writes
  in the home's state folder. The skill's [lifecycle
  reference](acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md) describes this route. _Requirements_
  lists what the client needs, and _Platform status_ how it was tested.
- **For plugin authors:** the _Plugin API_ section of ACF-CHANGES.md lists what ACF adds. TUI plugins should read
  `ctx.client` each time they make a call: after a managed reconnect to a service that moved, it uses the new address
  and credentials, while a client kept in a variable, or a call already in flight, stays with the old service.

## Part of ACF

ACF's protocols, roles and skills, which its agents follow, live in the [ACF
hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework); its [Why ACF
exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists) sets out the larger
premise. ACF's plugins have their own repositories:

- ICM, Intelligent Context Management, with which the agent doing the work decides what stays in its context; in the
  sessions it manages it replaces OpenCode's automatic compaction (see _Context-management API_):
  <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System, ACF's state system, which keeps a project's understanding across sessions; it
  is off until you name the project folders it covers:
  <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, InterSession Coordination, which gives cooperating sessions on one machine a shared plan, an append-only message
  log and a queue for work that needs to reserve machine time. Installing ISC also installs its coordination console, a
  view inside acf-opencode's terminal interface (TUI). Its jobs (a job is a group of sessions coordinating related work)
  appear in the window's sidebar and in `/jobs`, with each job's messages and plan, and you can post to a job's message
  log. It also lists the sessions of the window's service that are open in a tab or running, with actions such as going
  to a session's tab, interrupting it or copying its ID. ISC's one `plugins` entry in the home-wide `opencode.jsonc`
  gives the console to that home's TUI windows, on Windows and Linux, once you have closed the home's windows, restarted
  its service and opened a window again. The console's _Open in new window_ action is Windows-only. ISC's README covers
  the setup, where the console appears, the conditions it needs and how to leave it out with the TUI's own settings
  file, `cli.json`:
  <https://github.com/DefendTheDisabled/intersession-coordination>

ISC and Interlink do different jobs. The Interlink tool, part of this fork, sends messages or tasks to another top-level
session on the same OpenCode service and tracks task returns. ISC gives the sessions in a job (a group of sessions
coordinating related work) a shared plan and message log they can consult, and a queue for work that needs to reserve
machine time.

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
existing OpenCode database.

## Requirements

- [Git](https://git-scm.com).
- [Bun](https://bun.sh) 1.4.4, the version `package.json` declares (`packageManager`) and the version this release was
  tested with. The scripts that build or package OpenCode, such as `bun run build` in `packages/cli`, refuse Bun
  versions before 1.4.4; `bun run typecheck` uses `bun check`, which Bun 1.4.2 lacks; the launcher prepares a build only
  with the Bun version that build declares ([details](docs/acf/launcher.md)); and the bundled Interlink client starts
  test homes and viewers only when it runs on Bun 1.4.4 itself, refusing before it sends anything. Installing packages,
  running OpenCode from source and the client's commands that only contact a running service do not check the version.
- [Node.js](https://nodejs.org) on `PATH` if you run the test suites; a few tests start it (tested with 24.12).
- For the bundled Interlink client (see _Also changed_), only if you use it:
  - [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`), and on Linux `ss` (from `iproute2`), on the `PATH` the
    client runs with, for the test homes it starts itself. Without one of them it refuses to start the test home, with
    `required local rg executable not found on the installed toolchain PATH` (or `ss` in place of `rg`); install it and
    run the command again.
  - On Windows, [Windows Terminal](https://github.com/microsoft/terminal) for tracked viewers. A tracked viewer is a
    Windows Terminal tab in which the client opens OpenCode's terminal interface on a session; the client waits for the
    tab to report that OpenCode has started there, and keeps a record of the tab until it closes. Tracked viewers are
    Windows-only. On Windows, a `task` that waits for its result opens a viewer unless you pass `--headless` or
    `--async` (or set `OPENCODE_INTERLINK_HEADLESS=1`). Without Windows Terminal, the client refuses such a `task`
    before it sends anything, with
    `declared Windows Terminal unavailable; continue headless; no listener or alternate terminal started`. Run it again
    with `--headless`, which still waits for the reply, or with `--async`, which returns once the session has accepted
    the task and leaves the reply for the client's `collect` command.
  - On Windows, permission to run the client's bundled PowerShell scripts. The commands that start or retire (stop) test
    homes, such as `serve`, `retire-instance` and a `task` that starts its own test home, and the viewer commands,
    `watch`, `focus`, `repair-dependency` and a `task` that opens a viewer, run them to identify processes, the ports
    they listen on and folder permissions. If a Group Policy setting stops those scripts from running, these commands
    refuse with `PowerShell script execution blocked by Group Policy`; `watch` and a `task` that opens a viewer refuse
    before they start or send anything. The client does not change machine or user policy, so these commands stay
    unavailable until the policy allows the scripts. The skill's lifecycle reference covers retiring a test home, the
    records the client keeps, and a test home or viewer left in an uncertain state.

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
brackets, and save it as `opencode.jsonc` in OpenCode's config folder while ACF's service is stopped
(`acf-update stop`), so the service reads it when it starts; `acf-update status` prints the folder. One provider and one
model profile per agent are enough to begin. The agents' prompts come from the ACF hub: put its prompts folder next to
your copy of the template, or delete the template's `system` lines to use OpenCode's default prompt. [Configuring
ACF](docs/acf/configuration.md) covers the manual route, the skills the launcher adds, the settings that moved out of
`experimental.*`, where OpenCode looks for configuration, and the settings of the MCP boot wait and the cache
keep-alive.

OpenCode's own documentation applies to everything ACF does not change:
[configuration](https://opencode.ai/v2/docs/config), [providers](https://opencode.ai/v2/docs/providers) and the [command
line](https://opencode.ai/v2/docs/cli).

## Troubleshooting

[docs/acf/troubleshooting.md](docs/acf/troubleshooting.md) explains messages from the background service and in
OpenCode's main log, and where the TUI keeps its saved tabs and OpenCode its logs.

## Tests

From the repository root, each package runs its own tests, for example:

```bash
bun run --cwd packages/core test
bun run --cwd packages/tui test
```

Most packages use `bun run --cwd packages/<name> test`. _Platform status_ lists the failures ACF knows about.

The launcher's tests run from its folder, `bun test` in `acf/launcher`; they start and stop real processes and take
several minutes on Windows. [docs/acf/launcher.md](docs/acf/launcher.md#tests) describes them.

On Windows, if your user folder holds a `.opencode` folder, run the suites with `TEMP` set outside your user folder.
Config discovery walks up from each test's temporary project, so two upstream config tests otherwise find that folder
and fail.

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
  `core.symlinks` is enabled. Every other package passes the type check.

**Linux:**

- 3 upstream tests fail only when the suites run as root, and pass as an ordinary user. Upstream v2.2.5 fails them
  as root too.
- 2 upstream tests failed on timing. `packages/core/test/config/reload.test.ts` waits about one second for a
  configuration reload; run alone 20 times, it had one failing test in 4 runs on upstream v2.2.5 and in 3 runs on
  this release, a different test each time. A lock test in `packages/core/test/util/flock.test.ts` failed in the
  full run and passed 5 times alone, as it does on upstream v2.2.5.
- The type check passes in every package.

**Bun 1.4.2:** before this release's last code changes, the suites also ran with Bun 1.4.2 on both platforms. Compared
by failing test name with the Bun 1.4.4 runs, the only differences, apart from the timeouts above, were 4 tests in
`packages/script` that check for Bun 1.4.4 and fail on 1.4.2. That was an earlier observation, not a supported setup:
this release was tested with Bun 1.4.4 only (see _Requirements_ for which commands check the Bun version).

**Bundled Interlink client** (`acf/skills/sub-instance-interlink`): its tests and test home runs are separate from the
counts above. The full runs used Bun 1.4.4 on an earlier private copy of the client code this release ships, not on this
release's tag; the Linux run was on a later revision of that copy than the Windows run, with more tests. Later changes,
to how the client collects replies and to a test that its database readers close, were checked only with the tests they
affect: on Windows, 250 pass, 2 skipped as Linux-only, 0 fail; on Linux, 57 pass and 0 fail in each of five runs. The
live runs below were not repeated after those changes; one new run, the launcher install at the end of the Windows
bullet, came after them.

- Windows 10: 429 tests pass, 13 are skipped as tests for other platforms, 0 fail. A real test home was started with no
  viewer (headless); the client gave it a task for a credential-free local test model that returns a fixed reply,
  collected the reply and retired the test home. With a `.claude` or `.opencode` folder planted in a parent folder of
  the test home or its project, where OpenCode could read it as configuration, the client refused before creating
  anything; the fix is a location with no such folder above it. A later run, after those changes, used this repository's
  code, installed through the launcher on a Windows user profile whose folders were redirected and whose path contains
  spaces, starting with an empty Bun cache: the skill appeared in the list of available skills, its instructions loaded
  only when an agent activated it, and the client stopped the test home it had started, after checking that its process
  still matched the recorded process ID, start time, executable and arguments.
- Ubuntu 24.04 under WSL 2 (ext4, an ordinary user, Linux Bun): 344 pass, 104 are skipped as Windows-only tests, 0 fail.
  The same headless run passed, and so did an interrupt of a busy session and OpenCode's terminal interface attached by
  hand to the test service with `--server`, which showed the reply; that is not a tracked viewer. On Linux the client
  stops a test home's service only gracefully: if it cannot prove the process has exited, it does not kill it, and keeps
  the test home recorded as held for the session that started it; the skill's lifecycle reference covers what that
  session does next. Tests cover that case.
- Tracked viewers (Windows only) have not passed their check. In the one real run, the Windows Terminal tab opened but
  did not report within the client's 15-second limit that OpenCode had started there, so the client reported the outcome
  as uncertain (`lifecycle-ambiguous`) and kept its record of the viewer; the skill's lifecycle reference covers
  clearing that record. A `task` whose viewer's outcome is uncertain still sends its prompt and waits for the reply, so
  don't send it again.

TODO(release): rerun the client's tests, its test home runs and the redirected-profile install on the release tag, and
the Windows Terminal viewer check, which has not passed yet.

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

Report problems with ACF's changes in this repository's
[issues](https://github.com/DefendTheDisabled/acf-opencode/issues). If a problem also happens in upstream OpenCode,
report it upstream: <https://github.com/anomalyco/opencode/issues>. Offering ACF's changes upstream is separate from
these releases.

## Your data

ACF adds its own tables and records to the database it opens, and opening a database applies ACF's migrations to it. Do
not point ACF at a database that another OpenCode is using, and do not assume upstream OpenCode can open a database
after ACF has used it. To move existing data into ACF, work on a copy and keep the original unchanged. Make the copy
while nothing is using the database (no OpenCode window, command or service running on it), and copy the `-wal` file
beside the database file with it, if there is one: it can hold changes not yet written into the database file.

## License

MIT, like OpenCode. See [LICENSE](LICENSE) and [NOTICE](NOTICE). OpenCode and the OpenCode logo are trademarks of
Anomaly; their use here names the software this fork is built on and does not suggest endorsement.
