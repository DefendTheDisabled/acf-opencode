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
OpenCode part of ACF: the terminal app, service and plugin API with ACF's changes. ACF's agent prompts, skills
and plugins live in the ACF hub: HUB-LINK-PLACEHOLDER.

## What ACF adds

- **Roles and model profiles.** Four agent roles (principal, partner, associate, assistant), each offering several
  models by alias, so a delegating agent picks the model that fits the task and a reviewer can come from another
  model family.
- **Asynchronous subagents that report back.** A run waits while its async subagents owe it a result; Stop stops
  the whole live branch; failures are reported once.
- **Interlink.** Top-level sessions can message and task each other, with sender markers and reply tracking.
- **A Sessions window** in place of the bottom panel: the tree of agents, tasks and subagents, plus shells and
  terminals.
- **Safety and recovery.** Tool calls run only after the response that issued them has finished and been accepted;
  undo refuses unsafe paths before changing anything; persistent retries ride out provider outages; content-filter
  blocks can continue on a fallback model.
- **A context-management API** for plugins that manage a session's context instead of compacting it. ACF's ICM
  plugin uses it.
- **Permission improvements:** request details, timeouts, access petitions, "allow until restart" and saved
  approvals.

The full list, with what is on by default and what changes upstream behavior, is in
[ACF-CHANGES.md](ACF-CHANGES.md).

## Status

- **Upstream base:** OpenCode v2.2.5.
- **Windows:** ACF's daily platform.
- **Linux:** builds and runs its test suites on Ubuntu 24.04 (WSL); see *Platform status* below.
- **macOS:** untested.

This is a working fork maintained with limited capacity. Expect rough edges, and read
[ACF-CHANGES.md](ACF-CHANGES.md) before relying on a feature.

## Build and run from source

You need [Git](https://git-scm.com) and [Bun](https://bun.sh) 1.4 (ACF is tested with Bun 1.4.2).

### Linux

```bash
git clone https://github.com/DefendTheDisabled/acf-opencode.git
cd acf-opencode
bun install --frozen-lockfile

# Run it in a project folder
bun --cwd "$PWD/packages/cli" --no-env-file --no-install "$PWD/packages/cli/src/index.ts" ~/path/to/project
```

### Windows (PowerShell)

```powershell
git clone https://github.com/DefendTheDisabled/acf-opencode.git
cd acf-opencode
bun install --frozen-lockfile

# Run it in a project folder
$acf = (Get-Location).Path
bun --cwd "$acf\packages\cli" --no-env-file --no-install "$acf\packages\cli\src\index.ts" C:\path\to\project
```

The flags matter: `--cwd` makes Bun use this repository's settings, and `--no-env-file` and `--no-install` stop it
from loading a project's `.env` or installing packages. Make a shell alias or a small script for the command.
The terminal app starts OpenCode's background service if none is running.

### Tests

Run each package's tests from its own folder, for example:

```bash
cd packages/core && bun run test
cd packages/tui && bun test
```

## Configure

Start from [acf/config/opencode.example.jsonc](acf/config/opencode.example.jsonc). Copy it, fill in the values in
angle brackets, and either save it as your global OpenCode config file or point `OPENCODE_CONFIG` at it. The
agents' prompts come from the ACF hub (HUB-LINK-PLACEHOLDER); without them, delete the template's `system`
lines and OpenCode's default prompt is used.

OpenCode's own configuration documentation applies: <https://opencode.ai/docs>.

## Platform status

PLATFORM-STATUS-PLACEHOLDER

## Versions and upstream

ACF releases are named after the upstream release they are based on: `v2.2.5-acf.1` is ACF's first release on
OpenCode v2.2.5. When ACF moves to a newer upstream release, every ACF change is carried forward and retested, and
the counter starts again at 1.

Report problems with ACF's changes here. Problems that also happen in upstream OpenCode belong upstream:
<https://github.com/anomalyco/opencode/issues>.

Your data stays in OpenCode's usual folders. ACF adds its own records to OpenCode's database, so back up your
data folder before moving between this fork and upstream OpenCode.

## License

MIT, like OpenCode. See [LICENSE](LICENSE) and [NOTICE](NOTICE). OpenCode and the OpenCode logo are trademarks of
Anomaly; their use here names the software this fork is built on and does not suggest endorsement.
