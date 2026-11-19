# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not affiliated with or endorsed
by Anomaly, the maker of OpenCode.**

<a href="https://opencode.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg">
    <img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20">
  </picture>
</a>

Agentic Collaboration Framework for OpenCode (ACF-OC, repository `acf-opencode`) is the version of OpenCode, the
open source AI coding agent, that the Agentic Collaboration Framework (ACF) runs on: OpenCode v2.2.5 with the changes
ACF's work needed. ACF runs teams of AI agents on long, multi-step work. A lead agent plans the work and delegates
parts of it to subagents that research, review and build, often several at once and several levels deep. Lead agents
in other sessions and projects hand each other work, and the work goes on for hours, including while the user is
away. ACF's other parts, its agent roles, protocols and plugins, live in their own repositories (see _Part of ACF_);
this repository is the OpenCode they run on.

That kind of work exposed limits in OpenCode. A subagent's final answer might never reach the agent that asked for
it. An unanswered permission request left every agent depending on it waiting until someone came back. A short
provider outage could use up the retries and end a turn nobody was watching. Two things were missing altogether: a
way for lead agents in different sessions to give each other work inside OpenCode, and a way for a plugin to decide
what the model sees of a long conversation, and keep those decisions, instead of compacting it into a summary. This
fork addresses those cases, some through opt-in settings, and adds what was missing.

ACF changes OpenCode's behaviour only where safety or a needed feature requires it. Many changes stay off until a
setting turns them on, and ACF's configuration template turns most of them on; others do nothing until a plugin uses
them. [ACF-CHANGES.md](ACF-CHANGES.md) describes the main changes, their defaults and how they differ from upstream.
Work a plugin can do stays in a plugin, and a change to OpenCode itself has to be worth carrying through every
upstream merge. Many of these changes began as patches that ACF's agents used daily on OpenCode 1.x.

## What ACF adds

Where a change can be optional, the fork behaves as upstream OpenCode does until a setting turns the change on. ACF's
[configuration template](acf/config/opencode.example.jsonc) turns most of these settings on; those that depend on
your own choices, such as which fallback model to use, stay off in it. The template takes effect only when you use it
as your configuration (see _Configure_). Each feature below has one of four statuses:

- _On by default_: active without any setting. The entry says how it differs from upstream.
- _On in ACF's configuration_: off until a setting turns it on; ACF's template turns it on.
- _Off unless you turn it on_: off, including in ACF's template.
- _For plugins_: does nothing until a plugin uses it.

