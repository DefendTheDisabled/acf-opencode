# Platform status: details

The README's [Platform status](../../README.md#platform-status) gives the test counts for this release; this page
explains how the runs were made and each known failure.

**How the runs were made:** every run used an unpublished copy of this release's code that differed from it only in one
code comment; this release's code is commit `2a3a593749`, and the commits after it change only documentation. Each
platform had a fresh clone of the repository at the copy's commit, installed with `bun install --frozen-lockfile` from
an empty Bun cache; the Windows clone had the full history, and the Linux clone only that commit. The test command in
the `package.json` of each of 14 packages (`ai`, `cli`, `client`, `core`, `gui-plugins`, `plugin`, `protocol`, `schema`,
`script`, `sdk`, `server`, `session-ui`, `tui` and `util`) ran once in its package directory, one package at a time,
with JUnit reporting. The runs had their own home, temporary, configuration and data folders and their own database, and
no model-provider credentials. The README's counts are the totals Bun printed for each package, added up. The two
package checks, `typecheck:tsc` and `typecheck`, ran through Turbo with `--continue`, so that one failing package would
not stop the others, and without Turbo's cache; `typecheck:acf` runs the launcher's and the bundled skills' checks
directly with Bun. Failures were examined by test name and cause, most by running their files again alone, and compared
with the runs made when upstream OpenCode v2.4.3 was merged into ACF, where those runs covered them.

**Systems:** Windows 10 Pro 22H2 (build 19045) with Git for Windows 2.51, and Ubuntu 24.04 LTS under WSL 2, on ext4,
with the Linux build of Bun 1.4.4. Both had Node.js 24.12 and ripgrep 15.1. On Windows, `PATH` listed Bun, Git's `cmd`,
`usr\bin` and `bin` folders, PowerShell 7, Node.js and ripgrep, and then `C:\Windows\System32`; one failure below
depends on that order. On Linux the suites ran as root.

**Windows** (22,450 passed, 27 failed, 1,297 skipped):

- 13 upstream tests that create symbolic links fail with a permission error (EPERM): 4 in `packages/core` and 9 in
  `packages/tui`. By default Windows lets a program create symbolic links only with Developer Mode on or with
  administrator rights; these runs had neither. The same 13 tests failed in the Windows runs made when upstream v2.4.3
  was merged.
- 7 ACF tests in `packages/core/test/acf/interlink/network/store-repair.test.ts` fail because of a test fixture: to read
  the current user's Windows security identifier, it runs `whoami /user /fo csv /nh` by name, and with Git's `usr\bin`
  ahead of `System32` on `PATH`, Git's own `whoami` answers instead and rejects those options. With
  `C:\Windows\System32` first on `PATH`, the file passed (30 tests passed and 8 were skipped). The fixture is to be
  fixed in the next release.
- 3 ACF tests in `packages/server/test/interlink-peer-boot.test.ts` fail, on both platforms, with the file's own message
  that it must run in its own process: in the package's suite, another test file in the same process has already
  imported the server routes that this file needs to set up first. Run alone with the package's test command,
  `bun run --cwd packages/server test test/interlink-peer-boot.test.ts` from the repository root, the file passed (3 of
  3 tests). Its comment also names Bun's `--isolate` option, which runs each test file in a fresh global object; these
  runs did not try that option. This is to be fixed in the next release.
- 2 upstream tests in `packages/core/test/pty/pty-windows.test.ts`,
  `detached PTY hosts interrupt commands without closing the shell` and
  `detached PTY hosts preserve Ctrl+C input for raw-mode programs`, timed out after 5 seconds waiting for a PowerShell
  prompt. ACF has not changed that file or Core's terminal code (`packages/core/src/pty`) from upstream v2.4.3. Both
  tests passed in 3 runs of the file alone.
- 1 ACF test in `packages/tui/test/cli/tui/subagent-tree-mode.test.tsx`, the one-press interrupt test whose subagent
  tree ignores Ctrl+D, failed in the full run and passed in 3 runs of its file alone. It has failed before in full
  Windows runs while other heavy test runs shared the computer.
- 1 ACF test in `packages/tui/test/acf-client-header.test.tsx`,
  `the first client and the managed reconnect client both send x-acf-client: tui`, failed with
  `NativeSession graceful close ran late; queued output was dropped`, and failed again in 1 of 3 runs of its file alone.
  It has failed intermittently in full Windows runs before, and passes on Linux. The cause is not established.

**Linux** (23,236 passed, 35 failed, 499 skipped):

