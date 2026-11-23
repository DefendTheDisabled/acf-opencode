# Troubleshooting

What some messages from the background service and in OpenCode's main log mean, and where the TUI keeps its saved tabs
and OpenCode its logs. The commands use `acf`, as the launcher installs it or the [first-run guide](first-run.md)
defines it.

- **"The background service (PID n) has not answered for 180 s and was left running"**: the service did not answer its
  health checks. It may be busy or stuck; the message does not say which. Wait and try again. If it stays stuck, run
  `acf service restart`. Restart tries to close the service's persistent terminals and interrupts every session using
  the service, so check with anyone else using it first; it refuses if it cannot confirm which process holds the
  service's address.
- **"The background service registration … exists but could not be read"**: when the background service starts, it
  writes a registration file in OpenCode's state folder, which `acf debug paths state` prints: `service-local.json` for
  a source run, `service.json` for a release build. The file holds the service's address, process ID, password and
  version, and windows and commands read it to find the service; the message names it. The service writes the file in
  one step, by renaming a finished copy into place, so a file that can't be read points to a disk fault or a hand edit.
  While that file can't be read, normal startup and stop refuse to act on the service it names. `acf service status`
  can't tell you whether one is running: it reads the same file and reports `stopped`. Close every window and command
  that uses this state folder and make sure nothing is starting the service. Then look in your system's process list,
  with command lines shown (on Windows, Task Manager's Details tab), for an OpenCode or Bun process whose command line
  has both `serve` and `--service`; they are usually together, but other options can come between them. If you run more
  than one OpenCode installation, such a process may belong to another one. A service that can't read its own
  registration shuts itself down; it checks about every five seconds, and stopping can take longer. If you can't confirm
  that the service for this state folder has exited, leave the file alone; once it has, delete only the named file and
  try again.
- **Session tabs:** the TUI saves them in `tabs.json` under `<channel>/tui` in OpenCode's state folder, described above
  (the channel is `local` for a source run). If `tabs.json` can't be read at startup, the TUI shows a usable
  last-good copy if there is one, otherwise an empty layout, and doesn't save over the file. Before each save it tries
  to keep the previous layout as `tabs.last-good.json` beside it; that copy may be missing, unusable or older than your
  latest tabs. To restore it, close every TUI window that uses this state folder and check that `tabs.last-good.json`
  opens as valid JSON and holds the tabs you want. If it doesn't, leave `tabs.json` as it is; if it does, move the
  current `tabs.json` aside and copy `tabs.last-good.json` to `tabs.json`.
- **Logs:** `acf debug paths log` prints the log folder. A service started by the CLI or its TUI appends its error
  output to `service-output.log` there, if it can open the file; it can contain plugins' raw error text, so treat it as
  private. "event loop delayed" warnings are in the main log, `opencode-local.log` for a source run (`opencode.log` for
  a release build), with labels of the work that was recorded as running. The labels are not redacted, so read the log
  before sharing it.
- **"sqlite lock wait" in the main log**: another process held the database's write lock, and Core waited for it, up to
  30 seconds, instead of freezing; past that the write fails. A Bun script that exits with a `bun:sqlite` connection to
  the database still open checkpoints the database on exit, holding the write lock for about a second, even with a
  read-only connection. To read the database while ACF runs, use Python's `sqlite3` with `mode=ro`, or finalize every
  statement and call `close(true)` before the script exits.
