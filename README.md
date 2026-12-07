# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not built by the OpenCode team and is
not affiliated with it.**

<a href="https://opencode.ai">
  <picture>
<source media="(prefers-color-scheme: dark)"
srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg"> <img alt="Built with OpenCode"
src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20"> </picture> </a>

The Agentic Collaboration Framework for OpenCode (ACF-OC, repository `acf-opencode`) is a fork of OpenCode v2. The
Agentic Collaboration Framework (ACF) runs teams of AI agents on long-horizon, multi-step work. acf-opencode is the
platform ACF runs on.

In ACF you work with one primary agent, the _Principal_. It is not an orchestrator that hands off tasks; it is a
principal in the sense that there is a principal investigator in a research project. The Principal can delegate
substantive work to a subagent called _Partner_, and the Principal and Partner can both delegate to _Associates_ and
_Assistants_. The Principal determines what level of orchestration complexity to engage in, how much of its work to
offload, and whether to collaborate with Principals from its own project or other projects.

This README describes the fork's changes in terms of _lead agents_ rather than ACF's roles, because the fork does not
require those roles. A lead agent plans the work and delegates parts of it to subagents that research, review and
build, often several at once and several levels deep. A lead agent can be a primary agent or a subagent with broad Task
permission, that is, permission to start a wide range of subagents of its own (in OpenCode v2, the `subagent`
permission); in ACF, the Principal is a lead agent. The work can go on for hours, often with a limited need for user
oversight.

Agents communicate in three ways:

- **Parent and subagent.** As in upstream OpenCode, a parent starts a subagent with the subagent tool, and the two
  exchange A2A (agent-to-agent) messages; the subagent's final answer to its parent is its _A2A return_.
- **Between sessions.** Primary agents in different sessions give each other tasks and messages with the Interlink
  tool, part of this fork. Interlink stamps every message with its sender and time; agents reach each other's sessions
  by ID, and a primary agent can reach the user with a User Task, which lets OpenCode move from parent→child messaging
  to messaging between many callers (see _Interlink_).
- **Within a job.** Primary agents and subagents can coordinate on specific jobs in ISC (InterSession Coordination)
  channels, from a separate, optional ACF plugin. Think of it like Slack, but local, integrated into OpenCode, and
  scoped to specific jobs that agents create, manage and close.

Two optional ACF plugins carry understanding within and across sessions. ICM (Intelligent Context Management) lets
agents curate their own context in place of OpenCode's built-in compaction, through the context-management API this
fork adds. SAMS (Stateful Agentic Modeling System) holds each project's state, the model of the project that agents
build and revise, for the projects you set up to use it.

ACF's other parts live in their own repositories: its agent roles, protocols and skills in the [ACF
hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework), and each of its plugins in a repository of
its own (see _Part of ACF_). acf-opencode is the version of OpenCode that ACF's plugins require. However, acf-opencode
also runs without them, and its innovations and fixes are meant to be merged into upstream OpenCode or patched into a
user's own build.

