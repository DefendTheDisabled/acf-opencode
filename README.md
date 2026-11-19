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
turns them on, or do nothing until a plugin uses them; [ACF-CHANGES.md](ACF-CHANGES.md) records each change's default
and marks the material departures from upstream. Work a plugin can do stays in a plugin, and a change to OpenCode
itself has to be worth carrying through every upstream merge. Many of these changes began as patches that ACF's
agents used daily on OpenCode 1.x.

## What ACF adds

These are built into the fork; only the context-management API needs a plugin to do anything.

- **Model profiles.** An agent can offer several named models, and the agent delegating to it can pick one per task,
  to fit the work's cost and stakes or to get a review from another model family.
- **Subagents that report back** (opt-in). A subagent's run stays open until the background subagents it started
  have reported, so its caller gets the finished answer rather than an interim reply; stopping it stops them too.
- **Interlink** (opt-in). Lead agents in different sessions and projects on one OpenCode service can task and message
  each other, with OpenCode recording who sent what and when, because OpenCode's own delegation reaches only a
  session's own subagents.
- **A Sessions window** in place of upstream's bottom panel. One window shows the tree of agents, tasks and
  subagents, with views for shells and terminals, so you can see what is running when many agents work at once.
- **Tools wait for a finished response.** Tools that OpenCode itself starts from a model's response wait until that
  response has finished normally, so a refused or failed response cannot start them.
- **Safer undo.** Undo and redo check every path before changing anything and remove only single files, because
  upstream's restore can recursively delete a directory and any repositories inside it.
- **Recovery for unattended work** (opt-in). Persistent retries give provider outages a longer retry budget, and
  content-filter recovery can retry a blocked response and then switch to a fallback model you choose, so a brief
  outage or a block need not end a turn nobody is watching.
- **A context-management API** for plugins that curate a session's context instead of compacting it into a summary.
  OpenCode keeps the plugin's decisions with the session and applies them to each request, because without a place
  for them a plugin had to repeat OpenCode's request conversion itself. ACF's ICM plugin uses it.
- **Permissions.** Terminal prompts show the details a plugin or MCP server sends, so you see what you approve, and
  an unanswered request can expire (opt-in), so an agent can carry on while you are away. In the full terminal UI, a
  Saved approvals view lets you review and remove what "Always" saved for the project.
- **Stored notices.** Supported notices from OpenCode and plugins, such as status lines and reminders, are saved into
  the conversation once instead of being re-added to every request, because re-adding them kept GPT models from
  reusing most of a long conversation from their prompt cache. Stored delivery is the default for every model.

[ACF-CHANGES.md](ACF-CHANGES.md) maps the material changes: what each does, whether it is on by default, where it
departs from upstream, and the incidents that prompted some of them.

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
