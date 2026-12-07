# Troubleshooting

What some messages from `bun install`, from the background service and in OpenCode's main log mean, and where the TUI
keeps its saved tabs and OpenCode its logs. The commands use `acf`, as the launcher installs it or the [first-run
guide](first-run.md) defines it.

- **`warn: patches/… no longer applies` from `bun install`**: `bun install` warns that four patches don't apply. This is
  inherited from upstream OpenCode v2.4.3, whose `package.json` lists the same patches and whose `bun.lock` resolves
  these packages the same way: three of the patched packages, `@standard-community/standard-openapi`, `@ai-sdk/mistral`
  and `@ai-sdk/google`, aren't installed (`… is no longer installed`), and `gcp-metadata` resolves to 8.1.4, newer than
  its 8.1.2 patch (`gcp-metadata is now 8.1.4`). Nothing ACF relies on is affected. The `gcp-metadata` patch only kept a
  warning quiet: outside Google Cloud, the Google Vertex AI provider's credential lookup, through `google-auth-library`,
  may log one extra `MetadataLookupWarning`.
- **"The background service (PID n) has not answered for 180 s and was left running"**: the service did not answer its
  health checks. It may be busy or stuck; the message does not say which. The service runs its JavaScript on one thread,
  its event loop, and while one piece of work holds that thread it answers no one, health checks included. Wait and try
  again. If it stays stuck, run `acf service restart`. Restart stops the service, which ends its persistent terminals,
  and interrupts every session using the service, so check with anyone else using it first; it refuses if it cannot
  confirm which process holds the service's address.
- **"The background service registration … exists but could not be read"**: when the background service starts, it
  writes a registration file in OpenCode's state folder, which `acf debug paths state` prints. The file is
  `service-local.json` when OpenCode runs from source, as the launcher and the first-run guide run it, and
  `service-acf.json` for a compiled ACF release build. It holds the service's address, process ID, password and version,
  and windows and commands read it to find the service; it holds a password, so don't share it. The message names the
  file. A running service writes the file by renaming a finished copy into place, so readers do not see a file it has
  half written (OpenCode's one-time copy of a registration from an older file name writes directly); the message means
  the file exists but reading it failed for a reason other than its absence (a permission problem or a disk fault, for
  example) or its contents are not a usable registration (after a hand edit, for example, or when its address is not an
  `http:` or `https:` URL). While that file can't be read, starting the service waits without starting a replacement and
  then fails with this message, a service started directly with `serve --service` fails with it at once, before it binds
  its address, and `acf service stop` fails with it without signalling any process. `acf service status` can't tell you
  whether one is running: it reads the same file and reports `stopped`. Close every window and command that uses this
  state folder and make sure nothing is starting the service. Then look in your system's process list, with command
  lines shown (on Windows, Task Manager's Details tab), for an OpenCode or Bun process whose command line has both
  `serve` and `--service`; they are usually together, but other options can come between them. Such a process may belong
  to another installation, or to another home of the same installation, which looks alike: if one is running and you
  cannot tell which state folder it uses, treat it as this folder's service. A service that can't read its own
  registration shuts itself down; it checks about every five seconds, and stopping can take longer. If you can't confirm
  that the service for this state folder has exited, leave the file alone; once it has, delete only the named file and
  try again.
- **Session tabs:** the TUI saves them in `tabs.json` under `<channel>/tui` in OpenCode's state folder, described above
  (the channel is `local` when OpenCode runs from source and `acf` for a compiled ACF release build). If `tabs.json`
  can't be read at startup, the TUI shows a usable last-good copy if there is one, otherwise an empty layout, and
  doesn't save over the file. Before each save it tries to keep the previous layout as `tabs.last-good.json` beside it;
  that copy may be missing, unusable or older than your latest tabs. To restore it, close every TUI window that uses
  this state folder and check that `tabs.last-good.json` holds the tabs you want in the form the TUI reads: a JSON
  object with a `global` object holding a `tabs` list and a `cwd` object holding one such object per folder, each tab an
  object with a string `sessionID` (and a string `title`, if any). A copy the TUI wrote has this form unless it was
  edited since; the TUI does not use a `tabs.json` without it, and does not write over it. If it doesn't, leave
  `tabs.json` as it is; if it does, move the current `tabs.json` aside and copy `tabs.last-good.json` to `tabs.json`.
- **Logs:** `acf debug paths log` prints the log folder. A service started by the CLI or its TUI appends its error
  output to `service-output.log` there, if it can open the file; it can contain plugins' raw error text, so treat it as
  private. "event loop delayed" warnings are in the main log, `opencode-local.log` for a source run (`opencode.log` for
  a release build), with labels of the work that was recorded as running. The labels are not redacted, so read the log
  before sharing it.
- **"sqlite lock wait" in the main log**: another database connection held the write lock, and Core waited for it,
  retrying for up to 30 seconds in total, instead of freezing; past that the statement fails. Only waits of a second or
  more are logged. A Bun script that exits with a `bun:sqlite` connection to the database still open checkpoints the
  database on exit, holding the write lock for about a second, even with a read-only connection. To read the database
  while ACF runs, use Python's `sqlite3` with `mode=ro`, or finalize every statement and call `close(true)` before the
  script exits.
