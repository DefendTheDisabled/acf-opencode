# Platform status: details

The README's [Platform status](../../README.md#platform-status) gives the test counts for this release; this page
explains how the runs were made and each known failure. The README also gives this release's Interlink client suite
results; [The bundled Interlink client](interlink-client.md#how-it-was-tested) describes earlier runs.

**How the runs were made:** the test command in the `package.json` of each of 14 packages (`ai`, `cli`, `client`,
`core`, `gui-plugins`, `plugin`, `protocol`, `schema`, `script`, `sdk`, `server`, `session-ui`, `tui` and `util`) ran in
its package directory, with JUnit reporting, in a fresh clone installed with `bun install --frozen-lockfile`. Each run
had its own home, temporary, configuration and data folders and its own database, and no model-provider credentials. The
README counts one run of each of those packages (the counted run below), at the commit the README names for it, and its
counts are the totals Bun prints for that package. After the last changes to `packages/core` (the text of one warning
and how reads under the system temporary folder are checked), `core` and the four other counted packages with a
declared dependency on it, directly or through another package (`cli`, `server`, `sdk` and `tui`), ran again, at
`f60cbfe9e5` on Windows and at `20515cb9ce` on Linux (the packages are the same at both); `schema`, whose tests changed,
ran again at `f60cbfe9e5`. The other counted suites keep their earlier runs. Some of those suites' tests still use Core:
`client` starts a real server, without native Interlink, for its event-stream tests, and its Interlink contact tests use
stub responses; a `gui-plugins` test imports a Core test helper. None of them imports OpenCode 1.x history (the server's
start-up check finds no 1.x sessions in a test's new database), exercises the changed contact rules, shows the changed
warning or exercises Core's changed check of reads under the system temporary folder. The two package checks,
`typecheck:tsc` and `typecheck`, ran at `f60cbfe9e5` through Turbo, with `--continue` so that one failing package did
not stop the others. `typecheck:acf` runs the launcher's and the bundled skills' checks directly with Bun. The only
code that changes after `f60cbfe9e5` is outside the packages: the skills check passed with this release's Interlink
client at `486c542c9c` on Windows and Linux, and the launcher check with this release's launcher at `2482d2413f` on
Windows. Failures were compared by test name across runs, and the tests that failed in every run were also run on
upstream OpenCode v2.2.5.

**Windows:**

- 11 upstream tests that create symbolic links fail with a permission error (EPERM): 3 in `packages/core`, 8 in
  `packages/tui`. By default Windows lets a program create symbolic links only with Developer Mode on or with
  administrator rights; these runs had neither. The same 11 tests fail the same way on upstream OpenCode v2.2.5.
- The type checks fail only in `packages/app` and `packages/desktop`, on `packages/app/src/custom-elements.d.ts`, which
  upstream stores as a symbolic link; `packages/desktop` includes that file. This checkout had `core.symlinks` off, so
  Git wrote the link as a small text file holding the target's path, which TypeScript could not parse. Checking out a
  real link needs both Git's `core.symlinks` setting and Windows permission to create links (Developer Mode or
  administrator rights). At `97dae3ee05`, both checks passed when the file held the target's contents instead.
  `typecheck:acf` does not check these two packages, and passes.
- `stdin EOF exits cleanly`, an upstream test in `packages/cli/test/acp/lifecycle.subprocess.test.ts`, failed once, in a
  run of the `packages/cli` suite at `97dae3ee05`, when Windows reported its temporary folder busy (EBUSY) as the test
  removed it. It passed in 3 runs alone and in every later Windows run of the `packages/cli` suite, from `fb9be0497a`
  to the counted run at `f60cbfe9e5`.
- `finds and opens an exact session ID outside the recent list`, an upstream test in
  `packages/tui/test/cli/tui/dialog-open.test.tsx`, a file whose shared fixture ACF has changed, failed in 2 of 11
  Windows runs of the `packages/tui` suite with Bun 1.4.4, at `be9c566f7f` and in the counted run at `f60cbfe9e5`: each
  time it timed out waiting for the expected screen while the dialog showed `No recent sessions or projects`. It passed
  in the other nine, including the counted run at `0eb8bed510` and a second run at `f60cbfe9e5`, in 3 runs of its file
  alone, and in 3 runs of its file together with `user-tasks.test.tsx` at `f60cbfe9e5`. The cause is not established.
- `22: with the follow held, a reply typed at once is sent only after it settles; with paging held, at once`, an ACF
  test in `packages/tui/test/cli/tui/user-tasks.test.tsx`, failed in the counted Windows run at `f60cbfe9e5`, where it
  took 7.0 seconds; in reruns it takes about 1.2 seconds. Another program's background work at idle priority shared the
  machine during that run. The test passed in 3 runs of its file together with `dialog-open.test.tsx` at that commit,
  in a second run of the suite there and in the runs at `20515cb9ce` and `0eb8bed510`.
- `the first client and the managed reconnect client both send x-acf-client: tui`, an ACF test in
  `packages/tui/test/acf-client-header.test.tsx`, fails intermittently when the whole `packages/tui` suite runs on
  Windows, with `NativeSession graceful close timed out; output cancelled without restoration`. With Bun 1.4.4 it failed
  in 7 of the 11 recorded runs of that suite: in 4 of the 7 from `97dae3ee05` on (at `97dae3ee05`, `a6df360530`,
  `0eb8bed510` and `20515cb9ce`; it passed at `be9c566f7f` and in both runs at `f60cbfe9e5`, the counted one included)
  and in 3 of the 4 at earlier commits. It passed in single-file Windows reruns, including 3 at `0eb8bed510`, and on
  Linux, but one single-file Windows run also failed. The cause is not established.
- Two other Windows runs of the five rerun packages, at `20515cb9ce` and `f60cbfe9e5`, failed tests that passed in the
  counted run and in reruns of their files. In both, 6 upstream tests in
  `packages/core/test/persistent-pty-daemon.test.ts` could not listen on their Unix-domain socket: the run's folder made
  the socket's path 108 characters long, and Bun 1.4.4 on Windows listens on such a path of up to 107 characters (in the
  counted run it was 107). In the run at `20515cb9ce`, made while other heavy test runs shared the machine, three ACF
  tests in `packages/tui` failed, in `subagent-card`, `subagent-tree-mode` and `user-tasks` (test 28), and the upstream
  test `bundles the Promise and Effect clients with the in-memory host` in `packages/sdk/test/import-boundaries.test.ts`
  reached its 5-second limit. That test also reached it in a run of its file alone while the machine was still busy,
  and passed in 1.0 seconds alone afterwards. In the second run at `f60cbfe9e5`, an ACF test in
  `packages/tui/test/session-tab-retention.test.tsx` timed out after 25 seconds; in 3 runs of its file alone it took
  about 8.
