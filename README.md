# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not affiliated with or endorsed
by Anomaly, the maker of OpenCode.**

<a href="https://opencode.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg">
    <img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20">
  </picture>
</a>

The Agentic Collaboration Framework (ACF, or ACF-OC for this fork) runs teams of AI agents on long, multi-step work.
A lead agent plans the work and delegates parts of it to subagents that research, review and build, often several at
once and several levels deep. Lead agents in other sessions and projects hand each other work, and the work goes on
for hours, including while the user is away.

Parts of OpenCode assume one person watching one conversation. At ACF's scale those assumptions became failures: a
subagent's answer could reach no one, one unanswered permission question could stall every agent waiting on the one
that asked it, and a two-minute provider outage could end a turn nobody was watching. Other needs could not be met
well from outside OpenCode. Its delegation reaches only a session's own subagents, so lead agents messaged each other
through an external script that could not follow OpenCode's Stop, undo or restart. A plugin that curates context had
nowhere in OpenCode to keep its decisions, so it rebuilt every model request itself. This repository is OpenCode
v2.2.5 with the changes that fix those failures and supply what was missing.

The changes are additive and kept narrow. Most stay off until a setting turns them on, or do nothing until a plugin
uses them. Changing something upstream does by default needs a safety or feature reason, and
[ACF-CHANGES.md](ACF-CHANGES.md) marks each such change as a departure. What a plugin can do stays in a plugin, and a
change to OpenCode itself has to be worth carrying through every upstream merge. Most of these changes began as
patches that ACF's agents used daily on OpenCode 1.x.

ACF itself, the protocols, roles and skills its agents work by, lives in the
[ACF hub](https://github.com/DefendTheDisabled/agentic-collaboration-framework); its
[Why ACF exists](https://github.com/DefendTheDisabled/agentic-collaboration-framework#why-acf-exists) sets out the
larger premise. ACF's plugins will have their own repositories (coming):

- ICM, Intelligent Context Management: <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System: <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, Intersession Coordination: <https://github.com/DefendTheDisabled/intersession-coordination>

Each plugin names the acf-opencode release it was tested against; see _Releases_.

## What ACF adds

- **Model profiles.** An agent lists several models by alias, and the agent delegating to it picks one per task.
  Upstream gives each agent one model; ACF weighs cost against stakes and gets independent reviews from a different
  model family. With roles on (opt-in), one prompt per role carries sections that reach only the models they name, so
  model-specific agents no longer repeat shared instructions. The [config template](acf/config/opencode.example.jsonc)
  sets up ACF's four roles: principal, partner, associate and assistant.
- **Subagents that report back** (opt-in). A subagent's run stays open while background subagents it started still
  owe it a result, Stop stops the whole live branch, and a failure is reported once, with the session ID needed to
  continue. Upstream returns the subagent's interim "waiting" reply as its answer, so the answer it writes later
  reaches no one, and Stop leaves its background work running.
- **Interlink** (opt-in). Lead agents in different sessions and projects on the same background service can task and
  message each other. OpenCode writes each message's first line (kind, sender, time), tracks which tasks still owe an
  answer, and can mark your terminal input as yours, so agents know who sent each input and when. It replaces an
  external script that could not follow OpenCode's Stop, undo or restart.
- **A Sessions window** in place of the bottom panel. One window shows the tree of agents, tasks and subagents in
  order of activity, marks any session waiting for your answer, and lists running shells and terminals. Upstream's
  panel lists either the running or the finished subagents, five rows at a time, without the root session.
- **Tools run only from accepted responses.** A tool that runs on your machine starts after the response that asked
  for it has finished and been accepted; calls from a refused, failed or stopped response are recorded, not run.
  Upstream starts tools while the response is still streaming, and ACF once had a 54-minute subagent task run from a
  response the provider then refused.
- **Safer undo.** Undo and redo check every path first, refuse the whole request when one is unsafe, and never delete
  a directory. Upstream's restore removes a path missing from the snapshot recursively, which can erase a directory
  and any repositories inside it.
- **Recovery for unattended work** (opt-in). Persistent retries keep a turn going through longer provider outages,
  and content-filter recovery retries a refused response, then continues on a fallback model you choose. Upstream
  stops after ten retries, about a minute and a half of waiting when the provider names no wait, and a refusal ends
  the turn, losing work a parent agent was waiting for.
- **A context-management API** for plugins that curate a session's context instead of compacting it. The plugin
  commits its decisions to Core, which stores them with the conversation and applies them to each request. Without
  it, ACF's context plugin rebuilt OpenCode's request conversion on every model call (about 2.4 seconds at 20,000
  messages), and `/compact`, undo, fork or a restart could lose its decisions. ICM uses it.
- **Permissions.** Prompts show the details a plugin or MCP server sends, since upstream showed only the tool's name.
  Unanswered requests can expire and the agent can petition for the exact access it needs (opt-in), so a question
  asked while you are away no longer stalls the agents waiting on it. "Allow until restart" and a Saved approvals view
  exist because upstream saves "Always" for the whole project with no way in the terminal to review or remove it.
- **Stored notices.** Status lines and reminders from OpenCode and plugins are saved into the conversation once,
  instead of being re-added to every request, and never start a turn. Re-adding them stopped GPT models from reusing
  their prompt cache: in one measured session, 37,120 cached tokens were reused before the change and 272,128 of
  272,255 after. This changes upstream's default; `settings.notices.requestOnly: "allow"` on a model restores it.

[ACF-CHANGES.md](ACF-CHANGES.md) maps every material change: what it does, whether it is on by default, and where it
departs from upstream behavior.

## Status

- **Upstream base:** OpenCode v2.2.5.
- **Windows:** ACF's daily platform.
- **Linux:** tested on Ubuntu 24.04 (WSL); see _Platform status_.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read
[ACF-CHANGES.md](ACF-CHANGES.md) before relying on a feature.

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

Running from source gives ACF its own database file, but it still reads OpenCode's usual config, data, state and
cache folders, where another OpenCode installation may keep its settings, plugins and sign-ins. For a first try, give
ACF folders, a database and a service port of its own. [docs/acf/first-run.md](docs/acf/first-run.md) has the
commands for Linux and Windows, in the order that matters, and explains the Bun flags they use.

Run it as `bun --cwd <repo>/packages/cli --no-env-file --no-install <repo>/packages/cli/src/index.ts <project>`, with
the project as a full path, and start in a project you trust: OpenCode reads `opencode.json`, `opencode.jsonc` and
`.opencode` folders in the project and the folders above it.

## Tests

From the repository root, each package runs its own tests, for example:

```bash
bun run --cwd packages/core test
bun run --cwd packages/tui test
```

Most packages use `bun run --cwd packages/<name> test`. _Platform status_ lists the failures ACF knows about.

## Configure

Start from [acf/config/opencode.example.jsonc](acf/config/opencode.example.jsonc). Copy it, fill in the values in
angle brackets, and save it as `opencode.jsonc` in OpenCode's config folder (the `debug paths` command shows it), or set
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
release on OpenCode v2.2.5. When ACF moves to a newer upstream release, its changes are re-qualified on the new base:
some are carried forward and retested, and some are retired because upstream now does the same thing.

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
