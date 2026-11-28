# The ACF launcher: update and rollback

Prepare a release while you keep working, switch to it with one command, and go back with one.

The launcher is a separate program in `acf/launcher`, run by Bun. It is not part of OpenCode and changes nothing in it:
it drives OpenCode through OpenCode's own commands (`service start`, `service stop`), the background service's
registration file and two read-only requests to the service (`/api/info`, `/api/session/active`).

## What it keeps

The launcher works in one folder, the _launcher home_ (`~/acf-oc-home` unless you choose another):

```
acf(.cmd)  acf-update(.cmd)  acf-rollback(.cmd)   the commands
launcher/                                       the launcher's own copy, its settings and state.json
slots/a  slots/b                                two builds: Git worktrees of your clone
config/opencode/                                ACF's configuration folder
data/acf.db                                     ACF's database
state/  cache/  tmp/                            OpenCode's state and cache; temporary test folders
```

Each slot is a worktree of your clone, detached at one commit, with its own installed packages. One slot holds the
_current_ build, the one that runs. The other holds the _previous_ build, or a _prepared_ one waiting to be applied.
These are the folders the [first-run guide](first-run.md) uses, so the launcher can take over a home made with the
guide's steps, its `OPENCODE_DB` line included. Without that line the home's database is at
`data/opencode/opencode-local.db`, and `install` refuses the home, saying how to copy the database to `data/acf.db`.

## Commands