- 3 upstream tests in `packages/core` fail because the suites ran as root, which they do not expect:
  `extracts static directory targets across escapes, end-of-options, literal dollars, and precommands` in
  `packages/core/test/shell-parse.test.ts`, and the unwritable-lock-root tests in
  `packages/core/test/util/flock.test.ts` and `packages/core/test/util/effect-flock.test.ts`. With root's capabilities
  dropped, the `flock.test.ts` test passed. Earlier releases recorded that these tests pass as an ordinary user and that
  upstream fails them as root too.
- 20 upstream tests under `packages/gui-plugins/src/browser` fail because Electron cannot start: the pinned Electron
  44.9.1 exits with status 127, unable to load the system library `libnspr4.so`, which this Ubuntu installation lacks.
  ACF's changes to `packages/gui-plugins` are all in `src/context`.
- 9 ACF tests in `packages/core/test/acf/interlink/homes/` fail: 1 in `n-operands`, 2 in `registration-fixture`, 1 in
  `n-binding` and 5 in `account-vault`. They test a harness that sets up two test homes, and were written for how
  Windows behaves. The harness tells a file from one deleted and created again by its device and inode numbers, and ext4
  reuses a freed inode at once. A test changes a file's mode to the one that umask 022 had already given it, so nothing
  changes. The account-vault fixture's clean-up compares link counts on folders, which on Linux fall as subfolders are
  removed and which Bun on Windows reports as 1; that clean-up is Windows-only by design, since the harness accepts an
  account-folder vault only on Windows. None of these tests exercises shipped code: the shipped vault and registration
  code compares against a file it holds open. These tests had not run on Linux before; they are to be fixed in the next
  release.
- 3 ACF tests in `packages/server/test/interlink-peer-boot.test.ts`, as on Windows.

2 tests that compare a file with an earlier ACF commit are skipped when that commit is missing. The Linux clone had only
the tested commit, so these 2 are among its skips.

**Type checks:** on both platforms `typecheck:tsc` passed in all 34 packages it checks, `typecheck` in all 37, and
`typecheck:acf` passed. In this release `packages/app/src/custom-elements.d.ts` is an ordinary file, so the previous
release's Windows failures of the type checks in `packages/app` and `packages/desktop`, where Git had checked out a
symbolic link as text, no longer occur.

**The bundled Interlink client:** its nine test files run with `bun run test:acf` from the repository root and need a
private test folder outside the user's profile, as [its test
instructions](../../acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md) describe. On Windows 502
tests passed, 33 were skipped and none failed. On Linux its test homes need an unprivileged user, not root, so that run
used an ordinary user with its own clone and installation: 418 passed, 117 were skipped and none failed. [The bundled
Interlink client](interlink-client.md#how-it-was-tested) describes earlier runs and its separate checks of test homes
and viewers.

**Launcher:** the launcher (`acf/launcher`) has its own tests, `bun test` in `acf/launcher`, which run against fixture
builds rather than this repository's packages. On Linux, as root, 111 passed and 1 was skipped (a test for Windows
only). On Windows, in the full run, 93 passed, 16 failed and 3 were skipped (tests for Linux only). The 16 were
T-INSTALL-2, -4, -11 and -14, T-GIT-2, T-MIG-1 and -3, T-READY-2, -3 and -5, T-STOP-4, T-ID-1 and -2, T-FALLBACK-2,
T-UNKNOWN-1 and T-SMOKE-3; in one, a fixture service's start command exited with an error after 151 milliseconds, and in
another a command exited with status 3 where the test expected 137. Run again together, all 16 passed. The cause is not
established; the previous release recorded similar failures of fixture services in a Windows run made while the
launcher's tests also ran in WSL on the same computer, and a rerun passed.

A separate qualification on a real build was made for v2.2.5-acf.1, at `f60cbfe9e5`, and was not repeated for this
release; since then the launcher's code has changed only in how `acf` reads its own arguments before it starts anything,
its refusal of `acf update`, and the wording of some messages. On each platform it installed the launcher; adopted a
home made by the first-run guide's manual steps, keeping its sessions and a saved fake API key; prepared, applied and
rolled back builds without a migration; after a test migration, put back a saved copy of the data folder and returned by
preparing and applying the earlier build, not with `acf-rollback`; refused to install into a guide home, without
changing it, if its service was running, the chosen release would migrate its database, or a newer build had already
migrated it; stopped ACF and let `acf` start it again; loaded the build's bundled skills beside the user's and the
project's; and ran `acf` in the caller's folder. Windows passed 200 checks and WSL 212, with none failed. On that
release's launcher, each of the 93 of 99 deliberately altered copies of the launcher that apply on Windows, and each of
the 98 that apply on Linux, made a test fail there. Not covered by the real-build runs: a window held back during a
switch (the fixture tests cover it), `acf-rollback.cmd` started from Explorer, a fresh Windows user profile, a real
model request, macOS and Linux outside WSL.
