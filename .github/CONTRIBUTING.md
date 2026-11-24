# Contributing to acf-opencode

acf-opencode is the Agentic Collaboration Framework's (ACF's) fork of [OpenCode](https://github.com/anomalyco/opencode).

**[ACF's contribution policy](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/CONTRIBUTING.md)
governs.** This file adds only what is particular to the fork.

**`CONTRIBUTING.md` and `SECURITY.md` at the repository root are upstream OpenCode's.** So is `AGENTS.md`, below its
ACF notice.
- Their architecture, code style, testing and check rules apply here too.
- For contributions to the fork, this file and [SECURITY.md](SECURITY.md) take their place wherever they differ. That
  covers the Bun version, branches, branch names, commit and pull request rules (including issue links and the
  animated `### Visual` SVG), `dev:live`, templates, Discord, the automated issue checks, and where to report
  vulnerabilities.

## Is it ours or upstream's?

ACF changes only part of OpenCode. A problem in code ACF has not changed belongs upstream (policy §1). To tell:
- [ACF-CHANGES.md](../ACF-CHANGES.md) maps ACF's material changes and names the upstream release the fork is based on.
- ACF's own subsystems live in `acf/` folders, such as `packages/core/src/acf/` and the top-level `acf/`.
- To check a file, compare it with that upstream release:

  ```bash
  git remote add upstream https://github.com/anomalyco/opencode.git
  git fetch upstream tag v2.2.5 --no-tags   # the base ACF-CHANGES.md names
  git diff v2.2.5 -- path/to/file           # no output: ACF has not changed this file
  ```

  A difference can also be an upstream fix the fork carries ahead of its base; ACF-CHANGES.md lists those under
  *Upstream fixes applied ahead of the base*.
- To check behaviour on upstream, run that release from its own checkout with its own empty folders and database,
  never ones ACF has opened. For example, set the folders and database as the
  [first-run guide](../docs/acf/first-run.md) does, with a new folder in place of `ACF_HOME`, and skip its skill
  registration, which is ACF's.

**How ACF takes upstream fixes:** by moving to a newer upstream release, so "fixed at the next base move" is a normal
answer. When the fork carries its own fix for an upstream bug, a comment links the upstream issue, so the fix can be
dropped when upstream's arrives.

A feature that would help OpenCode generally, and doesn't depend on ACF's changes, also belongs upstream.

## Issue first, here

Beyond the policy's rule (§3), these always start as an issue in this repository, however small:
- **A fix to code ACF has not changed.** Every changed upstream line conflicts when ACF moves to a newer upstream
  release, so carrying the fix is our decision.
- **Anything that changes what is sent to model providers:** request identity, headers, prompt-cache placement. It
  reaches every request, and with it caching and billing. ACF keeps upstream's requests unless a measured problem
  says otherwise.

New dependencies start as an issue under the policy. Here they also change upstream's `bun.lock`, which moves at
every upstream release.

## Upstream behaviour stays the default

For this fork, *What must still hold* (policy §4, §5) always includes upstream OpenCode's behaviour. A change that
alters what upstream does needs a feature or safety reason. It must:
- be confined to the new capability, or sit behind a switch that is off by default. New settings, endpoints and
  default behaviours start experimental, as the *Experimental API* section of upstream's AGENTS.md describes;
- come with a test showing that upstream's behaviour is unchanged with the switch off, or outside the new
  capability;
- add or update its row in [ACF-CHANGES.md](../ACF-CHANGES.md), including *Departs from upstream*.

Removing an upstream feature also says what replaces it. Convenience, or the habits of one setup, are not reasons.

## Design-first areas

Changes to what these areas are meant to do need an agreed design (policy §3) because they hold your data, carry
safety guarantees that agents rely on without re-checking, or are contracts ACF's plugins and agents depend on. A bug
fix that corrects a defect in them (a crash, a hang, an error where none should occur, or a result the documentation or
tests contradict) can still go straight to a PR, unless it is one of the kinds above that always start as an issue here.

- **Session core:** the prompt inbox, execution, stored notices and their defaults.
- **Tools and permissions:**
  - local tools wait until the model's response has finished and been accepted (the *accepted-response tool gate*
    in ACF-CHANGES.md);
  - permission prompts, request timeouts and saved approvals;
  - access outside the project folder;
  - temp-folder handling.
- **Undo, redo and snapshots.**
- **Retries and recovery:** persistent retries, content-filter recovery, and waiting for a busy background service
  rather than replacing it.
- **Delegation:** subagents, asynchronous subagents and their reporting, model profiles and roles, the delegation
  cache hold.
- **Interlink**, User Tasks included.
- **Interfaces other ACF components use.** Examples:
  - the context-management API, through which ICM manages sessions (the context owner, its `owns` check, and its
    preparation and lifecycle hooks);
  - plugin session steps;
  - the incremental reads of stored history that context and state plugins use;
  - the service information and environment that ISC reads (`GET /api/info` fields, `OPENCODE_SERVICE_FILE`).

  Also open an issue in the affected plugin's repository.
- **Provider accounts and usage figures.**
- **Database tables and migrations.** ACF's own tables are declared in `tables.ts` files, never `sql.ts`, and are
  created and versioned outside upstream's migration chain. A migration to upstream's tables is out of scope.
- **The Sessions window and navigation.**
- **Release builds and the update channel.** An ACF release build never contacts upstream OpenCode's update service or
  runs its installers.
- **Text the core gives models** (policy §6): tool descriptions, delegation guidance, notices, and the refusal and
  error messages tools return to agents.

## Vulnerabilities

Report them as [SECURITY.md](SECURITY.md) and the policy (§2) say, never in public.

[SECURITY.md](SECURITY.md) defines what counts here, in ACF's changes, and what does not, following upstream's
threat model. In short:
- **It counts** when model output, a file or a remote party can get around a guarantee ACF added: the permission
  decision path (rules, request timeouts and saved approvals), the accepted-response tool gate, undo's path checks,
  Interlink's reach, the service routes ACF added, credential handling, the release build's update channel, or stored
  data.
- **It does not count** when it falls in the threat model ACF keeps from upstream:
  - the permission system is not a sandbox;
  - plugins you install run as you;
  - a server you run without a password;
  - what model providers do with your data;
  - MCP servers you configure;
  - your own configuration.
- **Code ACF has not changed** goes to upstream's advisory route.

## Versions and logs

- **Your build:** run `git describe --tags --always --dirty` in your checkout, and report the release tag, for
  example `v2.2.5-acf.1`, or the commit it prints. Releases are source-only, and a source run's `--version` prints
  `local`.
- **How you ran it:**
  - with the background service or `--standalone`;
  - in the terminal UI, `run`, `serve`/`attach` or web;
  - with ACF's configuration template or your own, and which settings from ACF-CHANGES.md differ from their
    defaults;
  - which ACF plugins, with the acf-opencode release each names.
- **Logs:**
  - `acf debug paths log` prints the log folder. `acf` is the command the README's launcher installs, or the one the
    [first-run guide](../docs/acf/first-run.md) defines; [Troubleshooting](../docs/acf/troubleshooting.md) names the
    log files.
  - `--print-logs` prints logs to the terminal. Server logs need `--standalone`.

## Checks

- **Bun:** 1.4.4 or a later 1.x release, as the README's [Requirements](../README.md#requirements) say, not the 1.3
  that the root `CONTRIBUTING.md` names. Some tests need Node.js on `PATH`.
- **Run tests from the package folder you changed, never from the repository root**, through the package's `test`
  script, which adds the package's own settings (in `packages/core`, a separate home and config folders, with provider
  keys removed from the environment):

  ```bash
  cd packages/core
  bun run test                                # the package's suite
  bun run test test/path/to/file.test.ts      # one file
  bun run test -t "test name"                 # by name (a regular expression)
  bun run typecheck:tsc                       # the TypeScript compiler, as CI and package publishing run it
  ```

  During focused work, `bun typecheck` in the package is the quicker check; when it and `bun run typecheck:tsc`
  disagree, tsc is right (upstream's AGENTS.md, *Checks*). At the
  repository root, `bun run check` runs the lint and type-checks every package and ACF's launcher and bundled skill.
  For changes to `acf/launcher` or `acf/skills`, also run their tests (the README's [Tests](../README.md#tests); for
  the bundled skill, `bun run test:acf` at the root).
- **On Windows:** the README's [Tests](../README.md#tests) say when to set `TEMP` before running the suites, and
  [Platform status details](../docs/acf/platform-status.md) explain why the type check of `packages/app` and
  `packages/desktop` needs Git's `core.symlinks`.
- **Also run the packages that depend on a contract you changed.** Dependencies run from Schema to Core and
  Protocol, then to Server; Client uses Schema and Protocol; `sdk` combines them.
- **Generated output:** after changing Protocol or the Server HTTP API, run `bun run generate` in `packages/client`.
  Never edit or hand-merge generated client or protocol files.
- **Tests stay off the network:** no tests that need provider credentials or network access to a provider; use the
  suites' fakes and recorders. Upstream's test skills in `.opencode/skills/` apply.
- **No `.changeset` files.**
- **No CI on pull requests.** GitHub Actions are off in this repository, so *Verification* is the record of what ran.

**Keep runs separate from your own OpenCode.** Use the README's *First run: keep it separate*.
- A development build applies ACF's migrations to any database it opens. It also reads OpenCode's usual config
  folders, with their plugins and sign-ins, unless you give it its own.
- Upstream's `bun run dev:live` attaches to whichever service `opencode service status` reports, and works on that
  service's live sessions. For terminal UI stories, set `OPENCODE_STORY=<story-id>` in the separate setup instead.

### Platforms

| Platform | Status |
|---|---|
| Windows | ACF's daily platform |
| Linux | Tested on Ubuntu 24.04 under WSL 2 |
| macOS | Untested; reports welcome, saying what you ran |

- Changes to paths, shells, file locking, links or process handling need results from both Windows and Linux. With
  one, say so; we run the other.
- Compare failures by test name with the README's [Platform status](../README.md#platform-status). A failure not
  listed there is yours to explain.

## Where code goes

- **A new ACF subsystem** goes in `packages/<package>/src/acf/`, with its tests in that package's `test/` folder
  (`test/acf/` in `packages/core`).
- **A change to upstream code** is the smallest change that works inside the upstream file, with a comment
  `ACF: #<issue>`.
  - Don't reformat, rename or move upstream code the change doesn't need.
- **The core names no particular plugin.** Plugin-specific logic stays in the plugin, behind a general hook.
  Provider-account identities, such as emails and account IDs, stay with the plugin that handles the accounts, not
  in the core's database.
- **Don't change upstream's workflow files** under `.github/workflows/` (every file there except
  `acf-publication-scan.yml`, which is ACF's). They are inherited and turned off here, and editing them conflicts at
  every upstream merge.

## Branches, commits and pull requests

These replace the *Branch Names* and *Commits and PR Titles* sections of upstream's AGENTS.md.

- **Base and target:** branch from, and target, `acf-main-v2`. Any branch name works, because yours is not kept.
- **Commit messages and pull request titles:**
  - use `type(scope): summary`, like upstream and ACF's own history, with `feat`, `fix`, `docs`, `chore`, `refactor`
    or `test`; the scope is optional;
  - the body says what changed, why and where, and cites the issue as `#N`.
- **Captures, not animations:** for terminal UI changes, attach before-and-after screenshots or text captures. The
  `### Visual` SVG is not used here.
- **Linking the issue:** write `Issue: #N`, not `Closes #N`, since pull requests here are closed rather than merged.

**How an accepted change lands: applied at the source.** The maintainer, [@NamedIdentity](https://github.com/NamedIdentity),
decides each change. Accepted changes are applied in ACF's own copy of `acf-main-v2`, where every change passes ACF's
review and field testing:
- if your commit applies cleanly, it is cherry-picked and you stay its author;
- if it has to be remade, it credits you with `Co-authored-by`;
- the pull request is closed with a note;
- the public branch is updated at releases, so the change appears with the next one, and the note then links it.
