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

This section covers the changes that matter most for long-running, multi-agent work. ACF changes much more of OpenCode
than it shows: [ACF-CHANGES.md](ACF-CHANGES.md) is the authoritative list of the fork's material changes, with each
one's default and how it differs from upstream. The incidents and figures below come from ACF's own records of its work;
ACF-CHANGES.md gives each with the change it prompted.

Each feature has one of five statuses:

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
| [Permission request timeouts](#permission-request-timeouts) | Unanswered tool permission requests can expire, so work can continue | On in ACF's configuration |
| [Persistent retries](#persistent-retries) | Longer retry waits give a provider outage more time to clear | On by default |
| [A busy service is waited for](#a-busy-service-is-waited-for) | A window or command waits for a busy background service instead of ending it, and a failed reload keeps its session tab open | On by default |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response) | OpenCode waits for a response to finish normally before starting the tools it controls | On by default |
| [Safer undo](#safer-undo) | Undo deletes only individual files, never directories, and won't restore files across a failed snapshot | On by default |
| [Stored notices](#stored-notices) | Supported notices are stored as messages in the conversation, removing one cause of invalidated thinking blocks on Claude models and of prompt-cache misses on GPT models | On by default |
| [MCP boot wait](#mcp-boot-wait) | An existing conversation can wait for slow MCP servers to connect, so missing tools at startup don't needlessly invalidate its cached prompt or preserved thinking | On by default for sessions with recorded model usage |
| [Context-management API](#context-management-api) | OpenCode saves and applies a context plugin's decisions for the sessions it manages | For plugins |
| [Update and rollback launcher](#update-and-rollback-launcher) | Prepare a release or your own build while you keep working, switch to it with one command and, unless it migrated the database, go back with one | Separate tool |

### Delegation and coordination

#### Async subagent protocol

_Always on; there is no switch._ ACF's subagents often start subagents of their own in the background and keep working
while those run; in a 14-day sample on ACF's OpenCode 1.x build, subagents made 1,792 asynchronous delegation calls. In
upstream OpenCode v2.2.5, when such a subagent ends its turn to wait for its background subagents, its caller receives
that waiting message as the subagent's answer, and the answer the subagent writes once their results arrive is not
forwarded (upstream issue [#48826](https://github.com/anomalyco/opencode/issues/48826)). Upstream fixed that lost answer
in v2.3.0 with a different design: a subagent reports to its caller each time it goes idle, and an interim report is
labelled as still running. In this fork, a turn that ends while the subagent's background subagents still owe results is
a _yield_, not a reply: the call stays open, and the answer the subagent writes after their results arrive is the one
its caller receives. Stopping a session also stops the subagents running under it; upstream's interrupt stops only the
session it is given and, by design, leaves its background subagents running. A background shell command that a subagent
starts with `attach: true` holds it the same way.

#### Model profiles

_On in ACF's configuration: an agent uses profiles once its configuration lists them, and the template lists example
profiles to fill in._ Stock OpenCode gives an agent one configured default model, and its subagent tool tells the caller
to override that model only when the user explicitly asks, with a full provider and model identifier. In this fork an
agent's configuration can list named model profiles, for example one from Anthropic and one from OpenAI, and the caller
can pick one of that agent's profiles by name for each task or use its default: a smaller model for routine work, a
stronger one when the stakes are high, or, for a review, a model from a different family than the author's. Profiles
alone give only this choice; ACF-CHANGES.md describes ACF's role features, such as model-specific sections in an agent's
prompt and per-model permission rules.

#### Interlink

_On in ACF's configuration (`interlink.enabled`)._ ACF runs lead agents in several sessions at once, often in different
projects, each with its own context and state. Interlink makes the top-level sessions on one OpenCode service peers when
it is on for both; a `--standalone` run is outside the service. A lead agent tasks or messages another session's lead
with one call to the Interlink tool (`interlink`). A task expects an answer, which comes back through the Interlink tool
as a tracked reply; a message informs and needs none. OpenCode stamps each delivery with its sender and time, keeps the
list of tasks still owed, and reconciles it after Stop, undo or a restart. The `session_status` tool shows an agent the
sessions it may contact and its open tasks; per-turn and per-pair limits keep an exchange from running away, and
permission rules decide which agents may reach which. A subagent that can delegate can message its own parent with the
`interlink_parent` tool. While Interlink is on, input from your terminal, a script or another client carries a label
naming the origin it states, so agents can tell it from each other's messages; the label marks origin, it does not
authenticate it (`interlink.marker: false` turns it off).

This is what lets ACF work as a team of leads rather than one hierarchy under one session: leads in different projects
hand each other work and get answers back while their own work goes on. This release's preparation was coordinated that
way, across ACF's component projects. Stock OpenCode's delegation reaches only a session's own subagents. Before
Interlink, ACF's leads used an external messaging script that could not see a session stop, its work undone or OpenCode
restart.

_User Tasks: off unless you turn it on (`interlink.user_tasks`); it also needs Interlink on. It is new and has not yet
been through ACF's daily use._ An agent can send you a User Task when it needs a decision that is yours or input it
cannot continue without: it explains in its own message, then sends a short subject pointing at that message. The full
TUI's *User Tasks* palette entry lists open tasks across the service. Choosing one opens its session at that message;
while User Tasks are on in that session's project, your next reply there in the full TUI closes that task.

_In development: Interlink networking._ Its design is approved, and its first phase is being built: it links separate
OpenCode homes, each running its own service, on one computer, over loopback with mutual TLS. It is not part of this
release. Later phases, the same owner's other machines and then team networks, are direction only.

#### Sessions window

_On by default in the full TUI (not `mini`); it replaces upstream's bottom panel._ When many agents work at once, you
need to see what each is doing and which one is waiting for you. Stock OpenCode 2's panel lists either the running or
the inactive subagents of a session, up to five rows high, without the session at the top. ACF's Sessions window shows
the session tree, from the top session through its agents' tasks and subagents, ordered by recent activity, and marks
sessions with a permission request or question waiting for you. Its other views list the background shell commands of
the session and its subagents, and the current session's terminals. You can stop a running subagent or command from the
window.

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
delays from 2 seconds to about 4 minutes and up to eight retries in an outage streak: about eight and a half minutes of
scheduled waits if all eight are used. A separate time limit (3 hours by default, 15 minutes in ACF's template) starts
at the first retryable outage failure and is checked at later failures rather than enforced as a deadline.
ACF-CHANGES.md gives the full rules. Its [Known limits](ACF-CHANGES.md#known-limits) describe the separate path for
marked usage-limit waits: OpenCode does not check who set the mark, and repeated marked waits have no total cutoff.

#### A busy service is waited for

_On by default; departs from upstream._ The windows, agents and commands connected to OpenCode's managed background
service share it, and while one piece of work holds the service's thread, it answers no one. Stock OpenCode v2.2.5
treats about six seconds without an answer as a dead service: a window or command that connects then, including a window
reconnecting after 45 seconds without stream data, stops the service and starts another, which interrupts every running
session and loses its persistent terminals. Upstream issue [#64274](https://github.com/anomalyco/opencode/issues/64274)
reports this. In this fork no window or command ends a service for being silent. A window keeps reconnecting until the
service answers; a command waits through about three minutes of silence, then reports that the service may be busy and
was left running. When a session fails to reload, its tab stays open with a notice instead of closing.
[Troubleshooting](docs/acf/troubleshooting.md) covers the messages you may see and the logs that come with this.

### Safety

#### Tools wait for a finished response

_On by default._ Stock OpenCode starts a response's tool calls, such as a shell command or a subagent task, while the
response is still streaming. ACF's OpenCode 1.x build did the same. In October 2026 a provider refused one response
within seconds, but OpenCode learned of it only when the subagent task the response had started finished, about 54
minutes later. Because that response was recorded as refused, the task's result was left out of later requests to the
model, and when the session was told to continue, the lead agent ran the task again. In this fork, tools that OpenCode
itself starts from a response wait until the response has finished normally; if it is refused, fails or is stopped, they
never run and are recorded as not run. Tools that the provider executes or drives itself are not covered.

#### Safer undo

_On by default; some undo requests that upstream would carry out are refused._ OpenCode snapshots your files as agents
work, so that `/undo` can put them back. When undo has to remove a path the snapshot does not have, stock OpenCode 2
deletes it recursively, which can erase a directory and any Git repositories inside it. A failed snapshot could also go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a reserved device name on Windows, made the
snapshot step fail without a warning, and restoring from the stale snapshots put files back to versions about two weeks
old. In this fork undo and redo check every selected path first and refuse the whole request if any path is unsafe, such
as a directory, a symbolic link or junction, or a path inside another repository; they remove only individual files
absent from the snapshot. A failed snapshot is reported in the conversation, and undo refuses to restore files across
that gap.

### Model requests and context

#### Stored notices

_On by default; a model can opt back into request-only notices in its settings._ OpenCode and its plugins add short
notices for the model: status lines, reminders and warnings. Stock OpenCode can add a notice to one request without
saving it, and moving or omitting such a notice in later requests can interfere with two provider features. The main one
is Anthropic's [preserved thinking][preserved-thinking]: when a request to a Claude model that uses it sends earlier
thinking blocks back, Anthropic runs a prefix check on each block, which fails if the system prompt, the tools or an
earlier message changed after the model wrote the block. Moving or removing an earlier notice is such a change;
depending on the model and settings, the API then rejects the request, drops the block, or gives the model reasoning
about content that has since changed. The other is OpenAI's prompt caching: in one GPT session on ACF's OpenCode 1.x
build, follow-up requests reused only a 37,120-token prefix while notices were added to each request without being
stored; once notices were stored, the next request reused 272,128 of the preceding request's 272,255 tokens. In this
fork OpenCode stores supported notices as messages where they occur in the conversation. Unless a model has opted back
into request-only notices, OpenCode removes request-only text that an external plugin adds to a session's model requests
through its `context` hook, and warns when it does.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### MCP boot wait

_On by default for sessions with recorded model usage._ When a project starts after a service restart or is reopened
after idle eviction, its MCP servers connect in the background. If a model request goes out before they are ready, the
missing tools can invalidate the session's cached prompt prefix and Claude's [preserved thinking][preserved-thinking].
In this fork a request in a session with recorded model usage can wait up to 15 seconds from the start of the project's
first connection attempts, and goes ahead with the tools that are ready if time runs out. A new chat has no earlier
reply to protect, so its first request keeps upstream's two-second grace.
[docs/acf/configuration.md](docs/acf/configuration.md#mcp-boot-wait) has the details and the setting.

#### Context-management API

_For plugins; ACF's ICM plugin (Intelligent Context Management) uses it._ Long agent sessions outgrow the model's
context window. Stock OpenCode's answer is compaction: by default, a summary of the older conversation plus recent
message text. With ICM, the agent running the session manages its own context: it decides how parts of its conversation
are shown to the model, for example 200 messages as a summary or a long tool output as a short note, while the stored
conversation stays as it was. For the sessions it manages, ICM supersedes automatic compaction. OpenCode had no built-in
way to save and apply such decisions. ICM's first version for OpenCode 2 worked around that by repeating OpenCode's
whole conversion of the conversation into a request on every model call, about 2.4 seconds at 20,000 messages;
`/compact` brought back what ICM had removed from view; and undo, forking a session or a restart could lose its
decisions. The API lets a plugin take ownership of a session's context: OpenCode saves the plugin's decisions with the
session and applies them when it prepares each request, and native compaction stays off while a plugin manages the
session.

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
folders. ACF's own daily build is updated the same way, by the launcher this one generalizes.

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

- **Permission prompts that show the request** (on by default): the fallback permission prompt shows the details a
  plugin or MCP request supplies, where upstream shows only the tool's name. The full TUI offers _Allow until restart_
  for saveable scopes, asks you to confirm _Always allow_ and lists saved approvals.
- **Content-filter recovery** (off unless you turn it on): after a `content-filter` finish, OpenCode can retry, and
  after repeated blocks switch to a fallback model you pair with the model; a response recorded as a content-filter
  refusal is left out of later requests even with recovery off.
- **Delegation cache keep-alive** (off unless you turn it on): while an agent waits for subagents, OpenCode can re-send
  its last eligible request to keep its prompt cache alive; each hold is a real request, billed or counted against usage
  limits, and the net effect on cost is not yet quantitatively measured
  ([settings](docs/acf/configuration.md#delegation-cache-keep-alive)).
- **Click a path to show it** (on by default in the full TUI): click a supported absolute file path in a reply to select
  it in your file manager. On Linux, if selection is unavailable, it opens the parent folder. It never opens or runs the
  file.
- **Faster first open of the Sessions window:** it reads only the child lists a family still lacks; on ACF's benchmark
  the first open of a 697-session family took about 0.2 seconds instead of 5.
- **Sidebar per window:** the sidebar toggle (`<leader>b`) changes only its window; Settings → Sidebar sets the default
  for every window.
- **Locked database:** for its database in WAL mode, Core waits out another process's write lock in short attempts for
  up to 30 seconds rather than blocking the service for the whole wait. Upstream can block every session for up to 5
  seconds, then fails the write if the lock is still held.
- **Bundled Interlink skill:** `acf/skills` ships the `/sub-instance-interlink` skill with its own command-line client,
  separate from native Interlink, with which agents reach a session by its ID, on their own service or another one, and
  set up isolated test homes ([registering it](docs/acf/configuration.md#skills-bundled-with-the-fork)).
- **For plugin authors:** the _Plugin API_ section of ACF-CHANGES.md lists what ACF adds; TUI plugins should read
  `ctx.client` when they call it, because it follows a managed reconnect.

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