| Feature                                                                               | Status                    |
| ------------------------------------------------------------------------------------- | ------------------------- |
| [Async subagent protocol](#async-subagent-protocol)                                   | On in ACF's configuration |
| [Model profiles](#model-profiles)                                                     | On in ACF's configuration |
| [Interlink](#interlink)                                                               | On in ACF's configuration |
| [Sessions window](#sessions-window)                                                   | On by default             |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response)             | On by default             |
| [Safer undo](#safer-undo)                                                             | On by default             |
| [Permission prompts that show the request](#permission-prompts-that-show-the-request) | On by default             |
| [Permission requests that expire](#permission-requests-that-expire)                   | On in ACF's configuration |
| [Persistent retries](#persistent-retries)                                             | On in ACF's configuration |
| [Content-filter recovery](#content-filter-recovery)                                   | Off unless you turn it on |
| [Stored notices](#stored-notices)                                                     | On by default             |
| [Context-management API](#context-management-api)                                     | For plugins               |

The incidents and figures below come from ACF's own records of its work. [ACF-CHANGES.md](ACF-CHANGES.md) gives each
with the change it prompted, and describes the main changes, their settings and how they differ from OpenCode v2.2.5.

### Delegation and coordination

#### Async subagent protocol

_On in ACF's configuration._

In ACF a lead agent hands parts of its work to subagents, and a subagent often starts subagents of its own in the
background and keeps working while they run. On ACF's OpenCode 1.x build, subagents started 1,792 such background
delegations in 14 days. In stock OpenCode 2, when such a subagent ends its turn to wait for them, the message it ends
on, such as a note that it is waiting for its reviewers, goes back to its caller as its answer. The answer it writes
once their results arrive never reaches the caller. And Stop, the command that interrupts a session, leaves the
background work running.

With this protocol, a turn that ends while the subagent's own background subagents still owe it results is a pause
(a _yield_), not a reply to its caller. The subagent's run stays open until those results arrive, and the answer it
writes after that is what its caller receives. Stopping a session also stops the subagents still running under it,
including those in the background. The subagent tool explains this rule to the agents, and when a subagent's
background work is all back, a status line tells it so.

#### Model profiles

_On in ACF's configuration: the template gives each agent example profiles._

Stock OpenCode gives each agent one default model. A delegating agent can choose another only by writing a full
provider and model identifier, and the subagent tool tells it never to do so unless the user asks for a particular
model. Matching a model to a task's cost and stakes, or asking a different model family to review a piece of work,
is therefore not the agent's choice.

In this fork each agent's configuration can list named model profiles, for example one from Anthropic and one from
OpenAI. The agent delegating to it can pick one by name for a task, or use the agent's default: a smaller model for
routine work, a stronger one when the stakes are high, or, for a review, a model from a different family than the
author's, as ACF's review practice asks.

#### Interlink

_On in ACF's configuration._

ACF runs lead agents in several sessions at once, often in different projects, and they need to hand each other
work. Stock OpenCode's delegation reaches only a session's own subagents. Before Interlink, ACF's lead agents passed
work through an external messaging script and separate coordination tools. Those worked outside OpenCode: they could
not tell when a session was stopped, its work undone or OpenCode restarted, and agents using them had to follow a
long written procedure.

Interlink lets sessions that are not subagents send each other tasks and messages with one tool call. Both sessions
must run on the same OpenCode background service: OpenCode 2 normally runs one such service for all your projects,
and each window connects to it. OpenCode labels each message with its sender and time, and tracks each task until it
is answered or cancelled; open tasks survive a restart. A message reaches a busy agent once its current model request
and the tools it started have finished; a new task waits until the agent's current turn ends. Permission rules decide
which agents may reach which. With ACF's template, input that reaches a session from outside its agents, such as
what you type or what a script sends, is also labelled with where it came from, so an agent can tell input from the
terminal from another agent's message; the label names the source, not the person typing.

#### Sessions window

_On by default in the full-screen terminal interface. It replaces upstream's bottom panel._

When many agents work at once, you need to see what each one is doing and which one is waiting for you. Stock
OpenCode 2's bottom panel lists either the running or the inactive subagents of a session, up to five rows high, and
leaves out the session at the top.

ACF's Sessions window shows the session tree, from the top session through its agents' tasks and subagents, in order
of activity, and marks sessions with a permission request or question waiting for you. Its other views list the
background shell commands of the session and its subagents, and the current session's terminals. You can stop a
running subagent or background command from the window.

### Safety

#### Tools wait for a finished response

_On by default. Tools start once the response has finished arriving, not while it arrives._

A model's response can ask OpenCode to run tools, such as a shell command or a subagent task. Stock OpenCode starts
them while the response is still arriving. ACF's OpenCode 1.x build did the same. In October 2026 a provider refused
one such response within seconds, but OpenCode learned of the refusal only when the subagent task that response had
already started finished, about 54 minutes later. OpenCode then recorded the response as refused and left the task's
result, which belonged to it, out of later requests to the model; when the session was told to continue, the lead
agent ran the same task again.

In this fork the tools that OpenCode itself starts from a response wait until that response has finished normally.
If the response is refused, fails or is stopped, those tools never run, and the conversation records them as not
run. Tools that a provider runs on its own side, or drives outside OpenCode's handling of the response, are not
covered.

#### Safer undo

_On by default. Some undo requests that upstream would carry out are refused._

OpenCode takes snapshots of your files as agents work, so that `/undo` can put them back. Two problems made that
unsafe. When undo has to remove a path the snapshot does not have, stock OpenCode 2 deletes it recursively, with
everything under it, which can erase a directory and any Git repositories inside it. And a failed snapshot could go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a name Windows reserves, made the
snapshot step fail without a warning. While it was failing, that project's snapshots kept old content, and restoring
files from them put them back to versions about two weeks old.

In this fork undo and redo check every path they would change before changing anything. They refuse the whole
request, with the reason, when a path is a directory, a link, inside another repository or otherwise unsafe, and they
never delete a directory: a file is removed only on its own. A failed snapshot is reported in the conversation, and
undo refuses to restore files across work it failed to capture. A separately labelled undo of the messages alone,
which leaves files as they are, stays available.

#### Permission prompts that show the request

_On by default._

A plugin can send details with a permission request, such as what it will do and why; for a tool from an MCP server
(an outside tool connected through the Model Context Protocol), OpenCode includes the tool's arguments. Stock
OpenCode 2's generic terminal prompt shows only the tool's name. A request from ACF's state plugin to run database
maintenance, for example, shows there only as `Call tool sams_sql:maintenance`, without the reason, the table, the
expected number of rows or the SQL, so approving it is blind.

This fork's generic prompt shows those details. In the full-screen terminal interface it also adds _Allow until
restart_ between _Once_ and _Always_, asks you to confirm _Always_, and adds a Saved approvals view where you can
review and remove what _Always_ saved for a project; upstream's terminal interface has no such view.

### Unattended work

#### Permission requests that expire

_On in ACF's configuration, after 10 minutes._

While a tool waits for permission, the agent using it stops, and so does every agent waiting on its result. Stock
OpenCode never times the request out, so if you are away the work waits until you return, even when no window is
showing the request. In ACF's use on OpenCode 1.x, most such requests were ones the user did not want to grant,
usually for malformed paths.

In this fork an unanswered tool request expires after the set time, and the agent carries on without that access.
For a request to use a folder outside the project, the agent is told which folders its rules already allow, so it
can correct a mistyped path. If it does need the access, it can then ask again, with its reason, for exactly that
access; that petition waits for your answer with no time limit, because the agent has chosen to wait.

#### Persistent retries

_On in ACF's configuration._

When a provider request fails and the provider gives no wait time, stock OpenCode 2 retries up to ten times,
waiting about 84 seconds in all, and then ends the turn. That suits a chat someone is watching. In work that runs for
hours unattended, a provider outage of a few minutes ends the turn, and a subagent's error goes back to a lead agent
that may be stuck on the same provider.

Persistent retries wait longer: up to eight retries in one outage, with waits doubling from 2 seconds to about 4
minutes, which is about eight and a half minutes of waiting if all eight run. A limit on total failing time (15
minutes in ACF's template) is checked at each failure, so it is not an exact deadline. When retrying stops, the error
is reported as before.

#### Content-filter recovery

_Off unless you turn it on._

A provider can end a response with a content-filter refusal. Stock OpenCode then ends the turn, and inside delegated
work the lead agent waiting on that subagent does not get its result.

With recovery configured for a model, OpenCode discards the blocked response, tells the agent it was blocked, and
asks the same model again; after repeated blocks it can switch the turn to the fallback model you paired with it. The
blocked response is never sent to a model again. Recovery applies only to a response that ends with the
content-filter reason; a request the provider rejects outright ends the turn as before. The template leaves recovery
off because the fallback model is yours to choose.

### Model requests and context

#### Stored notices

_On by default. Upstream's default is the opposite; you can return a model to it in the model's settings._

OpenCode and its plugins add notices for the model: status lines, reminders, warnings. Stock OpenCode can send a
notice with one request only: it sits at the end of that request and is missing from the next, or appears there in
a different place. That interferes with two provider features:

- Anthropic's [preserved thinking][preserved-thinking]. On Claude models that use it, the conversation keeps the
  model's earlier reasoning, its thinking blocks, and Anthropic's API checks each block against the instructions,
  tools and messages that came before it when it was written. A notice that was there when the model reasoned, and
  is moved or gone in the next request, makes that check fail. Depending on the model and settings, the API then
  rejects the request, drops the block, or gives the model reasoning about content that has since changed.
- OpenAI's prompt cache, which reuses the beginning of a request only where it matches an earlier one. In one GPT
  session on ACF's OpenCode 1.x build, storing the notices raised the part of a request served from the cache from
  37,120 tokens to 272,128 of the previous request's 272,255.

In this fork OpenCode stores supported notices where they occur, as messages in the conversation, instead of adding
fresh copies to each request. On ordinary session requests, conversation text that a plugin adds for one request only
is removed before the request is sent, with a warning.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### Context-management API

_For plugins. ACF's ICM plugin (Intelligent Context Management) uses it._

Long agent sessions outgrow the model's context window, the amount of text a model can read in one request. Stock
OpenCode's answer is compaction: it summarizes the older part of the conversation and keeps the recent messages.
With ACF's ICM plugin, the agent itself decides how parts of its conversation are shown, for example a run of 200
messages as a summary, or a long tool output as a short note; the stored conversation stays as it was. When ICM was
first ported to OpenCode 2, OpenCode had no place to keep those decisions. ICM had to repeat OpenCode's whole
conversion of the conversation into a request on every model call, about 2.4 seconds at 20,000 messages; `/compact`
brought back what ICM had removed; and undo, forking (copying a session) or a restart could lose its decisions.

The API lets a plugin take ownership of a session's context. OpenCode stores the plugin's decisions with the session
and applies them when it prepares each request. Native compaction stays off while a plugin manages the session; the
plugin can decline a session, and deliberately removing or disabling the plugin hands its sessions back to native
compaction.

## Part of ACF

ACF itself, the protocols, roles and skills its agents work by, lives in the
[ACF hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework); its
[Why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists) sets out the
larger premise. ACF's plugins will have their own repositories (coming):

- ICM, Intelligent Context Management, with which agents curate their own context instead of having it compacted:
  <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System, ACF's state system, which keeps a project's understanding across sessions:
  <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, Intersession Coordination, for work shared among parallel sessions (a shared plan, a message log and a
  machine-wide queue): <https://github.com/DefendTheDisabled/intersession-coordination>

When you install one of ACF's plugins, use the acf-opencode release its README names as tested; see _Releases_.

## Status

- **Upstream base:** OpenCode v2.2.5.
- **Windows:** ACF's daily platform.
- **Linux:** tested on Ubuntu 24.04 (WSL); see _Platform status_.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read
[ACF-CHANGES.md](ACF-CHANGES.md) before relying on a feature. ACF applies its own migrations to its session database;
read _Your data_ before reusing an existing one.

## Requirements

- [Git](https://git-scm.com).
- [Bun](https://bun.sh) 1.4.4, the version the repository declares (`packageManager` in `package.json`). The build
  and release scripts in `packages/script` require `^1.4.4`, and `bun run typecheck` uses `bun check`, which earlier
  versions lack. Running from source, as below, also works with Bun 1.4.2; see _Platform status_.
- [Node.js](https://nodejs.org) on `PATH` if you run the test suites; a few tests start it (tested with 24.12).

## Get the source

```bash
git clone https://github.com/DefendTheDisabled/acf-opencode.git
cd acf-opencode
git tag --list '*-acf.*'        # ACF's releases
git checkout v2.2.5-acf.1       # use the release your plugins name
bun install --frozen-lockfile
```

## First run: keep it separate

A source checkout is not an isolated installation. It reads OpenCode's usual config, data, state and cache folders,
where another OpenCode installation may keep its settings, plugins and sign-ins, and other source checkouts of
OpenCode can share its default database. Before the first launch, follow [docs/acf/first-run.md](docs/acf/first-run.md):
it sets separate folders, a database path and a free service port, defines the `acf` command used below, and starts
ACF in a project you trust.

## Tests

From the repository root, each package runs its own tests, for example:

```bash
bun run --cwd packages/core test
bun run --cwd packages/tui test
```

Most packages use `bun run --cwd packages/<name> test`. _Platform status_ lists the failures ACF knows about.

## Configure

Start from [acf/config/opencode.example.jsonc](acf/config/opencode.example.jsonc). Copy it, fill in the values in
angle brackets, and save it as `opencode.jsonc` in OpenCode's config folder (`acf debug paths` shows it), or set
`OPENCODE_CONFIG` to its path in the shell that starts the background service. One provider and one model profile
per agent are enough to begin. The agents' prompts come from the ACF hub: put its prompts folder next to your copy
of the template, or delete the template's `system` lines to use OpenCode's default prompt.

OpenCode's own documentation applies to everything ACF does not change:
[configuration](https://opencode.ai/v2/docs/config), [providers](https://opencode.ai/v2/docs/providers) and the
[command line](https://opencode.ai/v2/docs/cli).

## Platform status

This release's code was tested with Bun 1.4.4, the version the repository declares, and Node.js 24.12: the test
suites of all 14 packages on Windows 10 and on Ubuntu 24.04 under WSL 2 (ext4 file system), and the repository's
type check (`bun run typecheck`). Failures are compared by test name. A failing test that also exists upstream was
run on upstream OpenCode v2.2.5.

| Platform |   Pass | Fail |  Skip |
| -------- | -----: | ---: | ----: |
| Windows  | 15,446 |   13 | 1,185 |
| Linux    | 16,213 |    3 |   427 |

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
- The type check passes in every package.

**Bun 1.4.2:** running from source works. The suites also ran with Bun 1.4.2 on both platforms, before this
release's last code changes. Apart from the timeouts above, the only differences were 4 tests in `packages/script`
that check for Bun 1.4.4 and fail on 1.4.2.

In a shallow clone, 2 tests that compare a file with an earlier ACF commit are skipped.

macOS has not been tested.

## Releases

Use a tagged release of this repository, not the tip of a branch. ACF's plugins each name the acf-opencode release
they were tested against, and that release is the one to run them with. Release notes list what changed and how it
was tested.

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
