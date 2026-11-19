# Agentic Collaboration Framework for OpenCode

**An independent fork of [OpenCode](https://github.com/anomalyco/opencode). It is not affiliated with or endorsed
by Anomaly, the maker of OpenCode.**

<a href="https://opencode.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-a-dark-20.svg">
    <img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-a-light-20.svg" height="20">
  </picture>
</a>

The Agentic Collaboration Framework (ACF, or ACF-OC for this fork) turns OpenCode into a harness for teams of
agents that plan, delegate, review each other and keep working over long sessions. This repository is the
OpenCode part of ACF: the terminal app, service and plugin API with ACF's changes. ACF's agent prompts and skills
live in the ACF hub, <https://github.com/DefendTheDisabled/agentic-collaboration-framework>. ACF's plugins will have
their own repositories (coming):

- ICM, Intelligent Context Management: <https://github.com/DefendTheDisabled/intelligent-context-management>
- SAMS, Stateful Agentic Modeling System: <https://github.com/DefendTheDisabled/stateful-agentic-modeling-system>
- ISC, Intersession Coordination: <https://github.com/DefendTheDisabled/intersession-coordination>

Each plugin names the acf-opencode release it was tested against; see *Releases*.

## What ACF adds

- **Model profiles for delegation.** An agent can list several models by alias, so a delegating agent picks the
  model that fits the task and a reviewer can come from another model family. ACF's own setup configures four
  roles this way (principal, partner, associate, assistant); the [config template](acf/config/opencode.example.jsonc)
  shows them.
- **Asynchronous subagents that report back** (opt-in). A run waits while its asynchronous subagents still owe it a
  result; Stop stops the whole live branch; each failure is reported once.
- **Interlink** (opt-in). Top-level sessions on the same background service can message and task each other, with
  sender markers and reply tracking.
- **A Sessions window** in place of the bottom panel: the tree of agents, tasks and subagents, plus shells and
  terminals.
- **Safety and recovery.** Tools that run on your machine start only after the model response that asked for them
  has finished and been accepted. Undo and redo check every path first and refuse the whole request when one is
  unsafe. Optional persistent retries ride out provider outages, and optional content-filter recovery can continue
  on a fallback model you configure.
- **A context-management API** for plugins that manage a session's context instead of compacting it. ACF's ICM
  plugin uses it.
- **Permission changes:** request details in prompts, optional timeouts and access petitions, "allow until restart",
  and a Saved approvals view.

[ACF-CHANGES.md](ACF-CHANGES.md) maps the material changes: what each does, whether it is on by default, and where
it departs from upstream behavior.

## Status

- **Upstream base:** OpenCode v2.2.5.
- **Windows:** ACF's daily platform.
- **Linux:** tested on Ubuntu 24.04 (WSL); see *Platform status*.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read
[ACF-CHANGES.md](ACF-CHANGES.md) before relying on a feature.

## Requirements

- [Git](https://git-scm.com).
- [Bun](https://bun.sh). ACF runs and is tested with Bun 1.4.2. The repository declares Bun 1.4.4 (`packageManager`
  in `package.json`): the build and release scripts in `packages/script` require `^1.4.4` and refuse 1.4.2, and
  `bun run typecheck` uses `bun check`, which Bun 1.4.2 lacks. Running from source, as below, needs neither.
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

Running from source uses OpenCode's `local` channel. That gives it its own database file (`opencode-local.db`) and
its own background-service registration, but it still uses OpenCode's usual config, data, state and cache folders,
where another OpenCode installation may keep its settings, plugins and sign-ins. For a first try, give ACF folders,
a database and a service port of its own, in this order: `auth login` and `models` start the background service,
which keeps the settings of the shell that started it until it stops.

Linux (bash), from the folder you cloned:

```bash
export ACF_SRC="$PWD"                   # this repository
export ACF_HOME="$HOME/acf-oc-home"     # a new, empty folder for ACF's settings and data
unset OPENCODE_CONFIG OPENCODE_CONFIG_DIR OPENCODE_CONFIG_CONTENT   # settings another OpenCode may have left
export XDG_CONFIG_HOME="$ACF_HOME/config" XDG_DATA_HOME="$ACF_HOME/data"
export XDG_STATE_HOME="$ACF_HOME/state" XDG_CACHE_HOME="$ACF_HOME/cache"
export OPENCODE_DB="$ACF_HOME/data/acf.db"
acf() { bun --cwd "$ACF_SRC/packages/cli" --no-env-file --no-install "$ACF_SRC/packages/cli/src/index.ts" "$@"; }

acf debug paths              # stop here unless the config, data, state, cache and db lines are under $ACF_HOME
acf service set port 28911   # any free port, so ACF's service never meets another OpenCode's
acf service status           # should say "stopped"
acf auth login               # connect a model provider (starts ACF's service)
acf models                   # list the models it can use
acf "$HOME/path/to/project"  # a full path; see below
acf service stop             # stop ACF's service when you are done
```

Windows (PowerShell), from the folder you cloned:

```powershell
$env:ACF_SRC = (Get-Location).Path      # this repository
$env:ACF_HOME = "$HOME\acf-oc-home"     # a new, empty folder for ACF's settings and data
Remove-Item Env:OPENCODE_CONFIG, Env:OPENCODE_CONFIG_DIR, Env:OPENCODE_CONFIG_CONTENT -ErrorAction SilentlyContinue
$env:XDG_CONFIG_HOME = "$env:ACF_HOME\config"; $env:XDG_DATA_HOME = "$env:ACF_HOME\data"
$env:XDG_STATE_HOME = "$env:ACF_HOME\state"; $env:XDG_CACHE_HOME = "$env:ACF_HOME\cache"
$env:OPENCODE_DB = "$env:ACF_HOME\data\acf.db"
function acf { bun --cwd "$env:ACF_SRC\packages\cli" --no-env-file --no-install "$env:ACF_SRC\packages\cli\src\index.ts" @args }

acf debug paths              # stop here unless the config, data, state, cache and db lines are under $env:ACF_HOME
acf service set port 28911   # any free port, so ACF's service never meets another OpenCode's
acf service status           # should say "stopped"
acf auth login               # connect a model provider (starts ACF's service)
acf models                   # list the models it can use
acf C:\path\to\project       # a full path; see below
acf service stop             # stop ACF's service when you are done
```

Give the project as a full path, for example `acf "$PWD"` for the current folder: `--cwd` runs the command from the
fork's `packages/cli` folder, so a relative path is read from there.

The Bun flags matter: `--cwd` makes Bun use this repository's settings, and `--no-env-file` and `--no-install` stop
it from loading a project's `.env` file or installing packages. They do not stop OpenCode from reading
`opencode.json`, `opencode.jsonc` or `.opencode` folders in the project and the folders above it, so start in a
project you trust. To check without the background service, add `--standalone`, which runs a private server for
that one command; Interlink needs the background service.
## Tests

From the repository root, each package runs its own tests, for example:

```bash
bun run --cwd packages/core test
bun run --cwd packages/tui test
```

Most packages use `bun run --cwd packages/<name> test`. *Platform status* lists the failures ACF knows about.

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

The test suites of all 14 packages ran on this release's code with Bun 1.4.2 and Node.js 24.12, on Windows 10 and
on Ubuntu 24.04 under WSL 2 (ext4 file system), before the release's last documentation, comment and test-fixture
edits; the test files changed by those edits were rerun on Windows and pass. Failures are compared by test name. A
failing test that also exists upstream was run on upstream OpenCode v2.2.5 on Linux.

**On both platforms:**

- 3 tests in `packages/sdk/test/instances.test.ts` fail on ACF and pass on upstream v2.2.5: a prompt to a session
  whose instance failed to configure returns a different error than upstream's. Not yet diagnosed.
- 1 test in `packages/script/test/git-environment.test.ts` fails because Bun 1.4.2 is older than the repository's
  declared 1.4.4.

**Windows only:** 11 tests that create symbolic links fail when Windows does not grant the symlink privilege (for
example with Developer Mode off): 3 in `packages/core`, 8 in `packages/tui`.

**Linux only:**

- 9 ACF tests fail on Linux and are not yet diagnosed: restoring a case-only rename (`git-restore.test.ts`), two link
  cases in the v1 attachment importer (`v1-attachment.test.ts`), two cases where a context plugin's folder is
  deleted (`acf/context/part2-joint.test.ts`), and four `cmd.exe` path-parsing cases that are only meaningful on
  Windows (`shell-temp-parse.test.ts`).
- 1 schema check (`database-migration.test.ts`, run only on Linux): ACF declares its own context tables to the
  schema tool but creates them itself, so `bun script/migration.ts --check` reports them as ungenerated. Running the
  migration generator on this fork would produce an unwanted migration.
- 1 timing test (`plugin-session-steps.test.tsx`) misses its lower bound by about 30 ms.
- 3 upstream tests fail only when the suites run as root and pass as an ordinary user.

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