| Command | What it does |
| --- | --- |
| `acf [OpenCode arguments]` | Runs the current build in the folder you are in, with your arguments unchanged: OpenCode reads no folder, `.` or a relative path from there, including a folder given before `--session` (the ISC console's form). The arguments include OpenCode's own service commands (`acf service stop`, `restart`, `set`, `pair`, ...): those act on this home's service through OpenCode's own checks, as they would without the launcher. While a switch runs, `acf` waits; while a switch is interrupted, it refuses; it also refuses when the launcher's Bun is outside the range the current build declares (_Installing_). `acf upgrade` and its other name, `acf update`, refuse, also after options such as `--print-logs` or `--server <url>`: OpenCode's upgrade command can install or update a separate copy of upstream OpenCode, but does not update ACF. ACF's updater is `acf-update`, with a hyphen: update ACF with `prepare` and `apply`. |
| `acf-update stop` | Stops ACF's service the way a switch does (below): only a service it identifies as this home's. It also works while a switch is interrupted. Exit 0: it stopped the service and confirmed it ended, or no service is running and no ACF window or OpenCode command of this home is open. After a stop it also names any such window or command still open, since one can start the service again; that last check is best effort, and a failure of it is reported. Exit 3, not confirmed: it could not issue the stop or confirm its result (for example when the launcher's Bun cannot be started), or no service is running but such a window or command is open, or a service appeared while it checked; it names what it found. Exit 1: it refused before issuing any stop, for example because it cannot identify the running service as this home's or a step of an interrupted switch is still running. |
| `acf-update install <release>` | Sets up the launcher home. Run it from your clone: `bun --no-env-file --no-install acf/launcher/launcher.ts install <release> [--home <folder>] [--fresh]`. |
| `acf-update prepare <ref> [--note <text>] [--yes]` | Checks a release tag, or any branch or commit of your clone, out into the slot not in use, installs its packages and starts it once in a throwaway folder. You can keep working meanwhile. |
| `acf-update apply [--migrate] [--yes]` | Switches to the prepared build. |
| `acf-rollback [--yes]` | Switches back to the previous build. On Windows, `acf-rollback.cmd` can be double-clicked. |
| `acf-update status` | Shows the builds, the database, the service, any interrupted switch, and the configuration paths. It changes nothing. |

`apply` and `acf-rollback` ask before they stop sessions that are still running, and `prepare` asks before it replaces
the previous build; `--yes` answers for them. Run `install`, `apply` and `acf-rollback` in a terminal of your own, not
in a shell inside OpenCode: OpenCode ends a shell command that is cancelled or runs past its time-out, which would
interrupt them part-way, and stopping the service ends a shell that belongs to it. Running `install` only to refresh the
launcher files of a home with a build current starts nothing, and works there.

`prepare` runs the build's own `bun install`, with its install scripts, and starts the build once in a throwaway
folder: that is running the build's code. Prepare only builds you trust. The throwaway folder keeps the test start away
from your configuration, projects and sign-ins; it is not a sandbox.

### Installing

`install` needs Git and Bun: the version the release declares (`packageManager` in `package.json`), or a later one of
the same major version, the range OpenCode's own build scripts accept (`^` of the declared version). With a later one,
`prepare` and each switch print the version the build declares; an earlier Bun, another major version, or a Bun whose
version cannot be read is refused with the version needed, by `acf` as well. On Linux it also needs `lsof`: OpenCode's
`service stop` uses it to confirm which process listens on the service's port and refuses to stop the service without
it, so `install`, `prepare`, `apply`, `acf-rollback` and `acf-update stop` refuse, before they change anything, when
`lsof` is not on `PATH`.

The home holds ACF's database, with the sign-ins you save, the service's password and the code ACF runs, so other
accounts must not be able to read or change it. The default, `acf-oc-home` in your user folder, is protected as your
user folder is. If you choose another with `--home`, choose one in your user folder or make it private first: on
Windows a new folder at a drive root, such as `C:\acf-oc-home`, lets every account on the computer read it and every
signed-in account change it. To make a new, empty folder private on Windows, run
`icacls <folder> /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"` in
Command Prompt (the last two are SYSTEM and Administrators, named so in any Windows language); on Linux,
`chmod 700 <folder>`. The launcher does not change a folder's permissions for you. Give `--home` a new or empty folder,
or a home the first-run guide set up: install writes the commands (`acf`, `acf-update`, `acf-rollback`) and a
`launcher` folder there, replacing files of those names.
`install` refuses while the home's service is running, and when it finds ACF data in OpenCode's default folders: the
launcher does not use or move that data, and `--fresh` starts a separate home. If you set the home up with the first-run
guide, stop its service with the guide's own `acf service stop` before you install, and close its windows. A guide home
set up without the guide's `OPENCODE_DB` line keeps its database at `data/opencode/opencode-local.db`; `install` refuses
such a home while `data/acf.db` does not exist, since it would start ACF on a new, empty database: with nothing of the
home running, copy the file to `data/acf.db`, and its `-wal` and `-shm` files, if they are there, to `data/acf.db-wal`
and `data/acf.db-shm` (under their old names, changes a `-wal` file holds would be missed), keeping the originals until
ACF shows your sessions; or use `--fresh` to leave it where it is. It also
refuses, writing nothing, when a folder of yours is where it creates slot `a`. It creates
the home, gives the service a port of its own, prepares the release in slot `a` and starts it. Then add the home to your
`PATH` as it prints: one line that does it at once (for PowerShell on Windows, a POSIX shell such as bash on Linux),
and one that takes effect only in terminals opened
afterwards (on Linux, after your next login). If your shell profile defines an `acf` function from the first-run
guide, remove it. If `install`
stops before it finishes, its commands may already be in the home but not on your `PATH`: run them by their full path,
for example `~/acf-oc-home/acf-update status`, or in PowerShell `& "$HOME\acf-oc-home\acf-update.cmd" status`, and run
`install` again from your clone as that prints. `prepare` notes when the free disk is less than a new slot and Bun's
package cache took in the launcher's qualification, which is what a first install needs while the cache is empty and on
the same disk: a slot about 2.5 GB on Windows, where packages are copied, and about 0.2 GB on Linux, where they are
linked from the cache; the cache, which the first install fills, about 2.3 GB on Windows and 2.5 GB on Linux. It does
not refuse, and a slot whose install runs out of disk stays incomplete until a later `prepare`.

Running `install` again from a newer clone, once a build is current and no switch is interrupted, replaces only the
launcher's own files and the commands, and records the Bun it runs on. To change builds, use `prepare` and `apply`.
While a switch is interrupted, `install` does not change the Bun the home uses: if that Bun is gone, put the same
version back at the path `acf-update status` shows, then resolve the switch.

### Your own builds

Deploying a build you made is an ordinary `prepare`: give a branch or a commit of your clone. A branch or commit is
resolved to its commit when you prepare it; uncommitted changes in your clone are not included, and `prepare` says so
when the ref is your current branch.

Two release tags on the same OpenCode base (for example `v2.2.5-acf.1` and `v2.2.5-acf.2`) are a _release pair_; their
release notes say when going back needs a configuration change. For any other pair the launcher prints "not a release
pair: config compatibility is yours to check". It does not judge whether an older build reads your current
configuration.

## How a switch works

1. Before anything stops, the launcher checks the target slot (its commit, its files, no changes to tracked files),
   the home's folders and service settings, and the database (below).
2. It holds new ACF windows at the door: an `acf` started now waits and opens on whichever build is current afterwards.
3. It lists the ACF windows already open and waits for you to close them. Ctrl+C here stops with nothing changed.
4. It asks before stopping sessions that are running. Stopping the service also ends its open terminals (terminal
   panes), including ones whose window you closed; with no session running it does not ask, so finish or save work in
   those terminals before you switch.
5. It identifies the running service: its process runs from one of this home's slots and answers with the
   registration's password. Then it runs that slot's own `service stop`, and confirms that the process has exited and
   that nothing of this home is registered or running. It stops nothing it cannot identify.
6. It confirms nothing is registered or running, then checks the slot, the folders, the settings and the database
   once more, immediately before it runs the target slot's own `service start`.
7. The switch is committed once the new service answers as ready, naming its own process, and keeps doing so for a
   short quiet period, and once the database carries exactly the migrations expected. Held windows then open on it.

The launcher records each step. If the new build does not start, it stops it and starts the build you had, provided that
build still passes its checks, and waits until that build is ready and passes the same last check as a commit; then
`apply` exits with code 2, "not updated".
Otherwise it leaves ACF stopped, or, where it cannot confirm what runs, holds and says so; it then says why and exits
with code 3.

Windows opened with `acf` while no switch runs connect to the service as OpenCode does. That a window cannot end a
service that is starting or slow to answer relies on the client fix that ships in the same release,
[A busy service is waited for](../../README.md#a-busy-service-is-waited-for) (ACF-CHANGES V2-82).

### Interrupted switches

If the launcher is killed during a switch, `acf` refuses to open until the switch is resolved. `acf-update stop` still
works once any OpenCode stop or start command that the switch left running has ended. `acf-update status` describes
what it finds. The next `apply` or `acf-rollback` resolves it. It first waits for any of OpenCode's own stop or start
commands that the killed launcher left running; then it stops only a service it identifies as this home's, and starts
nothing unless the checks pass. When the build you had cannot start but the target can, running the same command again
retries the switch. An interrupted first install is resumed by running `install` again from your clone, with the same
release and home; `acf-update status` prints the command.

To fix forward when an `apply` is held with ACF stopped and the build you had cannot start (for example, after a
migrating build failed), prepare a corrected build: `acf-update prepare <ref>` puts it in the held switch's slot, and
`acf-update apply` again retries with it. A held `acf-rollback` is resolved by running it again; `prepare` refuses
then.

### Exit codes

| Code | Meaning |
| ---: | --- |
| 0 | Done. |
| 1 | Refused. The message says why, and what changed if anything did (for example, a slot left incomplete by a failed install). |
| 2 | Not updated; the build you had is running and answered as ready. |
| 3 | Held: ACF is stopped, or what runs could not be confirmed. The message says which, and what to do. |
| 130 | Interrupted before anything changed. |

## What a switch costs running sessions

A provider that caches prompts can reuse a session's cache only for the part of its next request before the first
change. Tool definitions and system prompt text come first, so a switch that changes them makes each session that
resumes rebuild nearly all of its cache, once, at its next request. On Claude models that keep earlier thinking, a
change before a kept thinking block also [makes that block
unusable](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks), and from GPT-6.2 on,
OpenAI's API [drops earlier reasoning](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged) that follows
such a change.
Where you can, put nonurgent changes like these into one switch, at a time when fewer sessions are likely to resume
with warm caches: a session whose cache has expired (at most an hour on Anthropic) rebuilds it anyway.

A switch that leaves the requests as they were (tools, system prompt text, and how earlier messages are sent) costs
much less. In one Claude Opus restart with unchanged tools and system text, five recently active sessions read back
everything they had cached; two older ones rebuilt most of their history, as expiry predicts. No other provider was in
that comparison. An MCP server that is not ready when a session's first request is built can leave its tools out of
that request ([MCP boot wait](../../README.md#mcp-boot-wait)).

A live edit to an agent's own prompt can have the same cost as a switch that changes system prompt text. Edits to
`AGENTS.md` files and to skill descriptions do not: they reach existing sessions as a note appended to the
conversation, not as new leading instructions.

## The database

OpenCode keeps one database file. A newer build can change its tables (a migration), and an older build should not
open it afterwards. Before it starts any build, the launcher compares the `migration` table in `data/acf.db` with the
migration files in that build's slot, read from disk.

- When they match, the build starts and the database is left as it is. Such builds switch both ways.
- A build that would migrate the database is refused before anything stops, unless you run
  `acf-update apply --migrate`.
- A database with migrations the build does not know is refused. Starting old code on a newer database is what this
  check prevents.

`apply --migrate` is one way. Before anything stops, the launcher names the migrations and says that `acf-rollback`
cannot return to the build you have afterwards. **The launcher makes no copy of the database and does not restore one.**
If you want a way back, make a copy first: close every ACF window and run `acf-update stop`, and go on only if it exits
0 and prints no `Still open` and no `Could not check` line. Copy the launcher home's `data` folder, starting nothing of
this home (no `acf`, no ACF window, no other program using its folders) until the copy is made, and then apply.
After the migration, `acf-rollback` refuses before it stops anything, naming the migration and the build it cannot
return to. It keeps refusing after you put a copy back, because it goes by the migration the launcher recorded, not by
the database. To return to the build you had, with your copy: once the migrating update has completed (`acf-update
status` shows the migrating build as current and no interrupted update), and while the release that was current when
you made the copy is still in your clone:

1. Close every ACF window and run `acf-update stop`. Go on only if it exits 0 and prints no `Still open` and no
   `Could not check` line, and start nothing of this home until step 3 is done.
2. Move the home's `data` folder aside, keeping it, and put your copy in its place as `data`.
3. Run `acf-update prepare <release>` with that release. Go on only if it succeeds and prints `Database: this build
   opens it as it is`; then run plain `acf-update apply`, without `--migrate`. If `prepare` refuses, or says the
   release would migrate the database, do not apply: `apply` switches to whichever build was prepared last. A release
   that would migrate the copy is not the one the copy was made with; a refusal says what it refused.

What was written to `data` after you made the copy, sessions included, is not in the restored home; the folder you
moved aside still holds it. Until you apply, `acf` refuses to start the newer build on the copy, because that would
migrate it again; after you apply, `acf-rollback` cannot return to the newer build for the same reason, as `prepare`
says.

If the new build migrates the database and then fails to start, the build you had cannot open it: ACF stays stopped,
and the way on is a build that carries those migrations: `apply --migrate` again retries the same build, or prepare a
corrected one first (see _Interrupted switches_).

Going back to an older build runs it on your current configuration; settings only the newer build knows are not
applied. A rollback does not undo files changed on disk or actions taken through tools or providers.

## Configuration and the ISC console

`acf-update status`, and `install` when it finishes, print:

- the configuration folder, `config/opencode` in the home, with the configuration files already there, or where to save
  [acf/config/opencode.example.jsonc](../../acf/config/opencode.example.jsonc) as `opencode.jsonc`;
- the path of `isc.jsonc` in the same folder, the settings file of ACF's ISC plugin (not your OpenCode configuration);
- the value to set as `launcher` under that file's `console` key, so the ISC console's "Open in new window" opens a
  session through the launcher. It is a list of arguments that runs Bun directly, so no shell reads the folder name.

The console offers _Open in new window_ only on Windows. A window it opens this way runs the current build as `acf`
does, and is an ordinary TUI window: like any window, it waits through a busy service or a service restart and
reconnects (see the README's [A busy service is waited for](../../README.md#a-busy-service-is-waited-for)). A build
switch is different: the launcher never closes or reopens windows itself, and `acf-update apply` and `acf-rollback` wait
for this home's open windows, including these, to close, listing the ones still open (windows started outside the
launcher are not seen; see _Limits_).

The launcher never writes `isc.jsonc` or your OpenCode configuration.

Right after the service starts, or the first time it serves the folder you run the command in, `acf plugin list` can
show an incomplete list or `No plugins found`, because it does not wait for that folder's plugins to finish loading; if
you expected a plugin, wait and run it again.

Each OpenCode process the launcher starts that runs a build also gets that build's bundled skills, the `acf/skills`
folder of its slot, as one inline configuration document in `OPENCODE_CONFIG_CONTENT`; `status` prints the folder. The
launcher's own stops get none. OpenCode adds these skills to the ones your configuration lists. A skill name resolves
once, from the source that loads last: the launcher's document loads after your global and project configuration
(managed settings load later still), so for a skill of the same name the bundled copy is normally the one used; a
configuration that itself names the slot's folder keeps that entry's earlier place. After a switch the service starts
with the new build's copy. An `OPENCODE_CONFIG_CONTENT` you set yourself must be a JSON object whose `skills`, if
present, is an array of strings; it is kept, with the launcher's entry added to its `skills`. Anything else refuses
before anything changes, including JSONC and a document with OpenCode's `{env:...}` or `{file:...}` references, which
the launcher cannot carry through the document it rewrites; put such settings in a configuration file. The launcher
checks your document the same way whether or not the build bundles skills; with one that bundles none, a document it
accepts passes on as written. Saved service settings may not set the variable, and a home whose path contains `{env:` or
`{file:` is refused. The document applies when the service starts; an `acf` command does not reconfigure a service
already running. Programs started from a shell inside ACF, an agent's included, inherit the whole document, so an
OpenCode run from there sees the same skills and settings; keep secrets out of it. Interlink's test homes start without
it. To turn the bundled Interlink skill off, deny it in your configuration: with
`"permission": { "skill": { "sub-instance-interlink": "deny" } }` in effect, agents' skill guidance leaves it out and
the skill tool refuses it by name, whichever configuration supplied it; an agent's or session's own rule can allow it
again. It still appears in the skill list (`/api/skill`), and a deny does not withdraw a skill an agent has already
loaded.

## Limits

- One layout: the launcher home. ACF data in OpenCode's default folders is not used or moved. Setting `OPENCODE_CONFIG`
  or the folder variables yourself is not supported; every OpenCode process the launcher starts clears them and uses
  the home's folders. The service's saved `env` setting must not move them either: if it does, the launcher names the
  setting, and you remove it from `config/opencode/service-local.json` in the home while ACF is stopped.
- The launcher manages only a service that listens on this computer (`127.0.0.1`, `localhost` or `::1`). With another
  `hostname` saved in `config/opencode/service-local.json`, `install` and switches refuse before they change anything;
  `acf` still runs, and OpenCode's own service commands (`acf service ...`) manage such a service.
- OpenCode's temporary folder is not in the home: it is `opencode` in the system temporary folder (`acf debug paths`
  shows it), shared by every OpenCode and ACF home started with the same temporary folder, and ACF points agent shells'
  `TEMP`, `TMP` and `TMPDIR` at it. On a Linux computer shared with other accounts, `/tmp/opencode` belongs to whichever
  account creates it first: another account could then read or change files agents put there, or keep yours from
  writing there. On such a computer, start ACF with `TMPDIR` set to a folder only you can use; the launcher passes it
  on.
- Windows that were not started through the launcher, including the desktop app, are not seen. A service they start is
  not this home's, so a switch holds and says why; close them first.
- Through `acf.cmd`, folder names containing `%`, `^`, `&`, `!` or `"` are not supported, because `cmd` reads those
  characters before the launcher sees them. Use the Bun command the launcher's `.cmd` files contain instead, with
  `ACF_CALLER_CWD` set to the folder as they set it; without it, OpenCode's commands work on your user folder. Where the
  home or Bun's folder is outside your user folder, its whole path must use plain characters: printable ASCII (English
  letters, digits, spaces and punctuation) other than `%`, `^`, `&`, `!` and `"`. Inside your user folder only the part
  below it must, because the `.cmd` files reach your user folder through `%USERPROFILE%`. `install` refuses a path that
  does not.
- The launcher carries only the `preload` setting of a build's `packages/cli/bunfig.toml` into the folder you start
  `acf` from, and ignores its `[test]` and `[install]` sections, which do not affect a run; a build whose file sets
  anything else is refused, at `prepare` and at `acf`, with the setting named.
- `acf` starts OpenCode without `--cwd`, so a service an `acf` window starts gets the launcher's Bun settings from
  OpenCode itself, which passes them on from v2.2.5-acf.1. `prepare` refuses an older build, since its test start fails.
  Installing this launcher over a home whose builds are older does not check them; set that home up fresh instead.
- Moving or deleting your clone breaks the slots, which are its worktrees. After a move,
  `git -C <clone> worktree repair` mends Git's links and `acf` runs again, but `prepare` still looks for the clone where
  it was: move the clone back, or, with ACF stopped, also set `clone` in `launcher/launcher.json` in the home to the
  clone's new path.
- `acf-update stop` runs OpenCode's own stop for the service it identifies, which needs the home's folders to be
  usable. If one is not (for example, a folder replaced by a file), repair the folder. End a process yourself only
  when `acf-update status` identifies it as this home's service ("Service: process N, slot a, ..."); a process number
  in a held or unidentified message does not say whose the process is.
- When it reads the database, SQLite can leave its side files (`acf.db-wal`, `acf.db-shm`) beside it; this changes
  nothing in the database.
- The launcher implements Windows and Linux process discovery. It was tested on Windows 10 (22H2) and on Ubuntu 24.04
  under WSL 2, with Bun 1.4.4; Linux outside WSL has not been tested. It does not implement macOS process discovery, so
  it refuses to run on macOS.

## Removing the launcher

1. Close every ACF window (a window can start the service again), and let any switch in progress finish.
2. Stop ACF: `acf-update stop`.
3. Check with `acf-update status` that it says "Service: not running" and no interrupted switch. If it says anything
   else, resolve that first; do not copy or delete while something may still write to the database.
4. The launcher home holds ACF's database and configuration: copy what you want to keep, and check the copy.
5. Delete the home and, in your clone, run `git worktree prune` so Git forgets the slots. `prune` also forgets any other
   worktree of the clone whose folder is missing, such as one on a drive that is not connected: connect such drives
   first. If you added the home to your `PATH`, remove that entry.

Use the steps above, not OpenCode's own `acf uninstall`, to remove the launcher. Run through the launcher, `acf uninstall`
finds no OpenCode installation to remove (it says it could not detect the installation method), so it removes no
package and leaves any other OpenCode on the computer alone. If you go on, it tries to close the persistent terminals
and stop the services registered in this home, then clears this home's `cache/opencode` folder. It leaves the launcher,
its builds, the database and the configuration in place.

## Tests

From `acf/launcher`, with the clone's packages installed (`bun install --frozen-lockfile` at the root):

```bash
bun test                # unit tests, then process tests that run fake builds with real Git, SQLite and processes
bun test/mutants.ts     # breaks each safety rule in a copy and checks that its test then fails
```

The process tests start and stop real processes and take several minutes on Windows. Set `ACF_LAUNCHER_TEST_ROOT` to
choose where their temporary folders go; they are removed when the tests end unless `ACF_LAUNCHER_KEEP=1` is set.
