# Platform status: details

The README's [Platform status](../../README.md#platform-status) gives the test counts for this release; this page
explains how the runs were made and each known failure. The bundled Interlink client's own results are in [The bundled
Interlink client](interlink-client.md#how-it-was-tested).

**How the runs were made:** the test command in the `package.json` of each of 14 packages (`ai`, `cli`, `client`,
`core`, `gui-plugins`, `plugin`, `protocol`, `schema`, `script`, `sdk`, `server`, `session-ui`, `tui` and `util`) ran in
its package directory, with JUnit reporting, in a fresh clone installed with `bun install --frozen-lockfile`. Each run
had its own home, temporary, configuration and data folders and its own database, and no model-provider credentials. The
README counts one run of each of those packages (the counted run below), at the commit the README names for it, and its
counts are the totals Bun prints for that package. After the Interlink change in `c214be83e9`, `core` and the four other
counted packages with a declared dependency on it, directly or through another package (`cli`, `server`, `sdk` and
`tui`), ran again; the other counted suites keep their earlier runs. Some of those suites' tests still use Core:
`client` starts a real server, without native Interlink, for its event-stream tests, and its Interlink contact tests use
stub responses; a `gui-plugins` test imports a Core test helper. None of them imports OpenCode 1.x history (the server's
start-up check finds no 1.x sessions in a test's new database) or exercises the changed contact rules. The type checks
ran at `c214be83e9`. The two package checks, `typecheck:tsc` and `typecheck`, ran through Turbo, with `--continue` so
that one failing package did not stop the others; `typecheck:acf` ran the launcher's and the bundled skills' checks
directly with Bun. Failures were compared by test name across runs, and the tests that failed in every run were also run
on upstream OpenCode v2.2.5.

**Windows:**

- 11 upstream tests that create symbolic links fail with a permission error (EPERM): 3 in `packages/core`, 8 in
  `packages/tui`. By default Windows lets a program create symbolic links only with Developer Mode on or with
  administrator rights; these runs had neither. The same 11 tests fail the same way on upstream OpenCode v2.2.5.
- The type checks fail only in `packages/app` and `packages/desktop`, on `packages/app/src/custom-elements.d.ts`, which
  upstream stores as a symbolic link; `packages/desktop` includes that file. This checkout had `core.symlinks` off, so
  Git wrote the link as a small text file holding the target's path, which TypeScript could not parse. Checking out a
  real link needs both Git's `core.symlinks` setting and Windows permission to create links (Developer Mode or
  administrator rights). At `ac6673aa50`, both checks passed when the file held the target's contents instead.
  `typecheck:acf` does not check these two packages, and passes.
- `stdin EOF exits cleanly`, an upstream test in `packages/cli/test/acp/lifecycle.subprocess.test.ts`, failed once, in a
  run of the `packages/cli` suite at `ac6673aa50`, when Windows reported its temporary folder busy (EBUSY) as the test
  removed it. It passed in 3 runs alone, in the `packages/cli` run at `ec5df33a6e` and in the counted run at
  `c214be83e9`.
- `finds and opens an exact session ID outside the recent list`, an upstream test in
  `packages/tui/test/cli/tui/dialog-open.test.tsx` that ACF has changed, failed once, in a run of the `packages/tui`
  suite at `68441a2a4b`: it timed out waiting for the expected screen while the dialog showed
  `No recent sessions or projects`. It passed in the other seven Windows runs of that suite with Bun 1.4.4, including
  the counted run at `c214be83e9`, and in 3 runs alone. The cause is not established.
- `the first client and the managed reconnect client both send x-acf-client: tui`, an ACF test in
  `packages/tui/test/acf-client-header.test.tsx`, fails intermittently when the whole `packages/tui` suite runs on
  Windows, with `NativeSession graceful close timed out; output cancelled without restoration`. With Bun 1.4.4 it failed
  in 6 of the 8 recorded runs of that suite, including the counted run at `c214be83e9`: in 3 of the 4 from `ac6673aa50`
  on (at `ac6673aa50`, `1f3e77c015` and `c214be83e9`; it passed at `68441a2a4b`) and in 3 of the 4 at earlier commits.
  It passed in single-file Windows reruns, including 3 at `c214be83e9`, and on Linux, but one single-file Windows run
  also failed. The cause is not established.
- `package operational Git launch sites use constructed environments`, an ACF test in
  `packages/script/test/git-environment.test.ts`, reads the non-test JavaScript and TypeScript source under `packages/`
  and parses the files that mention Git. It reached Bun's 5-second limit in all three recorded Windows runs of the 14
  packages' suites with Bun 1.4.4. Some Windows reruns of the test alone or of `packages/script` also timed out; others
  passed with the same limit, usually in about 1.3 to 1.5 seconds. That difference is consistent with file caching, but
  the runs did not measure the cache. One rerun with a 60-second limit took 15.6 seconds. Commit `e874892279` gives the
  test 30 seconds. The counted Windows run passed in 1.29 seconds, which is not a measured cold-start time. The test
  passed in the recorded Linux runs.

**Linux:**

- 3 upstream tests in `packages/core` fail only when the suites run as root, and pass as an ordinary user: one in
  `packages/core/test/shell-parse.test.ts` and the unwritable-lock-root tests in `packages/core/test/util/flock.test.ts`
  and `packages/core/test/util/effect-flock.test.ts`. Upstream v2.2.5 fails them as root too.
- Two earlier timing failures in `packages/core` did not recur in the counted run. When
  `packages/core/test/config/reload.test.ts` was run alone, a test failed in 4 of 20 runs on upstream v2.2.5 and in 3 of
  20 runs at ACF commit `7881876820`; its reload checks wait about one second. The timed lock test in
  `packages/core/test/util/flock.test.ts` failed in an earlier full run, then passed in five runs alone at that ACF
  commit and in five on upstream.
- The type checks pass in every package.

**Bun 1.4.2:** earlier runs of the suites on both platforms used Bun 1.4.2, at older commits. Four `packages/script`
tests stopped at the Bun version check on 1.4.2 (three of them were run separately). These were not comparisons of the
two Bun versions at the same commit; the figures in the README use Bun 1.4.4 only. See the README's
[Requirements](../../README.md#requirements) for which commands check the Bun version. Bun 1.4.2 also lacks `bun check`,
which `bun run typecheck` uses.

In a shallow clone, 2 tests that compare a file with an earlier ACF commit are skipped. The Linux runs used a shallow
clone, so these 2 are among its skips.

**Launcher:** the launcher (`acf/launcher`) has its own tests, which run against fixture builds rather than this
repository's packages. On the launcher code this release carries, run at `ec5df33a6e` (`acf/launcher` tree
`be221b2b94`), they pass on Windows 10 (102 passed, 2 skipped) and on Ubuntu 24.04 under WSL 2 (103 passed, 1 skipped, a
Windows-only test). On WSL, each of 87 deliberately altered copies of the launcher made a test fail. A separate
qualification on a real build at `ac6673aa50`, before the two later changes in `packages/core` that the README
describes, used the same launcher code. On each platform it installed the launcher; adopted a home made by the first-run
guide's manual steps, keeping its sessions and a saved fake API key; prepared, applied and rolled back builds without a
migration; after a test migration, put back a saved copy of the data folder and returned by preparing and applying the
earlier build, not with `acf-rollback`; refused to install into a guide home, without changing it, if its service was
running, the chosen release would migrate its database, or a newer build had already migrated it; stopped ACF and let
`acf` start it again; loaded the build's bundled skills beside the user's and the project's; and ran `acf` in the
caller's folder. Windows passed 200 checks and WSL 212, with none failed. Not covered: a window held back during a
switch, `acf-rollback.cmd` started from Explorer, a fresh Windows user profile, a real model request, macOS and Linux
outside WSL.

<!-- TODO(release): the launcher changed after ec5df33a6e: it refuses before acting on Linux without lsof, with a
saved hostname off this computer and for acf upgrade; its home-path refusal names a private folder; install prints a
PATH line for the terminal in use; a failed test stop's own message is reported. Four process tests, one unit test and
mutants M95-M101 were added. Rerun the launcher suites on Windows and WSL, the mutants and the real-build checks at the
final cut, then replace the counts, commit and tree above and say which real-build checks were repeated. -->
