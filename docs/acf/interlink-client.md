# The bundled Interlink client

`acf/skills` ships the `/sub-instance-interlink` skill and its own command-line client, `oc-interlink-v2.ts`, separate
from native Interlink. An agent loads the skill when it needs it and runs the client with Bun. The client talks to a
service over its HTTP interface, so it works whether or not native Interlink is on, and it does not enforce native
Interlink's permission rules: the skill tells agents not to use it to get around them. With them, agents send messages
and tasks to a session by its ID and collect a task's reply, on their own OpenCode service or another one running on the
same computer, and set up test homes: separate OpenCode folders, a new database and a service, which the client starts
for testing ([registering the skill](configuration.md#skills-bundled-with-the-fork)). Test homes the client starts have
no model-provider credentials. For tests with a real provider account, install a second, separate launcher home (with
`--home` and `--fresh`, see [Installing](launcher.md#installing)); only the user signs in, with `/connect`, and only in
that home's own OpenCode window, titled `ACF TEST HOME | <home name>`. The client then reaches that home's service
through the registration file the running service writes in the home's state folder. The skill's lifecycle reference
gives the steps and the checks to make first:
[Separate signed-in first-run home](../../acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md#separate-signed-in-first-run-home).

## What it needs

Only if you use the client:

- On Linux, `ss` (in the `iproute2` package). Starting a managed test home needs it on the client's `PATH`; without it,
  launch refuses with `required local ss executable not found on the installed toolchain PATH`. A managed test home that
  is already running uses the `ss` it recorded when it started. After Linux itself reboots, recovery looks `ss` up
  again. Restarting OpenCode is not a reboot, and restarting just one WSL distribution does not necessarily reboot
  Linux.
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`), recommended. Launch does not need it: if `rg` is not on the
  client's `PATH`, the client starts the test home anyway and prints
  `Interlink: ripgrep (rg) was not found on PATH. Launch continues; grep and glob will fail in a fresh scratch home.`
  If the test home cannot find `rg`, OpenCode's grep and glob tools cannot run there; putting `rg` on the client's
  `PATH` supplies it.
- On Windows, [Windows Terminal](https://github.com/microsoft/terminal) for tracked viewers. A tracked viewer is a
  Windows Terminal tab in which the client opens OpenCode's terminal interface on a session; the client keeps a record
  of the tab until it closes. Tracked viewers are Windows-only.
  - **When a viewer opens.** A synchronous `task` (one that waits for its reply) tries a viewer by default. `--headless`
    turns the viewer off; `--async` and `OPENCODE_INTERLINK_HEADLESS=1` turn it off by default. `--watch` asks for a
    viewer explicitly, even with `--async` or that setting; it cannot be combined with `--headless`.
  - **Without Windows Terminal, or on Linux.** A task's default viewer is skipped: the client prints
    `Interlink: no managed viewer is available; this task will continue headless.` and sends the task as usual, waiting
    for the reply once the session has accepted it. A viewer you ask for explicitly is refused before anything starts or
    is sent: one from the `watch` command or `--watch`, or a task's viewer when you also name a terminal with
    `--terminal`. On Windows the refusal is
    `Windows Terminal is unavailable for the requested viewer; run headless or install Windows Terminal. Nothing was started.`,
    and on Linux
    `Tracked viewers require Windows. Run without a requested viewer, or use status --session for a native Linux attach recipe.`
  - **Waiting for the tab.** The client records the viewer before it asks Windows Terminal for the tab. It waits up to
    15 seconds for Windows Terminal to return, then up to 60 seconds for confirmation that the viewer's processes
    started; that confirmation does not prove the interface finished drawing or attached. A slow Windows Terminal alone
    does not mean the viewer failed. If no confirmation arrives and the viewer's processes are unresolved, the client
    keeps its record and says `No viewer acknowledgment was observed. This exact window may still attach; check it
    before taking any action. The mark stays held while its processes are unresolved. Do not close a working window or
    start another watch as a retry; use repair-dependency only after both processes are gone.` If the record shows that
    the viewer exited before confirming, the client reports that separately. The launch has four steps: `publication`
    (saving the viewer's record), `recheck` (checking the service and session again before the launch), `dispatch`
    (asking Windows Terminal for the tab) and `read` (reading the viewer's record while waiting for confirmation). If
    the client hits an error in one of these steps and cannot confirm the viewer started, the receipt names the step and
    includes the operating system's error code when available. For a `publication` or `recheck` failure, the note says
    this request started no window, even if it left a record. For `dispatch` or `read`, the note says the viewer exited
    before confirming if the record shows that; otherwise it says no acknowledgment was observed and the exact window
    may still attach. If `dispatch` fails with `EPERM`, `EACCES`, `ACCESS_DENIED` or `ERROR_ACCESS_DENIED` for the
    Windows Terminal package's `wt.exe`, the receipt adds
    `Windows refused this launch of the Windows Terminal executable in its package folder.` and suggests launching it
    through its App Execution Alias instead, normally `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`; the skill's
    lifecycle reference gives the steps under
    [Viewers](../../acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md#viewers). That suggestion
    helps diagnose the refusal; it is not a guaranteed fix. In each of these cases, a `task` still tries to send its
    task, and a synchronous one waits for the reply only if the session accepted it. Check the task's receipt before
    trying again, and don't send it again as a new task (under a new message ID).
- On Windows, permission to run the client's bundled PowerShell scripts, which it uses to verify processes, ports and
  private folders. It can need them for any command on a test home it manages, even a status read or a headless task; a
  plain call to a separate launcher home does not use them. A command that detects a Group Policy block in its initial
  checks refuses with `PowerShell script execution blocked by Group Policy`. A Group Policy block found in the initial
  viewer checks stops the command before it opens a tab or sends a task; it does not continue headless. A failure later
  in viewer startup can leave the outcome uncertain, as above: check what the client printed about the viewer and the
  task (its receipts) before trying again. The client does not change machine or user policy, so these commands stay
  unavailable until the policy allows the scripts. The skill's lifecycle reference covers retiring a test home, the
  records the client keeps, and a test home or viewer left in an uncertain state.
- For a test home the client manages, a scratch parent (the folder that holds its test homes) and a project that load
  no outside configuration. The client checks both, and every folder above them, as given and with links resolved. It
  refuses `.opencode`, `opencode.json` and `opencode.jsonc` entries, and a `skills` folder or link inside a `.claude` or
  `.agents` folder, except a real, non-redirected folder at `<home>/.claude/skills` or `<home>/.agents/skills`, where
  `<home>` is the test home. A `.claude` or `.agents` folder that holds only settings or notes passes. The first check
  names the outside source before it creates a launch record or starts the test service; a later check during startup
  can refuse after a launch record exists. Run `scratch-parent` before preparing a home. The client creates and checks
  the private folders at `interlink/scratch` under the real work-folder path (which it prints), or checks an existing private parent selected by
  `OPENCODE_INTERLINK_V2_SCRATCH_ROOT`. Without either setting there is no scratch parent. Existing homes keep their
  recorded parent; ordinary HTTP commands to a service Interlink did not start do not need one. A managed viewer
  still needs a scratch parent selection. An optional viewer on a synchronous task can be skipped with a warning.
  [Owned scratch homes](../../acf/skills/sub-instance-interlink/references/instance-lifecycle-v2.md#owned-scratch-homes)
  in the skill's lifecycle reference covers setting up a private scratch parent and what a new test home may contain.

The client can start a test home from installed source with local changes, or without Git. It records the source as
`dirty` or `no-git`, not as a verified clean commit; when it can, it adds a fingerprint of the files or changes it
checked. For the Bun version the client needs, see the README's [Requirements](../../README.md#requirements).

## How it was tested

Its tests and test home runs are separate from the counts in the README's Platform status. These runs used Bun 1.4.4.
The test counts, the redirected-profile install and the Linux first run with the then-default scratch parent are from
`75db23e656`, before work-folder selection replaced the system defaults. The other runs are from `97dae3ee05`, before
the client checked all the folders above a Linux scratch base.

- Windows 10: across the client's nine test files, 492 tests pass, 22 are skipped as tests for other platforms, 0 fail.
  13 checks that put back the client's earlier behaviour each made a test fail, as they should. In a separate headless
  install, the launcher installed this repository on a simulated redirected Windows profile whose path contains spaces,
  in 150 seconds, keeping that profile's existing configuration and files: OpenCode listed the bundled skill and loaded
  its instructions only when the skill was explicitly activated (the test did not run a model). At `97dae3ee05`, the
  test home's service then exited by itself 4.4 seconds after its registration was withdrawn, without being sent a
  signal, and the test confirmed that its process and listener were gone. On earlier client code, a Windows run also started a headless test
  home, sent a task to a credential-free local test model that returns a fixed reply, collected the reply and retired
  the home.
- Ubuntu 24.04 under WSL 2 (ext4, Linux Bun): 399 pass, 115 are skipped as Windows-only tests, 0 fail. Through the
  launcher, a first run used the then-default scratch parent, started a test home headless, collected one task and
  retired the home. At `97dae3ee05`, with no `rg` on `PATH`, a native Linux
  run started a test home headless, sent and collected a task for a credential-free local test
  model that returns a fixed reply, interrupted a test session and retired the home gracefully. OpenCode's terminal
  interface, started in a private terminal and attached to the test service with `--server`, showed the reply and
  disconnected without starting a replacement service; that is not a tracked viewer. On Linux the client stops a test
  home's service only gracefully: if it cannot prove the process has exited, it does not kill it, and keeps the test
  home recorded as held for the session that started it; the skill's lifecycle reference covers what that session does
  next. Tests cover that case.
- Tracked viewers (Windows only): one real run opened a tracked viewer in Windows Terminal (version 1.25.3131.0). The
  viewer's processes acknowledged it 8.5 seconds after the launch was recorded, within the 60-second wait. The tab
  showed the expected title and the test session's reply; the service counted one event stream, the viewer's. The window
  was then closed, and its processes were gone.
- A separate home set up for signing in: OpenCode's title began with `ACF TEST HOME` at startup and still did at the
  **Connect an integration** chooser, on Windows in Windows Terminal and on Linux under WSL (on Linux, checked in the
  title OpenCode sets, not in a particular terminal program). No provider was chosen, so a real sign-in has not been
  tried.
