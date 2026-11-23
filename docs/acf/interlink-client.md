# The bundled Interlink client

`acf/skills` ships the `/sub-instance-interlink` skill and its own command-line client, `oc-interlink-v2.ts`, separate
from native Interlink. An agent loads the skill when it needs it and runs the client with Bun. The client talks to a
service over its HTTP interface, so it works whether or not native Interlink is on, and it does not enforce native
Interlink's permission rules: the skill tells agents not to use it to get around them. With them, agents send messages
and tasks to a session by its ID and collect a task's reply, on their own OpenCode service or another one running on the
same computer, and set up test homes: separate OpenCode folders, a new database and a service, which the client starts
for testing ([registering the skill](configuration.md#skills-bundled-with-the-fork)). Test homes the client starts have
no model-provider credentials. For tests with a real provider, set up a separate home with the [first-run
guide](first-run.md), but instead of `acf auth login`, the user signs in with `/connect` only inside that home's own
OpenCode window, titled `ACF TEST HOME | <home name>`; the client then reaches that home's service through the
registration file the running service writes in the home's state folder. The skill's [lifecycle
reference](../../acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md) describes this route.

## What it needs

<!-- TODO(release): Interlink client fixes F2/F3/F5 (and F1/F7) change some of these requirements and messages. -->

Only if you use the client:

- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`), and on Linux `ss` (from `iproute2`), on the `PATH` the client
  runs with, for the test homes it starts itself; on Windows, starting a tracked viewer also needs `rg`, even for a home
  that is already running. Without one of them it refuses to start the test home, with
  `required local rg executable not found on the installed toolchain PATH` (or `ss` in place of `rg`); install it and
  run the command again.
- On Windows, [Windows Terminal](https://github.com/microsoft/terminal) for tracked viewers. A tracked viewer is a
  Windows Terminal tab in which the client opens OpenCode's terminal interface on a session; the client waits for the
  tab to report that OpenCode has started there, and keeps a record of the tab until it closes. Tracked viewers are
  Windows-only. On Windows, a `task` that waits for its result opens a viewer unless you pass `--headless` or `--async`
  (or set `OPENCODE_INTERLINK_HEADLESS=1`, which `--watch` overrides). Without Windows Terminal, the client refuses such
  a `task` before it sends anything, with
  `declared Windows Terminal unavailable; continue headless; no listener or alternate terminal started`. Run it again
  with `--headless`, which still waits for the reply, or with `--async`, which returns once the session has accepted the
  task and leaves the reply for the client's `collect` command.
- On Windows, permission to run the client's bundled PowerShell scripts. The commands that start or retire (stop) test
  homes, such as `serve`, `retire-instance` and a `task` that starts its own test home, and the viewer commands,
  `watch`, `focus`, `repair-dependency` and a `task` that opens a viewer, run them to identify processes, the ports they
  listen on and folder permissions. If the client detects that a Group Policy setting stops those scripts from running,
  these commands refuse with `PowerShell script execution blocked by Group Policy`; when it detects this before
  starting, `watch` and a `task` that opens a viewer refuse before they start or send anything. The client does not
  change machine or user policy, so these commands stay unavailable until the policy allows the scripts. The skill's
  lifecycle reference covers retiring a test home, the records the client keeps, and a test home or viewer left in an
  uncertain state.

For the Bun version the client needs, see the README's [Requirements](../../README.md#requirements).

## How it was tested

<!-- TODO(release): Interlink client fixes F2 (viewer limit) and the final-tag rerun change this section. -->

Its tests and test home runs are separate from the counts in the README's Platform status. The full runs used Bun 1.4.4
on an earlier private copy of the client code this release ships, not on this release's tag; the Linux run was on a
later revision of that copy than the Windows run, with more tests. Later changes, to how the client collects replies and
to a test that its database readers close, were checked only with the tests they affect: on Windows, 250 pass, 2 skipped
as Linux-only, 0 fail; on Linux, 57 pass and 0 fail in each of five runs. The live runs below were not repeated after
those changes; one new run, the launcher install at the end of the Windows bullet, came after them.

- Windows 10: 429 tests pass, 13 are skipped as tests for other platforms, 0 fail. A real test home was started with no
  viewer (headless); the client gave it a task for a credential-free local test model that returns a fixed reply,
  collected the reply and retired the test home. With a `.claude` or `.opencode` folder planted in a parent folder of
  the test home or its project, where OpenCode could read it as configuration, the client refused before creating
  anything; the fix is a location with no such folder above it. A later run, after those changes, used this repository's
  code, installed through the launcher on a Windows user profile whose folders were redirected and whose path contains
  spaces, starting with an empty Bun cache: the skill appeared in the list of available skills, its instructions loaded
  only when an agent activated it, and the client stopped the test home it had started, after checking that its process
  still matched the recorded process ID, start time, executable and arguments.
- Ubuntu 24.04 under WSL 2 (ext4, an ordinary user, Linux Bun): 344 pass, 104 are skipped as Windows-only tests, 0 fail.
  The same headless run passed, and so did an interrupt of a busy session and OpenCode's terminal interface attached by
  hand to the test service with `--server`, which showed the reply; that is not a tracked viewer. On Linux the client
  stops a test home's service only gracefully: if it cannot prove the process has exited, it does not kill it, and keeps
  the test home recorded as held for the session that started it; the skill's lifecycle reference covers what that
  session does next. Tests cover that case.
- Tracked viewers (Windows only) have not passed their check. In the one real run, the Windows Terminal tab opened but
  did not report within the client's 15-second limit that OpenCode had started there, so the client reported the outcome
  as uncertain (`lifecycle-ambiguous`) and kept its record of the viewer; the skill's lifecycle reference covers
  clearing that record. If a viewer's outcome is uncertain, the task may still have been sent; a synchronous task waits
  for the reply only once the session has confirmed it accepted the task. Check whether it was sent before trying again,
  and don't send it again as a new task.

TODO(release): rerun the client's tests, its test home runs and the redirected-profile install on the release tag, and
the Windows Terminal viewer check, which has not passed yet.