- `package operational Git launch sites use constructed environments`, an ACF test in
  `packages/script/test/git-environment.test.ts`, reads the non-test JavaScript and TypeScript source under `packages/`
  and parses the files that mention Git. It reached Bun's 5-second limit in all three recorded Windows runs of the 14
  packages' suites with Bun 1.4.4. Some Windows reruns of the test alone or of `packages/script` also timed out; others
  passed with the same limit, usually in about 1.3 to 1.5 seconds. That difference is consistent with file caching, but
  the runs did not measure the cache. One rerun with a 60-second limit took 15.6 seconds. Commit `38abfe444f` gives the
  test 30 seconds. The counted Windows run passed in 1.29 seconds, which is not a measured cold-start time. The test
  passed in the recorded Linux runs.

**Linux:**

- 3 upstream tests in `packages/core` fail only when the suites run as root, and pass as an ordinary user: one in
  `packages/core/test/shell-parse.test.ts` and the unwritable-lock-root tests in `packages/core/test/util/flock.test.ts`
  and `packages/core/test/util/effect-flock.test.ts`. Upstream v2.2.5 fails them as root too.
- Two earlier timing failures in `packages/core` did not recur in the counted run. When
  `packages/core/test/config/reload.test.ts` was run alone, a test failed in 4 of 20 runs on upstream v2.2.5 and in 3 of
  20 runs at ACF commit `9f31dd949d`; its reload checks wait about one second. The timed lock test in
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
repository's packages. On the launcher this release carries, run at `2482d2413f` (`acf/launcher` tree `f02f377abb`),
they pass on Windows 10 (108 passed, 3 skipped, tests for Linux only), and each of the 93 of 99 deliberately altered
copies of the launcher that apply on Windows made a test fail there. On Ubuntu 24.04 under WSL 2 they last ran at
`f60cbfe9e5` (`acf/launcher` tree `db305d51a1`), before the launcher added the refusal of `acf update` and read
OpenCode's command past options that take a value: 108 passed and 1 was skipped, a Windows-only test, and each of the
94 of 95 altered copies that applied on Linux then made a test fail (that check ran at `20515cb9ce`, whose launcher is
the same and whose tests differ only in a time limit). An earlier Windows run at `f60cbfe9e5`, made while the
launcher's tests also ran in WSL on the same computer, recorded 31 failures, mostly of fixture services that exited
before they were ready; the rerun with WSL idle passed. On WSL, the run at `20515cb9ce` passed every test it ran and
then timed out in the file's final clean-up hook; at `f60cbfe9e5`, that hook gets 120 seconds. A separate
qualification on a real build at `f60cbfe9e5` repeated every check of the one first made at `97dae3ee05`; the launcher's later changes
only change how `acf` reads its own arguments before it starts anything, and the text of that refusal, and the
qualification was not repeated for them. On each platform it
installed the launcher; adopted a home made by the first-run guide's manual steps, keeping its sessions and a saved
fake API key; prepared, applied and rolled back builds without a migration; after a test migration, put back a saved
copy of the data folder and returned by preparing and applying the earlier build, not with `acf-rollback`; refused to
install into a guide home, without changing it, if its service was running, the chosen release would migrate its
database, or a newer build had already migrated it; stopped ACF and let `acf` start it again; loaded the build's
bundled skills beside the user's and the project's; and ran `acf` in the caller's folder. Windows passed 200 checks and
WSL 212, with none failed. Not covered by the real-build runs: a window held back during a switch (the fixture tests
cover it), `acf-rollback.cmd` started from Explorer, a fresh Windows user profile, a real model request, macOS and Linux
outside WSL.
