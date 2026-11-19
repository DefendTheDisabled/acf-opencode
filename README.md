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
away.

That kind of work exposed limits in OpenCode. A subagent's later answer might never reach the agent that asked for
it. An unanswered permission request left every agent depending on it waiting until someone came back. A short
provider outage could use up the retries and end a turn nobody was watching. Two things were missing altogether: a
way for lead agents in different sessions to give each other work inside OpenCode, and a built-in way to save and
apply a plugin's decisions about what the model sees of a conversation. This fork addresses those cases, some through
opt-in settings, and adds what was missing.

ACF's rule is that each change to OpenCode needs a safety or feature reason. Many changes stay off until a setting
turns them on, and ACF's configuration template turns on the ones ACF relies on; others do nothing until a plugin
uses them. [ACF-CHANGES.md](ACF-CHANGES.md) records each change's default and where it departs from upstream. Work a
plugin can do stays in a plugin, and a change to OpenCode
itself has to be worth carrying through every upstream merge. Many of these changes began as patches that ACF's
agents used daily on OpenCode 1.x.

## What ACF adds

Where a change can be optional, it stays off in this fork until a setting turns it on, as in upstream OpenCode.
ACF's [configuration template](acf/config/opencode.example.jsonc) turns on the settings ACF relies on. Each feature
below has one of four statuses:

- _Always on_: active with no setting. The entry says how it differs from upstream.
- _On in ACF's configuration_: off in the fork until a setting turns it on; ACF's template turns it on.
- _Off unless you turn it on_: off in the fork and in ACF's template.
- _For plugins_: does nothing until a plugin uses it.

