# Platform status: details

The README's [Platform status](../../README.md#platform-status) gives the test counts for this release; this page
explains how the runs were made and each known failure. The bundled Interlink client's own results are in [The bundled
Interlink client](interlink-client.md#how-it-was-tested).

**How the runs were made:** each package's test script, `bun run --cwd packages/<name> test`, in a fresh clone with its
packages installed by `bun install --frozen-lockfile`. Each run had its own home, temporary, configuration and data
folders and its own database, and no model-provider credentials. The README counts one run of each package (the counted
run below), at the commit the README names for it, and its counts are the totals Bun prints for that package. The type
checks ran at `ac6673aa50`, through turbo with `--continue` so that a failing package does not stop the rest;
`typecheck:tsc` ran again in `packages/client` and `packages/tui` at their later commits, with the same result. Failures
were compared by test name across runs, and the tests that failed in every run were also run on upstream OpenCode
v2.2.5.

**Windows:**

- 11 upstream tests that create symbolic links fail with a permission error (EPERM): 3 in `packages/core`, 8 in
  `packages/tui`. By default Windows lets a program create symbolic links only with Developer Mode on or with
  administrator rights; these runs had neither. The same 11 tests fail the same way on upstream OpenCode v2.2.5.
- The type checks fail only in `packages/app` and `packages/desktop`, on `packages/app/src/custom-elements.d.ts`, which
  upstream stores as a symbolic link; `packages/desktop` includes that file. Unless Git's `core.symlinks` is enabled and
  Git may create symbolic links (Developer Mode or administrator rights), Git for Windows checks the link out as a small
  text file holding the link's target, which TypeScript cannot read. With the target's contents in its place, both
  packages pass. `typecheck:acf` does not check these two packages, and passes.
- `stdin EOF exits cleanly`, an upstream test in `packages/cli/test/acp/lifecycle.subprocess.test.ts`, failed in the
  counted run when Windows reported its temporary folder busy (EBUSY) as the test removed it, and passed in 3 runs
  alone.
- `finds and opens an exact session ID outside the recent list`, an upstream test in
  `packages/tui/test/cli/tui/dialog-open.test.tsx` that ACF has changed, failed once, in the counted run: it timed out
  waiting for the expected screen while the dialog showed `No recent sessions or projects`. It passed in the six earlier
  Windows runs of the `packages/tui` suite with Bun 1.4.4 and in 3 runs alone. The cause is not established.
- `the first client and the managed reconnect client both send x-acf-client: tui`, an ACF test in
  `packages/tui/test/acf-client-header.test.tsx`, fails intermittently when the whole `packages/tui` suite runs on
  Windows: with Bun 1.4.4 it failed in 5 of 7 such runs, with
  `NativeSession graceful close timed out; output cancelled without restoration`. It passed in the counted run, when run
  alone and on Linux. The cause is not established.
- `package operational Git launch sites use constructed environments`, an ACF test in
  `packages/script/test/git-environment.test.ts`, reads every non-test source file under `packages/` and parses the ones
  that mention Git. On Windows its time appears to depend on whether those files were read recently: about 1.3 seconds
  when they were, and over Bun's default 5-second limit when they were not. Before commit `e874892279` it failed at that
  limit in every full Windows run of all packages with Bun 1.4.4 and in the first runs after a pause, and passed in runs
  made shortly after it had once completed; it did not fail on Linux. A run with a 60-second limit, made right after one
  that stopped at 5 seconds, took 15.6 seconds, so a run with nothing read recently may take about 20 seconds (an
  estimate). That commit gives the test 30 seconds. In the counted Windows run the files had been read shortly before
  (1.3 seconds), so that run shows that the test passes, not how long a run with nothing read recently takes.

**Linux:**

- 3 upstream tests in `packages/core` fail only when the suites run as root, and pass as an ordinary user: one in
  `packages/core/test/shell-parse.test.ts` and the unwritable-lock-root tests in `packages/core/test/util/flock.test.ts`
  and `packages/core/test/util/effect-flock.test.ts`. Upstream v2.2.5 fails them as root too.
- 2 upstream tests in `packages/core` depend on timing; they passed in the counted run but can fail.
  `packages/core/test/config/reload.test.ts` waits about one second for a configuration reload: run alone 20 times, it
  had one failing test in 4 runs on upstream v2.2.5 and in 3 runs on an earlier ACF commit, a different test each time.
  A lock test in `packages/core/test/util/flock.test.ts` failed in an earlier full run and passed 5 times alone, as it
  does on upstream v2.2.5.
- The type checks pass in every package.

**Bun 1.4.2:** before this release's last code changes, the suites also ran with Bun 1.4.2 on both platforms. Compared
by failing test name with the Bun 1.4.4 runs, the only differences, apart from the intermittent failures above, were 4
tests in `packages/script` that check for Bun 1.4.4 and fail on 1.4.2. That was an earlier observation, not a supported
setup: this release was tested with Bun 1.4.4 only (see the README's [Requirements](../../README.md#requirements) for
which commands check the Bun version). Bun 1.4.2 also lacks `bun check`, which `bun run typecheck` uses.

In a shallow clone, 2 tests that compare a file with an earlier ACF commit are skipped. The Linux runs used a shallow
clone, so these 2 are among its skips.

TODO(release): the launcher's tests (`acf/launcher`) and its qualification on a real build, on both platforms.
