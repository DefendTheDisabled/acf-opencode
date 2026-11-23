# Platform status: details

The README's [Platform status](../../README.md#platform-status) gives the test counts for this release; this page
explains each known failure. The bundled Interlink client's own results are in [The bundled Interlink
client](interlink-client.md#how-it-was-tested).

**Windows:**

- 11 tests that create symbolic links fail with a permission error (EPERM): 3 in `packages/core`, 8 in `packages/tui`.
  By default Windows lets a program create symbolic links only with Developer Mode on or with administrator rights;
  these runs had neither.
- 2 tests can time out while the machine is busy and pass when it is not: one in
  `packages/tui/test/acf-client-header.test.tsx` (seen with Bun 1.4.2 as well) and one in
  `packages/script/test/git-environment.test.ts` (seen with Bun 1.4.4 only; its work takes about 1.5 seconds against a
  5-second limit). The cause is not established.
- The type check fails in `packages/app` and `packages/desktop` on `packages/app/src/custom-elements.d.ts`, which
  upstream stores as a symbolic link. Git for Windows checks such links out as small text files unless `core.symlinks`
  is enabled. Every other package passes the type check.

**Linux:**

- 3 upstream tests fail only when the suites run as root, and pass as an ordinary user. Upstream v2.2.5 fails them as
  root too.
- 2 upstream tests failed on timing. `packages/core/test/config/reload.test.ts` waits about one second for a
  configuration reload; run alone 20 times, it had one failing test in 4 runs on upstream v2.2.5 and in 3 runs on this
  release, a different test each time. A lock test in `packages/core/test/util/flock.test.ts` failed in the full run and
  passed 5 times alone, as it does on upstream v2.2.5.
- The type check passes in every package.

**Bun 1.4.2:** before this release's last code changes, the suites also ran with Bun 1.4.2 on both platforms. Compared
by failing test name with the Bun 1.4.4 runs, the only differences, apart from the timeouts above, were 4 tests in
`packages/script` that check for Bun 1.4.4 and fail on 1.4.2. That was an earlier observation, not a supported setup:
this release was tested with Bun 1.4.4 only (see the README's [Requirements](../../README.md#requirements) for which
commands check the Bun version). Bun 1.4.2 also lacks `bun check`, which the repository's type check
(`bun run typecheck`) uses.

In a shallow clone, 2 tests that compare a file with an earlier ACF commit are skipped.

TODO(release): the launcher's tests (`acf/launcher`) and its qualification on a real build, on both platforms.