| Feature                                                                               | Status                    |
| ------------------------------------------------------------------------------------- | ------------------------- |
| [Async subagent protocol](#async-subagent-protocol)                                   | On in ACF's configuration |
| [Model profiles](#model-profiles)                                                     | On in ACF's configuration |
| [Interlink](#interlink)                                                               | On in ACF's configuration |
| [Sessions window](#sessions-window)                                                   | Always on                 |
| [Tools wait for a finished response](#tools-wait-for-a-finished-response)             | Always on                 |
| [Safer undo](#safer-undo)                                                             | Always on                 |
| [Permission prompts that show the request](#permission-prompts-that-show-the-request) | Always on                 |
| [Permission requests that expire](#permission-requests-that-expire)                   | On in ACF's configuration |
| [Persistent retries](#persistent-retries)                                             | On in ACF's configuration |
| [Content-filter recovery](#content-filter-recovery)                                   | Off unless you turn it on |
| [Stored notices](#stored-notices)                                                     | Always on                 |
| [Context-management API](#context-management-api)                                     | For plugins               |

[ACF-CHANGES.md](ACF-CHANGES.md) lists every material change with its setting and how it compares with upstream.

### Delegation and coordination

#### Async subagent protocol

_On in ACF's configuration._

In ACF a lead agent hands parts of its work to subagents, and a subagent often starts subagents of its own in the
background and keeps working while they run. On ACF's OpenCode 1.x build, subagents started 1,792 such background
delegations in 14 days. In stock OpenCode 2, when such a subagent ends its turn to wait for them, the message it ends
on, such as a note that it is waiting for its reviewers, goes back to the lead agent as its answer. The answer it
writes once their results arrive reaches no one, and Stop leaves the background work running.

With this protocol, a turn that ends while the subagent's own background subagents still owe it results is a yield,
not an answer. The subagent's run stays open until those results arrive, and the answer it then writes is what its
caller receives. Stop stops the whole branch below the stopped session. The subagent tool states this rule to the
agents, and a status line tells each agent how many background subagents it is still waiting on.

#### Model profiles

_On in ACF's configuration._

Stock OpenCode gives each agent one model. A delegating agent can use another only by naming a raw model ID, so
matching a model to a task's cost and stakes, or asking a different model family to review a piece of work, depends
on the agent knowing exact provider IDs.

In this fork an agent lists named model profiles, for example one from Anthropic and one from OpenAI, and the agent
delegating to it picks one by name for each task: a smaller model for routine work, a stronger one when the stakes
are high, or a model from a different family than the author's for a review, as ACF's review practice asks. With
ACF's role settings on, a role's prompt can also carry sections that only particular models read.

#### Interlink

_On in ACF's configuration._

ACF runs lead agents in several sessions at once, often in different projects, and they need to hand each other
work. Stock OpenCode's delegation reaches only a session's own subagents. Before Interlink, ACF's lead agents passed
work through an external messaging script and separate coordination tools. Those could not follow OpenCode's tasks,
Stop, undo or restart, and every agent had to learn them as a long written procedure.

Interlink lets top-level sessions (the ones you start, not subagents) send each other tasks and messages with one
tool call, when they run on the same OpenCode service; OpenCode 2 runs its sessions in a background service that its
windows connect to. OpenCode records each task until it is answered and keeps it open across a restart, delivers
messages between the recipient's model steps, and labels each with its sender and time. Input that reaches a session
from outside, such as what you type in its window, is labelled with where it came from, so an agent can tell your
instructions from another agent's messages. Permission rules decide which agents may reach which.

#### Sessions window

_Always on. It replaces upstream's bottom panel._

When many agents work at once, you need to see what each one is doing and which one is waiting for you. Stock
OpenCode 2's bottom panel lists either the running or the inactive subagents of a session, up to five rows high, and
leaves out the session at the top.

ACF's Sessions window shows the whole tree, from the top session through its agents' tasks and subagents, in order of
activity, and marks any session that is waiting for your permission or answer. Its other views list background shell
commands and terminals, and you can stop any session or shell you select.

### Safety

#### Tools wait for a finished response

_Always on. Tools start later than in upstream._

A model's response can ask OpenCode to run tools, such as a shell command or a subagent task. Stock OpenCode starts
them while the response is still arriving. ACF's OpenCode 1.x build did the same. In October 2026 a provider refused
one such response within seconds, but OpenCode learned of the refusal only when the subagent task that response had
already started finished, 54 minutes later. The refusal then hid the task's result from later requests, and when the
session was told to continue, the lead agent ran the same task again.

In this fork a tool that OpenCode runs on your machine starts only after the response that asked for it has finished
and been accepted. Tools from a refused, failed or stopped response never run, and the conversation records them as
not run.

#### Safer undo

_Always on. Some undo requests that upstream would carry out are refused._

OpenCode takes snapshots of your files as agents work, so that `/undo` can put them back. Two problems made that
unsafe. When undo has to remove a path the snapshot does not have, stock OpenCode 2 deletes it recursively, with
everything under it, which can erase a directory and any Git repositories inside it. And a failed snapshot could go
unnoticed: on ACF's OpenCode 1.x build in January 2026, a file named `nul`, a name Windows reserves, made the
snapshot step fail without a warning, every later snapshot kept old content, and restoring from them put project
files back to versions about two weeks old.

In this fork undo and redo check every path before changing anything. They refuse the whole request, with the
reason, when a path is a directory, a link, inside another repository or otherwise unsafe, and they remove single
files only. A failed snapshot is reported in the conversation, and an undo across work that was not captured is
refused rather than carried out from old data.

#### Permission prompts that show the request

_Always on._

When a plugin or an MCP server (an outside tool connected through the Model Context Protocol) asks permission for an
action, it can send what it will do and why. Stock OpenCode 2's generic terminal prompt shows only the tool's name. A
request from ACF's state plugin to run database maintenance appeared as `Call tool sams_sql:maintenance`, without the
reason, the table, the expected number of rows or the SQL, so approving it was blind.

This fork's prompts show those details. In the full terminal interface it also adds _Allow until restart_ between
_Once_ and _Always_, asks you to confirm _Always_, and adds a Saved approvals view where you can review and remove
what _Always_ saved for a project; upstream keeps those approvals with no view.

### Unattended work

#### Permission requests that expire

_On in ACF's configuration, after 10 minutes._

While a permission request waits, the agent that asked stops, and so does every agent waiting on its result. Stock
OpenCode never times a request out. If you are away, the work waits until you return, and a session running without
a window, as Interlink can start one, shows the request to no one. In ACF's use, most permission requests were not
ones the user wanted to grant; malformed paths were the usual case.

In this fork an unanswered request expires after the set time. The agent is told which folders it may already use,
so it can correct a mistyped path. When it does need access, it can petition for exactly that access, and a petition
waits for your answer with no time limit.

#### Persistent retries

_On in ACF's configuration._

When a provider request fails, stock OpenCode 2 retries it up to ten times, waiting about 84 seconds in all when the
provider gives no wait time, and then ends the turn. That suits a chat someone is watching. In work that runs for
hours unattended, a two-minute provider incident ends the turn, and a subagent's error goes back to a lead agent that
may be stuck on the same provider.

Persistent retries wait longer: the waits double from 2 seconds to about 4 minutes, so one outage gets eight retries
over about eight and a half minutes. A setting caps the total failing time (15 minutes in ACF's template); after it,
the error is reported as before.

#### Content-filter recovery

_Off unless you turn it on._

A provider can stop a response with a content-filter refusal. Stock OpenCode then ends the turn. Inside delegated
work, that ends the subagent's turn, and the lead agent loses the result it was waiting for.

With recovery configured for a model, OpenCode retries the blocked response and then continues the turn on a fallback
model you pair with it, and tells the agent what happened. Other errors do not take this path. It is off in ACF's
template because the fallback model is yours to choose. It has been tested with Anthropic models.

### Model requests and context

#### Stored notices

_Always on. Upstream's default is the opposite; a model can be switched back in its settings._

OpenCode and its plugins add notices for the model: status lines, reminders, warnings. Stock OpenCode can attach a
notice to a single request, at its end, and leave it out of the next request or put it somewhere else. That breaks
two provider features:

- Anthropic's [preserved thinking][preserved-thinking]. Claude models that use it keep their earlier reasoning,
  their thinking blocks, in the conversation, and each request checks every block against everything that came
  before it. A notice that is in one request and missing from the next changes what came before the reasoning
  written after it, so that reasoning fails the check: the request can be rejected, or the model works from
  reasoning about content that has since changed.
- OpenAI's prompt cache, which reuses an earlier request only where the new one repeats it exactly. In one GPT
  session on ACF's OpenCode 1.x build, notices re-added to each request limited reuse to a 37,120-token prefix; with
  notices stored, the next request reused 272,128 of 272,255 tokens.

In this fork a notice is stored as a real message in the conversation, and every later request shows it again in the
same place. Text that a plugin adds to a single request is removed before the request is sent, with a warning.

[preserved-thinking]: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks

#### Context-management API

_For plugins. ACF's ICM plugin uses it._

Long agent sessions outgrow the model's context window. Stock OpenCode's answer is compaction, which replaces the
conversation with a summary. With ACF's ICM plugin, the agent itself decides what it is shown of its conversation:
for example a run of 200 messages as a summary, or a long tool output as a short note. When ICM was first ported to
OpenCode 2, OpenCode had no place to keep those decisions. ICM had to repeat OpenCode's whole conversion of the
conversation into a request on every model call, about 2.4 seconds at 20,000 messages; `/compact` brought back what
ICM had removed; and undo, fork or a restart could lose its decisions.

The API lets a plugin take ownership of a session's context. OpenCode stores the plugin's decisions with the session
and applies them to every request, and native compaction stays off for that session unless the plugin hands it back.
Sessions that no plugin manages keep native compaction.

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
