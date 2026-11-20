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
way for lead agents in different sessions to give each other work inside OpenCode, and a built-in way to save and
apply a plugin's decisions about what the model sees of a long conversation, as an alternative to compacting it into a
summary. This fork addresses those cases, some through opt-in settings, and adds what was missing.

ACF changes OpenCode's behaviour only where safety or a needed feature requires it. Many changes stay off until a
setting turns them on, and ACF's configuration template turns several of them on; others do nothing until a plugin uses
them. [ACF-CHANGES.md](ACF-CHANGES.md) describes the main changes, their defaults and how they differ from upstream.
Work a plugin can do stays in a plugin, and a change to OpenCode itself has to be worth carrying through every
upstream merge. Many of these changes began as patches that ACF's agents used daily on OpenCode 1.x.

## What ACF adds

Each feature below has one of four statuses:

- _On by default_: active without any setting. The entry says how it differs from upstream.
- _On in ACF's configuration_: off by default, and turned on by ACF's
  [configuration template](acf/config/opencode.example.jsonc). The template applies only when you use it as your
  configuration (see _Configure_).
- _Off unless you turn it on_: off by default and in the template.
- _For plugins_: does nothing until a plugin uses it.

| Feature                                                                               | What it fixes                                                                                                                                 | Status                    |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| [Async subagent protocol](#async-subagent-protocol)                                   | A subagent's waiting message isn't its answer while its own background subagents still owe results; Stop reaches its running subagents        | On in ACF's configuration |
| [Model profiles](#model-profiles)                                                     | A caller can pick one of the target agent's named models for each task                                                                        | On in ACF's configuration |
| [Interlink](#interlink)                                                               | Lead agents on the same OpenCode service can give each other work                                                                             | On in ACF's configuration |
| [Sessions window](#sessions-window)                                                   | One view of the session tree, with what is waiting for you                                                                                    | On by default             |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response)             | OpenCode waits for a response to finish normally before starting the tools it controls                                                        | On by default             |
| [Safer undo](#safer-undo)                                                             | Undo deletes only single files and won't restore files to a point before a failed snapshot                                                    | On by default             |
| [Permission prompts that show the request](#permission-prompts-that-show-the-request) | The terminal's permission prompt shows the details supplied with plugin or MCP tool requests                                                  | On by default             |
| [Permission requests that expire](#permission-requests-that-expire)                   | Unanswered tool permission requests can expire, so work can continue                                                                          | On in ACF's configuration |
| [Persistent retries](#persistent-retries)                                             | Longer retry waits give a provider outage more time to clear                                                                                  | On in ACF's configuration |
| [Content-filter recovery](#content-filter-recovery)                                   | OpenCode can retry when the provider ends a response with a content-filter refusal, and switch to a configured fallback after repeated blocks | Off unless you turn it on |
| [Stored notices](#stored-notices)                                                     | Supported notices are saved in the conversation, removing one cause of invalidated Claude reasoning and lost GPT cache reuse                  | On by default             |
| [Delegation cache keep-alive](#delegation-cache-keep-alive)                           | Re-sends can keep a waiting agent's prompt cache alive while it waits for subagents, so resuming need not write it again                      | Off unless you turn it on |
| [Context-management API](#context-management-api)                                     | OpenCode saves and applies a context plugin's decisions for the sessions it manages                                                           | For plugins               |

The incidents and figures below come from ACF's own records of its work. [ACF-CHANGES.md](ACF-CHANGES.md) gives each
with the change it prompted, and describes the main changes, their settings and how they differ from OpenCode v2.2.5.

### Delegation and coordination

#### Async subagent protocol

_On in ACF's configuration._ ACF's subagents often start subagents of their own in the background and keep working while
those run; in a 14-day sample on ACF's OpenCode 1.x build, subagents made 1,792 asynchronous delegation calls. In stock
OpenCode 2, when such a subagent ends its turn to wait, its caller receives that waiting message as its answer, the
answer it writes once the results arrive is not returned to the caller, and Stop, the command that interrupts a session,
leaves the background work running. With this protocol, a turn that ends while the subagent's background subagents have
not all reported is a pause (a _yield_), not a reply: its run stays open until they report, and the answer it writes
then is what its caller receives. Stopping a session also stops the subagents running under it. The subagent tool
explains this rule to the agents, and a status line tells a subagent when its background work is all back.

#### Model profiles

_On in ACF's configuration; the template gives each agent example profiles to fill in._ For a given target agent, stock
OpenCode has one configured default model. Its subagent tool tells the caller to override that target's model only when
the user explicitly asks, using a full provider and model identifier. In this fork an agent's configuration can list
named model profiles, for example one from Anthropic and one from OpenAI, and the caller can pick one of that agent's
profiles by name or use its default: a smaller model for routine work, a stronger one when the stakes are high, or, for
a review, a model from a different family than the author's.

#### Interlink

_On in ACF's configuration._ ACF runs lead agents in several sessions at once, often in different projects, and they
hand each other work. Stock OpenCode's delegation reaches only a session's own subagents, so ACF's lead agents used an
external messaging script and separate coordination tools. Those could not tell when a session was stopped, its work
undone or OpenCode restarted, and they came with a long written procedure. Interlink lets sessions that are not
subagents send tasks and messages with one tool call. A task asks for a separate answer sent through Interlink; a
message doesn't require one. Both sessions must run on the same OpenCode background service; OpenCode 2 normally runs
one for all your projects, and each window connects to it. OpenCode labels each message with its sender and time and
records which tasks remain open, even across a restart. By default a message can enter a busy agent's work between its
model requests, and a new task waits until the agent's current turn ends. Permission rules decide which agents may reach
which. ACF's template also adds a short label to input that arrives from your terminal or a script, naming where it came
from, so agents can tell it from each other's messages.

#### Sessions window

_On by default in the full-screen terminal interface; it replaces upstream's bottom panel._ When many agents work at
once, you need to see what each is doing and which one is waiting for you. Stock OpenCode 2's panel lists either the
running or the inactive subagents of a session, up to five rows high, without the session at the top. ACF's Sessions
window shows the session tree, from the top session through its agents' tasks and subagents, ordered by recent activity,
and marks sessions with a permission request or question waiting for you. Its other views list the background shell
commands of the session and its subagents, and the current session's terminals. You can stop a running subagent or
command from the window.

### Safety

#### Tools wait for a finished response

_On by default._ A model's response can ask OpenCode to run tools, such as a shell command or a subagent task, and stock
OpenCode starts them while the response is still arriving. ACF's OpenCode 1.x build did the same. In October 2026 a
provider refused one response within seconds, but OpenCode learned of it only when the subagent task the response had
started finished, about 54 minutes later. Because that response was recorded as refused, the task's result was left out
of later requests to the model, and when the session was told to continue, the lead agent ran the task again. In this
fork, tools that OpenCode itself starts from a response wait until the response has finished normally; if it is refused,
fails or is stopped, they never run and are recorded as not run. Tools that a provider runs or controls itself are not
covered.

#### Safer undo

_On by default; some undo requests that upstream would carry out are refused._ OpenCode snapshots your files as agents
work, so that `/undo` can put them back. When undo has to remove a path the snapshot does not have, stock OpenCode 2
deletes it recursively, which can erase a directory and any Git repositories inside it. A failed snapshot could also go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a name Windows reserves, made the snapshot
step fail without a warning. While it failed, that project's snapshots kept old content, and restoring from them put
files back to versions about two weeks old. In this fork undo and redo check every selected path first and refuse the
whole request if any path is unsafe, such as a directory, a link or a path inside another repository. They remove only
individual files absent from the snapshot. A failed snapshot is reported in the conversation, and undo refuses to
restore files across that gap. An undo of the messages only, where offered, does not restore files from the history it
undoes.

#### Permission prompts that show the request

_On by default._ A plugin can send details with a permission request, such as what it will do and why; for a tool from
an MCP server (an outside tool connected through the Model Context Protocol), OpenCode includes the tool's arguments.
Stock OpenCode 2's generic terminal prompt for such tools shows only the tool's name: a request from ACF's state plugin
to run database maintenance shows there as `Call tool sams_sql:maintenance`, without the reason, the table, the expected
number of rows or the SQL. This fork's generic prompt shows the details the request supplies. In the full-screen
terminal interface it also adds _Allow until server restart_ (until OpenCode's background service restarts) between
_Once_ and _Always_, asks you to confirm _Always_, and adds a Saved approvals view to review and remove what _Always_
saved for a project; upstream's terminal interface has no such view.

### Unattended work

#### Permission requests that expire

_On in ACF's configuration, after 10 minutes._ While a tool waits for permission, its agent stops, and so does every
agent waiting on its result. Stock OpenCode never times the request out, so if you are away the work waits until you
return, even when no window is showing the request. In ACF's use on OpenCode 1.x, most such requests were ones the user
did not want to grant, usually for malformed paths. In this fork an unanswered tool permission request expires after the
set time, and the agent can continue without that access. For a request to use a folder outside the project, it is told
which folders its rules already allow, so it can correct a mistyped path. If it needs the same access, it can petition
for exactly that access and give its reason; a petition waits for your answer with no time limit.

#### Persistent retries

_On in ACF's configuration._ When a request keeps failing and the provider gives no wait time, stock OpenCode waits
about 84 seconds in all if it uses all ten of its standard retries, then ends the turn. That suits a chat someone is
watching. In unattended work a short outage can use up those retries, and a lead agent waiting on that subagent is left
without its result. Persistent retries allow up to eight retries in an outage, with nominal waits doubling from 2
seconds to about 4 minutes: about eight and a half minutes of waiting if all eight run, against stock's 84 seconds. A
separate time limit (15 minutes in ACF's template) starts at the first retryable outage failure; OpenCode checks it at
later failures rather than enforcing a deadline.

#### Content-filter recovery

_Off unless you turn it on._ A provider can end a response with a content-filter refusal. Stock OpenCode then ends the
turn, and inside delegated work the lead agent waiting on that subagent does not get its result. In this fork, once
OpenCode records the refusal, it leaves the blocked response out of future requests. With recovery configured for a
model, OpenCode can tell the agent and retry, and after repeated blocks it can switch to the fallback model you paired
with it. Only a response that ends with the provider's content-filter reason takes this recovery path. A content-policy
error does not, whether the provider rejects the request itself or blocks the reply. The template leaves recovery off
because the fallback model is yours to choose.

### Model requests and context

#### Stored notices

_On by default; a model can opt back into request-only notices in its settings._ OpenCode and its plugins add short
notices for the model: status lines, reminders and warnings. Stock OpenCode can add a notice to one request without
saving it, and moving or omitting such a notice in later requests can interfere with two provider features. The main one
is Anthropic's [preserved thinking][preserved-thinking]: when a request to a Claude model that uses it sends earlier
reasoning (thinking blocks) back, Anthropic checks each returned block against the instructions, tools and messages that
came before it when the model wrote it. Moving or removing a notice from that earlier text makes the check fail;
depending on the model and settings, the API then rejects the request, drops the block, or gives the model reasoning
about content that has since changed. The other is OpenAI's prompt cache, which reuses the beginning of a request only
where it matches an earlier one: in one GPT session on ACF's OpenCode 1.x build, earlier follow-ups reused a
37,120-token prefix; with notices stored, the next request reused 272,128 of the preceding request's 272,255 tokens. In
this fork OpenCode stores supported notices where they occur, as messages in the conversation. On ordinary session
requests with stored delivery, OpenCode removes request-only text added through an external plugin's hook for editing
the conversation, and warns when it does.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### Delegation cache keep-alive

_Off unless you turn it on with `experimental.cache_hold`; `agents.<name>.cache_hold` turns it on or off for one
agent._ Some providers cache the beginning of a request up to points the request marks (cache breakpoints), so a later
request that starts the same way is read from the cache instead of being processed again. At Claude API prices, reading
a cached prefix costs a tenth of the base input price or less, depending on the model, and writing a one-hour cache
entry costs twice it; an entry lasts five minutes, or one hour when the request asks for it. A lead agent often waits
longer than that for its subagents, and when it resumes, a long conversation, often hundreds of thousands of tokens, may
have to be written into the cache again. With this feature on, while an agent waits on a subagent, OpenCode re-sends the
agent's last eligible request with a short ping before the cache expires, every 50 minutes by default and up to three
times per wait, so the provider can read the prefix from the cache and keep it. Each hold is a real request, billed or
counted against usage limits like other requests, and an attempt, not a guaranteed cache hit: it can spare a rewrite
when the agent resumes after the cache would otherwise have expired, and it costs extra when it does not. A hold goes
only to the destination of the request it repeats, with its authentication applied afresh, and only for a native HTTP
request whose explicit cache breakpoints outlast the interval. The formats held are Anthropic Messages (Anthropic's API
and Claude on Vertex), Amazon Bedrock Converse and OpenRouter Chat. Once the feature is on, Anthropic's API qualifies;
the other providers qualify only after you enable each one. The generalized version is tested offline, not yet against
the live services. Caches without explicit cache breakpoints, such as OpenAI's automatic prefix cache, are not held yet;
support is planned. On one day of ACF's own use in November 2026, before this feature was generalized, each of 11 holds
read the waiting agent's cached prefix, 318,000 to 627,000 tokens, from the cache and wrote nothing to it.

#### Context-management API

_For plugins; ACF's ICM plugin (Intelligent Context Management) uses it._ Long agent sessions outgrow the model's
context window, the amount of text it can read in one request. Stock OpenCode's answer is compaction: it summarizes the
older part of the conversation and keeps the recent messages. With ACF's ICM plugin, the agent running the session
decides how parts of its conversation are shown to the model, for example 200 messages as a summary or a long tool
output as a short note; the stored conversation stays as it was. OpenCode had no built-in way to save and apply such
decisions. ICM's first version for OpenCode 2 worked around that by repeating OpenCode's whole conversion of the
conversation into a request on every model call, about 2.4 seconds at 20,000 messages; `/compact` brought back what ICM
had removed from view; and undo, forking (copying a session) or a restart could lose its decisions. The API lets a
plugin take ownership of a session's context: OpenCode saves the plugin's decisions with the session and applies them
when it prepares each request. Native compaction stays off while a plugin manages a session. When preparing the session,
OpenCode can hand it back to native compaction if the plugin declines it or OpenCode confirms the plugin was disabled or
removed; a load failure alone does not hand it back.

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