You run acf-opencode from a clone of this repository. The recommended first run uses its update and rollback launcher,
which gives it folders, a database and a service port of its own, apart from any other OpenCode installation (see
_First run: keep it separate_). To try the fork, start at [Requirements](#requirements); to set up ACF itself, with its
roles, protocols and plugins, start at the ACF hub.

## Why the fork changes OpenCode

Delegation-heavy work focused on agentic collaboration exposed limits in OpenCode. Three stood out in OpenCode v2.2.5:

1. **A subagent's final answer could be lost.** A subagent's final A2A return to its parent failed to deliver if the
   subagent had ended its turn while work it had started in the background, such as an asynchronous subagent (one left
   running while its caller keeps working), was still running. The parent received the message that ended that turn as
   the subagent's answer. When the background work finished, the subagent was woken and wrote its final answer, which
   never reached the parent. Upstream fixed this in v2.3.0 with a different design (see _Async subagent protocol_).
2. **An unanswered permission request held up the work.** A tool permission request that nobody answered kept the
   agent that made it, and every agent waiting on that agent's result, waiting until the user answered it.
3. **A sustained outage could use up the retries.** OpenCode retries an agent's model request automatically when it
   fails with a retryable error, such as a rate limit, a provider server error or a dropped connection. When the
   provider gave no wait time, those retries, ten at most, were scheduled to wait about 84 seconds in all. A sustained
   provider outage could use them up and end the turn, even when nobody was watching and a lead agent was waiting on
   that turn's result.

Two capabilities were missing from OpenCode itself.

The first was a way for lead agents in different top-level sessions to give each other work inside OpenCode, and to
assign the user a task: OpenCode's own question tool holds the agent until the user responds, while a User Task lets
the agent keep working, or wait only where its next step needs the answer (see _Interlink_, which includes User Tasks).

The second was support for context management: letting the agent decide what stays in the context its model sees,
instead of leaving automatic compaction to summarize the conversation for it. ICM first ran on OpenCode v1, where it
applied the agent's decisions by rewriting each request's messages in a plugin hook, work that grew with the length of
the conversation. On OpenCode v2 that approach was even less efficient, and it ran into problems that came from
OpenCode having no place to keep ICM's decisions. ICM had to repeat OpenCode's conversion of the stored conversation
into a request on every model call; OpenCode's `/compact` command could put back into the model's view what ICM had
removed from it; and undo, forking a session or a restart could lose ICM's decisions.

So rather than work around OpenCode again, we, ACF's developers, gave OpenCode full support for context management: an
API through which OpenCode keeps a context-management plugin's decisions with the session and applies them itself
whenever it loads the session's history for a model request. With that support, a context-management plugin such as
ICM can keep what the work needs better than automatic compaction can, because the agent that will continue the work,
rather than a separate summarizer, chooses what its context keeps. [Context-management API](#context-management-api)
explains what the API does, the case for that approach and what it costs.

In changing OpenCode we followed three rules. Where we found a defect that was harming our work, we fixed it. Where a
new feature was warranted, we built it. Where efficiency could be improved, we iterated to realize the gains.

Many changes stay off until a setting turns them on, and ACF's [configuration
template](acf/config/opencode.example.jsonc) turns several of them on; others do nothing until a plugin uses them. Work
a plugin can do stays in the plugin, and a change to OpenCode itself has to be worth carrying through every merge of a
new upstream release into the fork. Many of these changes began as patches that ACF's agents used daily on
OpenCode 1.x. [ACF-CHANGES.md](ACF-CHANGES.md) describes the main changes, their defaults and how they differ from
upstream.

## What ACF adds

These are the changes that matter most for long-running, multi-agent work. [ACF-CHANGES.md](ACF-CHANGES.md) lists all of
the fork's material changes, with each one's default, how it differs from upstream and the incidents and figures behind
it. Unless a link gives another source, the incidents and figures below come from ACF's own records of its work.

Each feature has one of five statuses:

- _On by default_: active without any setting. Unless an entry names a setting that turns it off, there is none.
- _On in ACF's configuration_: off by default, and turned on by ACF's [configuration
  template](acf/config/opencode.example.jsonc), when you use it as your configuration (see _Configure_).
- _Off unless you turn it on_: off by default and in the template.
- _For plugins_: does nothing until a plugin uses it.
- _Separate tool_: not part of OpenCode; you install it, and it starts ACF and switches it between builds.

| Feature | What it does for you | Status |
| --- | --- | --- |
| [Async subagent protocol](#async-subagent-protocol) | When a subagent ends its turn while its background subagents still owe it results, its task stays open for its final answer | On by default (no switch) |
| [Model profiles](#model-profiles) | When an agent delegates a task, it can pick which of the target agent's models does it | On in ACF's configuration |
| [Interlink](#interlink) | Primary agents in different sessions on one OpenCode service send each other tasks and messages, and get the tasks' answers back | On in ACF's configuration |
| [Sessions window](#sessions-window) | See a session's tree of subagents, and which sessions are waiting for you | On by default |
| [Permission request timeouts](#permission-request-timeouts) | A permission request nobody answers expires, so unattended work doesn't stop until you return | On in ACF's configuration |
| [Persistent retries](#persistent-retries) | Longer retry waits give a provider outage more time to clear before an agent's turn ends | On by default |
| [A busy service is waited for](#a-busy-service-is-waited-for) | A background service that stops answering is waited for, not replaced, which would interrupt every session | On by default |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response) | Tools OpenCode runs start only after the response that called them has finished normally and been accepted | On by default |
| [Safer undo](#safer-undo) | Undo never deletes a directory, and won't restore files across a snapshot that failed | On by default |
| [Stored notices](#stored-notices) | Supported notices are stored in the conversation instead of being added to one request at a time, avoiding needless changes that can cost the model its earlier reasoning (on Claude, and on GPT-6.2 and later) or its cached prompt | On by default |
| [MCP boot wait](#mcp-boot-wait) | After a restart, a session waits briefly for its MCP tools, which avoids some needless losses of its cached prompt and earlier reasoning | On by default for sessions with recorded token usage |
| [Context-management API](#context-management-api) | A plugin such as ICM can manage what the model sees, in place of automatic compaction | For plugins |
| [Update and rollback launcher](#update-and-rollback-launcher) | Prepare a new build while you work, switch to it with one command and go back with another, unless the new build has updated the database to its own version (a migration), after which the launcher won't go back | Separate tool |

### Delegation and coordination

#### Async subagent protocol

_Always on; there is no switch._ ACF's agents often hand work to a subagent that starts subagents of its own in the
background and keeps working. In upstream OpenCode v2.2.5, if such a subagent ended its turn while that work, or a
background shell command it started, was still running, its caller took the message that ended the turn as the
subagent's answer, and the real answer, written later, never arrived (upstream issue
[#48826](https://github.com/anomalyco/opencode/issues/48826)). In this fork, if a subagent ends its turn while subagents
it started asynchronously still owe it results, that turn end is not its answer: its task stays open, and the answer the
subagent writes once those results are in is what reaches its caller. A background shell command the subagent starts
counts the same way if the subagent marks it as one to wait for (`attach: true`). Upstream fixed the lost answer in
v2.3.0 with a different design: a subagent reports to its caller each time it goes idle, and a report sent before its
work is done is labelled as still running. In the same release, upstream also made every subagent run in the background
([#63382](https://github.com/anomalyco/opencode/pull/63382)); on v2.4.3 this fork keeps its own protocol instead. In the
full TUI and at the main prompt of `opencode mini`, interrupting can take two steps. When the client can see that a
running session has subagents working in the background, the first interrupt stops the session, and any subagent it is
waiting on, but not those background subagents: they keep working, and a result sent back to the session can start it
again. If the session is then idle and the client still sees subagents running under it, interrupting again stops them;
the hint can say `interrupt subagents` (or `stop subagents` in `opencode mini`). If a result has already started the
session again, the next interrupt follows these rules afresh. Otherwise, and always in Mini's subagent inspector and the
desktop app, an interrupt stops the session and its running subagents in one step. Upstream's interrupt stops the
session and any subagent it is waiting on, but leaves background subagents running.
[ACF-CHANGES.md](ACF-CHANGES.md#multi-agent-work) has the full rules.

#### Model profiles

_On in ACF's configuration: an agent uses profiles once its configuration file lists them, and the template lists
example profiles to fill in._ Stock OpenCode gives each agent one configured model, and its subagent tool tells the
caller to override it with a full model ID only when the user explicitly asks. In this fork an agent can have several
named model profiles, for example one from Anthropic and one from OpenAI, and the agent delegating a new task picks one
for it, or uses the first one listed, the default: a cheaper model for routine work, a stronger one when the stakes are
high, or, for a review, a model from a different family than the author's, which is less likely to share the author's
blind spots. Continuing a subagent does not reset it to the default. ACF's role features, such as model-specific
sections in an agent's prompt, turn on separately, wherever the configuration that applies declares one
([details](ACF-CHANGES.md#multi-agent-work)).

#### Interlink

_On in ACF's configuration (`interlink.enabled`)._ ACF runs lead agents in several top-level sessions at once, often in
different projects. Stock OpenCode's delegation reaches only a session's own subagents; Interlink lets those lead agents
give each other work directly. An agent sends another session a task or a message with one tool call and keeps working.
A task's answer comes back to the sender as a tracked reply, and OpenCode keeps the list of tasks still owed up to date
through Stop, undo and restarts.

Interlink stamps every message with its sender and time: each task, message or reply one agent sends another arrives
with a first line that names the sending agent, its model, its project and its session, and gives the local date and
time. Each session has an address, which agents see in that form and reach by its session ID. The user has one too:
with User Tasks on, an agent can send the user a task (below), and `interlink` permission rules call the user `@user`.
This lets OpenCode move from parent→child messaging to messaging between many callers: several sessions can give one
session tasks, and each task's answer goes back to the session that sent it.

To send another session a new task or message, Interlink must be on in both sessions' projects, and both sessions must
run on the same OpenCode background service, the one process that holds your sessions and that your windows connect to,
or in two homes enrolled on one computer under the same user account (below); `interlink` permission rules decide which
agents may reach which. Limits on how much two agents can send each other stop an exchange from running unchecked. When
Interlink and its origin labels are on for a session, OpenCode labels the prompts it admits over HTTP by their route, so
agents can tell your messages apart from each other's: the message box of the full TUI or `opencode mini`, OpenCode's
command line (`opencode run` or automatically sent start-up text, sender not identified), an Interlink script, or an
unidentified program. A label does not verify the sender; `interlink.marker: false` turns these labels off.

![Interlink messages in the full TUI, collapsed and expanded](docs/images/interlink-message-collapsed-expanded.png)

_Two Interlink messages in the full TUI: one collapsed to its header, one expanded to show its sender, time and text._

This is what lets ACF work as a team of leads rather than one hierarchy under one session: leads in different projects
hand each other work and get answers back while their own work goes on. This fork's first release was prepared that way,
across ACF's component projects. [Interlink in detail](docs/acf/interlink.md) covers delivery, the limits, the labels
and the tools; [ACF-CHANGES.md](ACF-CHANGES.md#multi-agent-work) has the settings.

_User Tasks: off unless `interlink.user_tasks` is `true`, and they need Interlink on._ ACF's example configuration turns
them on. When a primary agent needs a decision or input from the user, it sends a User Task; `interlink` permission
rules for `@user` set which agents may (ACF's example configuration allows its Principal, the lead role among ACF's
agents). Where User Tasks are on, they replace OpenCode's own question tool, which agents there no longer have. An agent
whose next step needs the answer waits for it: the task's form takes the prompt's place in its session, as a question
does, with the agent's explanation and any choices it offers. Esc leaves the form: the agent goes on without an answer,
and the task stays open. Otherwise the agent keeps working. In the full TUI (OpenCode's full-screen terminal interface,
not `opencode mini` or the web app), a count on the home screen and a notice banner above each session's prompt show
the open User Tasks, and the command palette's *User Tasks* entry opens the *User Tasks* list. Under *Pending* it lists
them, and also the pending permission requests and questions when `session.pending_asks` is on, each with its session
and, for a User Task, when it was sent and how long ago. Choosing a task opens its session at its
**Interlink: User Task to the user** entry, with the agent's full explanation directly below it, and puts the prompt in
reply mode: a line above the prompt names the task, and the next message you send, files included, is your answer. Esc
leaves reply mode. An answer sent while the agent is busy is accepted, and reaches the agent as any message sent then
would. The agent that assigned a task can also cancel it. The list ends with *Completed*, the recently ended User
Tasks, and the Sessions window's *User Activity* view lists what you typed, and your answers on User Task forms, across
all sessions, newest first. [User Tasks in detail](docs/acf/interlink.md#user-tasks) covers the rest.

_Interlink networking, phase 1a: off until a home is enrolled._ Interlink can link separate OpenCode homes on one
computer, under the same user account, over loopback with mutual TLS. A home is a set of configuration, data and state
folders with its own service and database. A home takes part only after it is enrolled, with the home stopped; until
then it starts as before. [Between homes on one computer](docs/acf/interlink.md#between-homes-on-one-computer) shows how
to enroll two homes and what agents then see; [ACF-CHANGES](ACF-CHANGES.md#multi-agent-work) lists it (*Interlink
between homes on one computer*). Later phases, linking a user's homes on their other machines and then team networks,
are direction only.

#### Sessions window

_On by default in the full TUI, with no switch; it replaces upstream's bottom panel._ When many agents work at once, you
need to see what each is doing and which one is waiting for you. Upstream's bottom panel lists either the active
subagents of a session (running, or with jobs still running) or the inactive ones, up to five rows high. The Sessions
window shows the session tree, from the top session through its agents' tasks and subagents, ordered by recent activity,
and marks sessions with a permission request or question waiting for you. Its other views list what you typed across all
sessions (*User Activity*, see _Interlink_), the background shell commands of the session and its subagents, and the
current session's terminals. From the window you can interrupt a shell command, a running subagent, or the subagents
still running under an idle one; session rows follow the same interrupt rules as the prompt
([details](ACF-CHANGES.md#sessions-window-and-terminal-ui)). With `session.pending_asks` on in `cli.json`, the notice
banner above the prompt can show pending permission requests and session questions. In a top session's view, the banner
leaves out requests and questions from that session and its known subagents, since that view's own prompt area shows
them; in a subagent's view, the banner can include those from its own family too. Choose a permission request to answer
it here, or a question to open its family's top session view.

![The Sessions window in the full TUI](docs/images/TUI-session-tree-view.png)

_The Sessions window: a lead session with its subagents, inactive sessions folded, and the sessions it has exchanged
Interlink messages or tasks with, grouped by project._

### Unattended work

#### Permission request timeouts

_On in ACF's configuration (`permission_timeout`, 10 minutes in the template)._ While a tool call waits for your
permission, its agent waits, and so does any agent waiting on that agent's result. Stock OpenCode v2.2.5 never times the
request out, so unattended work stops until you come back. In this fork an unanswered request expires after the set
time: the tool call is refused, and the agent carries on without that access. For a folder outside the project, the
expiry message lists the folders its allow rules already name, so the agent can fix a mistyped path. If it still needs
the access, it can ask again with its reason (the `request_access` tool), and that request waits for your answer with no
time limit. In ACF's use on OpenCode 1.x, most of the requests the user saw were ones they did not want to grant,
usually for malformed paths. [ACF-CHANGES.md](ACF-CHANGES.md#permissions) has the details.

#### Persistent retries

_On by default; `retry.persistent: false` restores upstream's policy._ When an agent's model request fails with an error
OpenCode classifies as retryable, such as a provider outage, a rate limit or a dropped connection, OpenCode retries it.
If all ten of upstream's retries fail and the provider gives no wait time, their waits total about 84 seconds before the
turn ends. That suits a chat someone is watching, but in unattended work it leaves any lead agent waiting on that turn
without a result. Upstream retries a provider whose host cannot be reached for up to an hour; this fork treats that like
any other outage. This fork allows up to eight retries in one outage, with waits that double from about 2 seconds to
about 4 minutes, varied a little at random, about eight and a half minutes in all if all eight run; a provider that asks
for a longer wait gets it, up to 15 minutes per wait. Separately, retrying stops at the next failure after 3 hours of
failures (15 minutes in ACF's template; `retry.give_up_after`). Usage-limit waits, described next, are the exception:
they don't count toward that limit and can continue after it. A provider plugin can also tell OpenCode you have hit a
usage limit and when it resets; OpenCode then normally waits that long, up to seven days per wait.
[ACF-CHANGES.md](ACF-CHANGES.md#safety-and-recovery) has the full rules, and its [Known
limits](ACF-CHANGES.md#known-limits) the caveats of usage-limit waits.

#### A busy service is waited for

_On by default, with no switch; departs from upstream._ OpenCode v2 normally runs one background service that your
windows, agents and commands share, and while it is busy it can stop answering for a while. In upstream OpenCode v2.2.5,
a window or command that connects during about six seconds of silence can treat the service as dead, stop it and start a
new one, which interrupts every running session (upstream issue
[#64274](https://github.com/anomalyco/opencode/issues/64274)). In this fork silence alone never ends the service:
windows keep reconnecting, and a command waits about three minutes before reporting that the service may be busy and was
left running. A session tab whose view fails to reload stays open with a notice; it closes only when a fresh read
confirms the session is gone. [Troubleshooting](docs/acf/troubleshooting.md) explains the messages, and
[ACF-CHANGES.md](ACF-CHANGES.md#safety-and-recovery) the details.

### Safety

#### Tools wait for a finished response

_On by default, with no switch._ Upstream starts the tools a response calls, such as a shell command or a subagent task,
while the response is still arriving. In October 2026, on ACF's OpenCode 1.x build, which did the same, a provider
refused a response within seconds, but the subagent task it had started ran for about 54 minutes before OpenCode learned
of the refusal. Because that response was recorded as refused, the model never saw the task's result, and when the
session was told to continue, the lead agent ran the task again. In this fork, tools that OpenCode runs itself start
only after the response has finished normally and been accepted; if it is refused, fails, is stopped or ends without a
finish reason, they never run, and the session records them as not run. Tools the provider runs on its own side are not
covered ([details](ACF-CHANGES.md#safety-and-recovery)).

#### Safer undo

_On by default where file snapshots are on (by default in Git projects; `snapshots: false` turns them off); there is no
switch for the safeguards themselves, and some undo requests that upstream would carry out are refused._ OpenCode
snapshots your files as agents work, so that `/undo` can put them back. When undo has to remove something the snapshot
doesn't have, such as a file created after it, upstream deletes it recursively, which can erase a whole directory and
any Git repositories inside it. In this fork undo and redo check every path first and refuse the whole request if any
path is unsafe, such as a directory, a symbolic link or junction, or a path inside another repository; they remove only
single files. A snapshot that fails is reported, and undo won't restore files across it: on ACF's OpenCode 1.x build, an
unnoticed snapshot failure once led undo to put files back to versions about two weeks old.
[ACF-CHANGES.md](ACF-CHANGES.md#safety-and-recovery) has the details.

### Model requests and context

#### Stored notices

_On by default; a model can be set back to request-only notices (`settings.notices.requestOnly: "allow"`)._ OpenCode and
its plugins add short notices for the model, such as status lines and reminders. Upstream can add a notice to a single
request without storing it, so a later request can carry it somewhere else or not at all. On Claude models that use
Anthropic's [preserved thinking][preserved-thinking], requests send the model's earlier reasoning (thinking blocks)
back, and a change to the conversation above such a block makes the API, depending on the model and settings, reject the
request, drop that reasoning, or give the model reasoning about content that has since changed. On GPT models, a change
can shorten the part of the prompt the cache reuses, and from GPT-6.2 on, OpenAI's API also [drops the model's earlier
reasoning][openai-prefix] that follows content inserted or edited before it, so the model may have to redo that
reasoning. This fork stores supported notices as messages in the conversation. Unless a model is set back to
request-only notices, OpenCode also undoes, with a warning, an external plugin's changes that would move an agent
request's messages or add text to just one request.
[ACF-CHANGES.md](ACF-CHANGES.md#model-requests-and-caching) has the details and figures.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
[openai-prefix]: https://developers.openai.com/api/docs/guides/keep-prefix-unchanged

#### MCP boot wait

_On by default, with nothing to enable: it applies to any session for which OpenCode has recorded token usage from an
earlier model request, which it does automatically._ After a service restart, or when an idle project is reopened, the
project's MCP servers reconnect in the background. A model request sent before they are ready lacks their tools, and
that change to the tool list can invalidate the session's cached prompt and the model's earlier reasoning: Claude's
[preserved thinking][preserved-thinking], and from GPT-6.2 on, the reasoning items OpenAI's API [drops after a prefix
change][openai-prefix]. In this fork, a session with recorded token usage can wait up to 15 seconds, counted from the
project's first connection attempts, then goes ahead with the tools that are ready; a new chat waits at most two
seconds, as upstream does. Setting `mcp_boot_wait_ms` to a whole number from 0 to 2000 turns the longer wait off
([details](docs/acf/configuration.md#mcp-boot-wait)).

#### Context-management API

_For plugins; ACF's ICM plugin uses it._ Long sessions outgrow the model's context window. Stock OpenCode's answer is
compaction: by default, a separate request summarizes the older conversation, and the summary replaces it in what the
model sees. This API lets a plugin take that job over for the sessions it chooses and decide how each session's history
is shown to the model. OpenCode keeps the plugin's decisions with the session and applies them itself whenever it loads
the session's history for a model request; decisions that still apply survive undo and forking, and all survive a
restart. Native compaction, `/compact` included, stays off for those sessions. Sessions outside context management
normally use native compaction. The API is built to serve other context-management plugins as well as ICM.

With ICM, the agent doing the work assesses its context at points ICM sets, or whenever the agent chooses, and decides
item by item, with the work ahead in view, what to keep, what to reduce to exact passages or a summary it writes, and
what to remove, instead of a separate summarizer replacing everything older at once. ICM chooses what to set aside
itself only when the next request risks exceeding the model's input limit: it first tries the usable edits the agent has
queued, then may set aside eligible recent tool output, which stays in storage. Managing context has costs: it takes the
agent's turns, and an edit to earlier context can stop prompt-cache reuse past that point and cost the model its
reasoning after it: on Claude models with preserved thinking it invalidates the thinking blocks after the edit, and from
GPT-6.2 on, OpenAI's API [drops the reasoning items][openai-prefix] that follow it.
[ACF-CHANGES.md](ACF-CHANGES.md#context-management-api) describes the API; ICM's README gives its
[benchmarks](https://github.com/DefendTheDisabled/intelligent-context-management#benchmarks),
[performance](https://github.com/DefendTheDisabled/intelligent-context-management#performance) and costs.

### Running ACF

#### Update and rollback launcher

_A separate tool in `acf/launcher`; it leaves OpenCode's defaults unchanged._ Without it, moving a clone to a new build
means checking it out, installing its packages and restarting OpenCode's background service, and going back means doing
it all again. The launcher keeps two builds, called slots, as Git worktrees of your clone.
`acf-update prepare <release>` checks a release, or any branch or commit of your own, out into the slot not in use,
installs its packages and test-starts it in a throwaway folder while you keep working. `acf-update apply` holds new ACF
windows, waits for open ones to close, asks before stopping sessions that are still running, switches to the prepared
build and lets the held windows open once its service answers. `acf-rollback` returns to the build you updated from. The
`acf` command it installs runs the current build with the launcher's own folders. ACF's own daily build is updated the
same way, by the private launcher this one generalizes. _First run: keep it separate_ shows how to install it.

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
The launcher was tested on Windows 10 and on Ubuntu 24.04 under WSL 2 (Windows Subsystem for Linux). It refuses to run
on macOS, because it does not implement macOS process discovery. Run `apply` and `acf-rollback` in a terminal of your
own, not in a shell inside OpenCode, and close ACF windows not started with the launcher's `acf` command, including the
desktop app. [docs/acf/launcher.md](docs/acf/launcher.md) has the details, including [what a switch costs running
sessions](docs/acf/launcher.md#what-a-switch-costs-running-sessions).

### Also changed

These are some of the smaller changes; [ACF-CHANGES.md](ACF-CHANGES.md) covers them and the fork's other material
changes.

- **Permission prompts that show the request** (on by default, no switch): the generic permission prompt, used for
  requests without a prompt of their own, shows the details a plugin or MCP request supplies, not just the tool's name;
  the full TUI adds _Allow until restart_ where it can save the request's scope exactly, a confirmation for _Always
  allow_ and a list of saved approvals.
- **Content-filter recovery** (off unless configured with `content_filter_fallback`): when a provider ends a response
  with the `content-filter` finish reason, OpenCode can retry and, after repeated blocks, switch to a fallback model, if
  you pair one with that model. Even with recovery off, a response recorded as a content-filter refusal is left out of
  later requests.
- **Delegation cache keep-alive** (off by default; `cache_hold.enabled` sets the default for all agents, and
  `agents.<name>.cache_hold` overrides it for one): while an agent waits for subagents, OpenCode can resend its most
  recent request, if it qualifies, to try to keep the agent's prompt in the provider's cache; each attempt is a real
  request, billed or counted against usage limits, and the net effect on cost is not yet quantitatively measured
  ([settings](docs/acf/configuration.md#delegation-cache-keep-alive)).
- **Click a path to show it** (on by default in the full TUI, no switch): click a supported absolute file path in a
  reply to show it in your file manager; it never opens or runs the file.
- **Faster first open of the Sessions window:** about 0.2 seconds instead of 5 for a 697-session family in ACF's
  benchmark.
- **Sidebar per window:** the sidebar toggle (`<leader>b`: the leader key, Ctrl+X by default, then B) changes only its
  own window; Settings → Sidebar sets the default for every window.
- **Locked database:** with OpenCode's database in its usual mode (WAL), when another connection holds the write lock,
  OpenCode retries the write for up to 30 seconds instead of freezing every session while it waits.
- **Bundled Interlink skill:** `acf/skills` ships the `/sub-instance-interlink` skill and its command-line client,
  separate from native Interlink. With them, agents reach a session by its ID, on their own OpenCode service or another
  one on the same computer, and set up test homes (separate OpenCode folders, database and service) for testing builds.
  [The bundled Interlink client](docs/acf/interlink-client.md) covers what it needs and how it was tested; the launcher
  registers the skill for you; [Configuring ACF](docs/acf/configuration.md#skills-bundled-with-the-fork) covers
  registering it by hand.
- **Upstream's experimental feature flags and automations:** upstream turns most experimental feature flags on when it
  runs from source; in ACF they start off ([settings](docs/acf/configuration.md#experimental-features-in-source-runs)).
  Automations stay on but run scheduled prompts only; other kinds are refused
  ([settings](docs/acf/configuration.md#scheduled-prompts)).
- **For plugin authors:** the _Plugin API_ section of ACF-CHANGES.md lists what ACF adds. TUI plugins should read
  `ctx.client` each time they make a call: after a managed reconnect to a service that moved, it uses the new address
  and credentials, while a client kept in a variable, or a call already in flight, stays with the old service.

## Part of ACF

ACF's protocols, roles and skills, which its agents follow, live in the [ACF
hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework); its [Why ACF
exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists) sets out the larger
premise. ACF's plugins have their own repositories:

- ICM, Intelligent Context Management, which lets agents curate their own context: the agent doing the work decides
  what stays in its context, and in the sessions ICM manages it replaces OpenCode's automatic compaction (see
  _Context-management API_): <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System, ACF's state system: it holds each project's state, the model of the project
  that agents build and revise across sessions. It is off until you name the project folders it covers, and works in
  the projects you then set up to use it: <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, InterSession Coordination, job-scoped coordination channels for sessions on one machine. In each job, which
  agents create, manage and close, the sessions share a plan and an append-only message log. A separate machine queue,
  shared by every session using the same ISC folder, lets work that needs to reserve machine time take turns. Installing
  ISC also installs its coordination console, which shows ISC's jobs and the service's open sessions inside the TUI, on
  Windows and Linux ([the console](docs/acf/configuration.md#the-isc-coordination-console)). ISC's README covers its
  setup and how to leave the console out: <https://github.com/DefendTheDisabled/intersession-coordination>

ISC and Interlink do different jobs. The Interlink tool, part of this fork, sends messages or tasks to another top-level
session on the same OpenCode service, or in an enrolled home on the same computer, and tracks task returns. ISC gives
the sessions in a job (a group of sessions coordinating related work) a shared plan and message log they can consult,
and a queue for work that needs to reserve machine time.

When you install one of ACF's plugins, use the acf-opencode release its README names as tested; see _Releases_.

## Status

- **Upstream base:** OpenCode v2. Each release names the upstream release it builds on (see
  [Releases](https://github.com/DefendTheDisabled/acf-opencode/releases)); ACF-CHANGES.md states the current base and
  lists the [upstream changes it keeps differently or
  declines](ACF-CHANGES.md#upstream-changes-acf-keeps-differently-or-declines).
- **Windows:** ACF's daily platform.
- **Linux:** tested on Ubuntu 24.04 (WSL); see _Platform status_.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read [ACF-CHANGES.md](ACF-CHANGES.md)
before relying on a feature. ACF applies its own migrations to its session database; read _Your data_ before reusing an
existing OpenCode database.

## Requirements

- [Git](https://git-scm.com).
- [Bun](https://bun.sh) 1.4.4 or a later 1.x release; this release was tested with 1.4.4. Installing packages and
  running OpenCode from source do not check the Bun version. These do, and refuse an earlier Bun or another major
  version:
  - the CLI's `bun run build` and `bun run pack` in `packages/cli`;
  - the launcher, when it prepares, starts or switches a build, checking against the Bun version that build declares
    (`packageManager` in `package.json`); with a later Bun, `prepare` and switches print the declared version and carry
    on ([details](docs/acf/launcher.md#installing));
  - the bundled Interlink client, on commands that can start a test home or open a viewer, before it starts anything or
    sends a task; with a later Bun it notes that the Bun is newer than the tested 1.4.4 and carries on. Its commands
    that only contact a running service do not check.
- On Linux, `lsof` on `PATH`: OpenCode's `service stop` uses it to confirm which process it stops, and the launcher
  refuses to install, update, roll back or stop ACF without it ([details](docs/acf/launcher.md#installing)).
- [Node.js](https://nodejs.org) on `PATH` if you run the test suites; a few tests start it (tested with 24.12).
- For the [bundled Interlink client](docs/acf/interlink-client.md), for the test homes it manages and for tracked
  viewers: `ss` on Linux (in the `iproute2` package); on Windows, permission to run its PowerShell scripts, and Windows
  Terminal for tracked viewers (if it is missing, a task's default viewer is skipped and a requested viewer is refused).
  Ripgrep (`rg`) is optional for launch, but OpenCode's grep and glob tools need a usable `rg` in the test home. That
  page says which command needs what, and what happens without each.

## Get the source

```bash
git clone https://github.com/DefendTheDisabled/acf-opencode.git
cd acf-opencode
git tag --list '*-acf.*'        # ACF's releases
git checkout <release>          # one of those tags: the release your plugins name, or the newest if you use none
bun install --frozen-lockfile   # for the tests and the manual first run; the launcher installs each build it prepares
```

## First run: keep it separate

A source checkout uses OpenCode's usual config, data, state and cache folders unless you override them, and an existing
OpenCode installation keeps its settings, plugins and sign-ins there. Source checkouts that share a data folder and keep
the default database for source runs open the same `opencode-local.db` file. The
[launcher](#update-and-rollback-launcher) gives ACF folders, a database and a service port of its own. Install it from
your clone, giving the release to start with. The install ends by printing how to add its folder to your `PATH` (the
folders your shell searches for commands), with a line that does it at once in PowerShell on Windows or in a POSIX
shell such as bash on Linux; do that before the `acf` commands:

```bash
bun --no-env-file --no-install acf/launcher/launcher.ts install <release>   # creates ~/acf-oc-home, starts ACF's service
acf auth login                         # connect a model provider
acf models                             # list the models it can use
acf /home/you/project                  # on Windows: acf C:\Users\you\project
acf-update stop                        # stop ACF's service when you are done
```

Start in a project you trust: OpenCode reads configuration from the project and the folders above it. To set things up
by hand instead, follow the [first-run guide](docs/acf/first-run.md), which defines its own `acf` command. If you set a
home up that way first, stop its service with that `acf service stop` and close its windows before you install the
launcher there. Then turn on ACF's features as _Configure_ describes.

## Configure

Start from [acf/config/opencode.example.jsonc](acf/config/opencode.example.jsonc). Copy it, fill in the values in angle
brackets, and save it as `opencode.jsonc` (merging it into one already there) in the config folder of the ACF home the
launcher made, while ACF's service is stopped (`acf-update stop`), so the service reads it when it starts;
`acf-update status` prints the folder. One provider
and one model profile per agent are enough to begin. The agents' prompts come from the ACF hub: put its prompts folder
next to your copy of the template, or delete the template's `system` lines to use OpenCode's default prompt.
[Configuring ACF](docs/acf/configuration.md) covers the manual route, the skills the launcher adds, the settings that
moved out of `experimental.*`, where OpenCode looks for configuration, and the settings of the MCP boot wait and the
cache keep-alive.

OpenCode's own documentation applies to everything ACF does not change:
[configuration](https://opencode.ai/docs/config), [providers](https://opencode.ai/docs/providers) and the [command
line](https://opencode.ai/docs/cli).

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

This release was tested on Windows 10 and on Ubuntu 24.04 under WSL 2 (ext4 file system), with Bun 1.4.4, the version
the repository declares, and Node.js 24.12. The runs covered the test suites of 14 packages, listed in [Platform status
details](docs/acf/platform-status.md), and the repository's three type checks: `bun run typecheck:tsc`,
`bun run typecheck` and `bun run typecheck:acf`. The suites ran at commit `97dae3ee05`, except in eight packages:
`client` at `a6df360530`, `script` at `38abfe444f`, `schema` at `f60cbfe9e5`, and `core`, `cli`, `server`, `sdk` and
`tui` at `f60cbfe9e5` on Windows and at `20515cb9ce` on Linux, whose packages are the same. Each package's folder is the
same at the commit its suite ran at as in this release, except that, when the history was rewritten for publication,
the commit IDs named in 15 files of the tests of `core`, `server` and `tui` were changed to the new IDs: in comments,
one test's name, two test constants and one test fixture. The 14 test files among them ran on the tree before that
change and at `ee3120f8ef`, and all 180 of their tests passed at both, on Windows and on Linux. Apart from that, after
`f60cbfe9e5` this release changes no package's folder:
it changes the launcher (`acf/launcher`), which now also refuses `acf update`, and the bundled Interlink client
(`acf/skills/sub-instance-interlink`), which by default now puts new test homes under the work folder, and adds
documentation. For
the packages that ran before it, this release also adds four changes in `packages/core` that their runs did not
include: one function in `src/database/v1-attachment.ts`, used when importing OpenCode 1.x history; how Interlink
contacts an agent whose selected model is in none of that agent's model profiles (`src/acf/interlink`); the text of the
warning shown when OpenCode undoes a plugin's change to a request (`src/session/refusal.ts`); and how reads under the
system temporary folder are checked (`src/file-access.ts`). None of those eight packages declares a dependency on
`@opencode/core`, directly or through another package. The tests of two of them, `client` and `gui-plugins`, use Core,
but none of those tests imports OpenCode 1.x history, exercises the changed Interlink rules, shows that warning or
exercises Core's changed check of reads under the temporary folder. The three type checks ran at `ee3120f8ef`, whose
code this release carries; `bun run typecheck:acf` checks the launcher and the bundled skills. The test counts are the
pass, fail and skip totals Bun prints for each package, added up.

| Platform |   Pass | Fail |  Skip |
| -------- | -----: | ---: | ----: |
| Windows  | 16,439 |   13 | 1,182 |
| Linux    | 17,224 |    3 |   406 |

Type-check results at `ee3120f8ef`:

| Type check              | Windows                | Linux                  |
| ----------------------- | ---------------------- | ---------------------- |
| `bun run typecheck:tsc` | 32 of 34 packages pass | 34 of 34 packages pass |
| `bun run typecheck`     | 33 of 35 packages pass | 35 of 35 packages pass |
| `bun run typecheck:acf` | passes                 | passes                 |

On Windows, 11 of the 13 failures are upstream tests that need permission to create symbolic links; they fail the same
way on upstream OpenCode v2.2.5. The other two are `packages/tui` tests that failed in the run counted here and passed
in 3 reruns of their two files: an upstream test, in a file whose shared fixture ACF has changed, that has failed the
same way once before, and an ACF test that took about six times as long in the counted run as in the reruns. The
Windows type checks fail in `packages/app` and `packages/desktop` because Git checked out a symbolic link there as
plain text. On Linux, the 3 failures are upstream tests that fail only when run as root, as they do on upstream v2.2.5.

[Platform status details](docs/acf/platform-status.md) explains how the runs were made and each failure, including
tests that fail intermittently in full Windows runs, and the launcher's own tests. The bundled Interlink client's nine
test files, which are not in these counts, ran again at `ee3120f8ef`, whose client this release carries: on Windows 501
tests passed and 33 were skipped, and on Linux 417 passed and 117 were skipped, with none failed on either. See [The
bundled Interlink client](docs/acf/interlink-client.md#how-it-was-tested) for earlier suite results and its separate
checks of test homes and viewers.

macOS has not been tested.

## Releases

Use a tagged release of this repository ([Releases](https://github.com/DefendTheDisabled/acf-opencode/releases)), not
the tip of a branch. ACF's plugins each name the acf-opencode release they were tested against, and that release is the
one to run them with. Release notes list what changed and how it was tested.

Releases are named after the upstream OpenCode release they build on, for example `v2.4.3-acf.1` for a first release on
OpenCode v2.4.3. When ACF moves to a newer upstream release, each change is checked again on the new base: some are
carried forward and retested, and some are retired because upstream now does the same thing.

ACF's commits are published on top of OpenCode's history as they were made, except that before the first public push
one commit message and one test comment were reworded to remove private usage details, which changed the IDs of that
commit and of the commits built on it. Their messages cite ACF's internal change proposals and coordination records,
which are not all public.

Report problems with ACF's changes in this repository's
[issues](https://github.com/DefendTheDisabled/acf-opencode/issues). If a problem also happens in upstream OpenCode,
report it upstream: <https://github.com/anomalyco/opencode/issues>. Report a possible security vulnerability privately
instead, as [.github/SECURITY.md](.github/SECURITY.md) describes, and never in a public issue. Offering ACF's changes
upstream is separate from these releases.

## Your data

ACF adds its own tables and records to the database it opens, and opening a database applies ACF's migrations to it. A
release on a newer upstream base also applies that base's database changes; do not start an older release on the
database afterwards. Back up before each upgrade: with the launcher, as [its guide](docs/acf/launcher.md#the-database)
describes, and otherwise by copying the database as described below.
[ACF-CHANGES](ACF-CHANGES.md#upgrading-from-v225-acf) says how to go back. Do not point ACF at a database that another
OpenCode is using, and do not assume upstream OpenCode can open a database after ACF has used it. To move existing data
into ACF, work on a copy and keep the original unchanged. Make the copy while nothing is using the database (no OpenCode
window, command or service running on it), and copy with it the file beside it whose name is the database file's name
followed by `-wal`, if there is one: it can hold changes not yet written into the database file.

## License

MIT, like OpenCode. See [LICENSE](LICENSE) and [NOTICE](NOTICE). OpenCode and the OpenCode logo are trademarks of
Anomaly; their use here names the software this fork is built on and does not suggest endorsement.
