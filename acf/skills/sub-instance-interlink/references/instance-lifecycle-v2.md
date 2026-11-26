# Instance lifecycle — OpenCode v2

This reference owns the v2 mechanics for the home client, owned scratch homes, viewers and diagnosing a quiet session. `SKILL.md`'s **Permanent trust boundary**, **Who may stop it** (scratch homes) and the evidence limits under **Diagnosing a quiet session** govern them. `$IL2` is the absolute path to `oc-interlink-v2.ts` in this skill's directory, and `$ILCFG` is the adjacent `bunfig.toml`; it never falls back to v1, and a command pointed at a v1 endpoint refuses before any mutation.

## Source and Bun for local launches

Install the dependencies in the source tree you want to run. For `serve`, self-starting `task`, and `watch`, use Bun within the checkout's declared compatible range (`^<version>` in SemVer). The version is in `package.json` under `packageManager`. A stable declaration does not admit prerelease or canary version strings. An accepted Bun newer than the release-tested version prints one note on stderr; it does not prevent launch. The runner must match the actual Bun executable and version in the launch record.

`serve`, self-starting `task` and `watch` launch only source from the tree containing their driver. `--package-dir`, if supplied, must name that tree's `packages/cli`. A launch receipt names the driver and `source.state`: `clean` with its Git commit, `dirty` with a SHA-256 digest of tracked changes and untracked files in the scanned launch paths, or `no-git` with a content digest for those paths and no commit identity. `no-git` includes an unavailable Git executable. If Git sampling times out, the receipt says `dirty`, `digest: "unavailable"` and why; it does not claim a clean tree. Candidate-file hashing has a 64 MiB total budget. A digest marked `partial` did not cover every file's contents. Neither limit blocks a new launch just because its snapshot is incomplete. A digest is sampled evidence, not a freeze of loading or dependency contents. Release qualification uses a confirmed clean checkout. Run later generation or viewer commands with the exact creating driver; another tree is not a substitute.

On Linux, use native Bun (not a Windows executable via interop) and `ss` from `iproute2` on `PATH` for owned lifecycle. A source install needs the usual CA certificates for package downloads. `rg` is optional: when found, its directory is included in the child `PATH`. Without it, grep and glob fail in a fresh scratch home, which cannot download ripgrep. Node.js and Git are needed for the shipped tests, not for launching already-installed source.

## Selecting the service

| Selector | Reaches | Plane |
|---|---|---|
| none | Your own home: one native registration under `opencode` in `XDG_STATE_HOME` (default `$HOME/.local/state`). It must authenticate and list your `OPENCODE_SESSION_ID` as running. With no clear match, name the home with `--service-file`. | home client |
| `--service-file F` | The home whose native registration is F | home client; owned scratch if F is an owned home's registration |
| `--home H` | An Interlink-owned scratch home | owned scratch; the only selector lifecycle commands accept |
| `--port P` | Diagnostics only (`status`, `agents`, `sessions`, `info`, `read`, `inspect`); reads `OPENCODE_PASSWORD`, then `OPENCODE_SERVER_PASSWORD` | no writes |

The plane follows the service the selector resolves to, not how it was spelled. For an external home, the folders above the native registration may be links or junctions; the registration file itself cannot be a link to another file. The client keeps the selected pathname in its receipts. A tracked viewer reuses a home's adjacent settings only on a direct, exact-case registration and settings path; an alias has private settings and cannot retarget a pending viewer. If either spelling identifies a marked scratch home, use its original canonical registration instead. The endpoint must be a loopback HTTP origin (`localhost`, `[::1]`, or an IPv4 address in `127/8`) with no credentials in the URL; HTTP redirects refuse. Discovery is read-only: a missing registration refuses with "this home's service is not running"; a registered service that does not answer refuses with "no answer from this home's service at <address>", and the service may be busy or restarting, so try again in a minute. Interlink never starts one. The own-home check fails for a v1 caller, a background command that runs after its turn settled, or a session-environment snapshot from another home; the refusal asks for `--service-file`. A presence check would not do: an imported copy of the database holds the same session IDs.

## Home client

A home Interlink does not own (your usual home or a separately started test home). One service runs every session of every project there, so there is nothing to find and no owner to choose.

- **No generation, ledger or process checks.** A restarted service is the same authority over the same database. Old `--instance`/`--generation` handles are ignored with a note on stderr. Every receipt carries `serviceFile`, `nativeID`, the session and message IDs and ready `collectCommand`/`checkCommand` lines.
- **Addressing.** Session commands take `--session` alone; the server finds the session's project. A given `--directory` only checks it, and a mismatch refuses: Interlink never moves a session. `task --directory D` and `create --directory D` make a new root session in D.
- **Creation.** The session ID and intended selection go to stderr before the POST. A lost answer is retried with the same session ID (creation is idempotent). No prompt is posted until `--agent`, `--model` and `--fast` read back as intended.

### Separate signed-in first-run home

Use a second launcher home for a real provider account, never an Interlink-owned scratch home. Start in a clean terminal shell, not an OpenCode agent shell: do not inherit another home's service selection, configuration overrides or provider credentials. Choose a new absolute `ACF_HOME` outside the source checkout and distinct from all other homes. Use a trusted project. If using ISC, set a separate absolute `root` in the new home's `config/opencode/isc.jsonc` before starting its service so it cannot join your real jobs. Do not copy a home, credentials, settings or database to make the test home.

From the source checkout, follow the [launcher install route](../../../../docs/acf/launcher.md#installing) with `--home` and `--fresh`. It starts a service on a separate local port with its own config, data, cache, state and database folders. In these examples replace the home path and set `Release`/`release` to the source checkout's release tag or commit:

```powershell
$env:ACF_HOME = 'C:\path\to\new-provider-test-home'
bun --no-env-file --no-install acf/launcher/launcher.ts install $Release --home $env:ACF_HOME --fresh
if ($LASTEXITCODE -ne 0) { throw 'The new home did not install; stop.' }
$Acf = Join-Path $env:ACF_HOME 'acf.cmd'
& $Acf debug paths
if ($LASTEXITCODE -ne 0) { throw 'The new home path check failed; stop.' }
& $Acf service status
if ($LASTEXITCODE -ne 0) { throw 'The new home service check failed; stop.' }
```

```bash
export ACF_HOME='/path/to/new-provider-test-home'
bun --no-env-file --no-install acf/launcher/launcher.ts install "$release" --home "$ACF_HOME" --fresh &&
"$ACF_HOME/acf" debug paths &&
"$ACF_HOME/acf" service status
```

Stop if install or either check fails, if **any** reported config/data/cache/state/database path is outside `ACF_HOME`, or if the service is not on its own port. Invoke the new home's wrapper by its full path throughout; a bare `acf` could select your usual home. Skip `acf auth login` and `acf models`.

In the reported config directory, merge `{ "terminal": { "title": false } }` into `cli.json` without replacing unrelated settings. From the trusted project in the same verified shell, set a visible title from `ACF_HOME` and open the new home's native TUI:

```powershell
$Host.UI.RawUI.WindowTitle = "ACF TEST HOME | $(Split-Path -Leaf $env:ACF_HOME)"
& $Acf
```

```bash
test_home="${ACF_HOME%/}"
printf '\033]0;ACF TEST HOME | %s\007' "${test_home##*/}"
"$ACF_HOME/acf"
```

If the title does not persist, set that exact tab label and suppress application title changes in the terminal. **If `ACF TEST HOME | <name>` is not visible and correct in the open TUI, stop before `/connect`.** Only the user signs in with `/connect` and chooses a model with `/models`, in that window. The title supplements the path and service checks; it cannot replace them. Do not use an Interlink-managed watch to sign in.

An agent working in that home uses `--service-file` with the original `service-local.json` under the **reported state directory** (`<home>/state/opencode`), not its contents or a copied file. After the walk, the user closes that home's TUI and runs `& $Acf service stop` (PowerShell) or `"$ACF_HOME/acf" service stop` (Bash). Do not retire it through Interlink.

### Sending

`send --session S` posts a message with `steer` (taken in at S's next step); `task --session S` posts new work with `queue` (it waits until S is idle). `--steer`/`--queue` override either. In order, Interlink:

1. reads S and refuses a **staged undo**: a new prompt (like compaction or an explicit commit) would make the user's undo permanent. Subagent completions and notices wait while it is staged. Clearing or finishing the undo is the user's. An undo staged between this read and the post is an accepted race;
2. samples whether S is running, and refuses a `queue` delivery that also passes `--agent`/`--model` to a busy S, because the switch would apply to its running work (`--steer` proceeds). Selection is not atomic with the prompt, so a session that turns busy after the sample is a disclosed race;
3. freezes the request `{id, text, delivery}` and its optional sender claim, applies any selection and reads it back;
4. prints `{"interlink":"before-effect", serviceFile, sessionId, messageId, delivery}` on stderr, so the IDs survive a client that dies mid-send while `--json` stdout stays one document;
5. posts. Only a transport failure (no answer, timeout, lost connection) is retried. Before each re-post it reads the inbox, then the exact message, then re-checks the undo; if the undo cannot be re-checked, it stops. At most 3 posts. An authentication failure, 409 or malformed answer stops at once.

The receipt separates what was asked from what was seen: `delivery` (requested), `targetBusy` (sampled before posting), `admission` and `observed` (pending with its own delivery, or delivered; never the original delivery of a delivered prompt), `payloadDiffers` (an earlier admission under that ID, or a plugin hook's rewrite) and `posts`. **`admission: "unknown"`** means nothing read shows whether the message landed: attempts ran out, a staged undo appeared after a post (`stopped`), or the service answered a post with an error (`cause`; the receipt rides the error). The process exits 1; with `--json`, stdout still carries one document, an error included. Its `next` says to run `checkCommand`, then resend the same text with `send --message-id M` only if M is neither pending nor delivered. Limit: the server keeps no record of a cancelled or undone prompt, so a same-ID resend re-admits one. Never resend under a new ID.

Input POSTs name the script route with `x-acf-client: interlink-cli`. `send` and `task` reuse the sender already resolved for the message's first line, including its unresolved form, not the free-text `--from` label: `x-acf-from` is its percent-encoded claim, bounded to 256 UTF-16 units without splitting a code point. A missing or unencodable claim is omitted; admission still proceeds. These are cooperative claims, not authenticated native senders. ISC wakes are sent by ISC itself; this client does not submit them.

### Collecting and checking

```powershell
bun "--config=$ILCFG" --no-env-file --no-install $IL2 collect --session $SID --message $MID --wait 600 --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 busy --session $SID --message $MID --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 where --session $SID --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 status --session $SID --json   # adds an attach command for S
```

- `collect` reads native rows; no client record exists. The result is the input's **one canonical own reply**, proven from native ordered rows: closure at an idle with no owed subagent or attached-command result, or at the next independent input after an eligible finished reply with neither debt outstanding. Independent input means a user row or a non-passive native Interlink input with neither continuation tie: an exact native task ID launched in this input's still-unabsorbed interval, or a taskless native message whose attempt-scoped frozen sender identity records this target as its direct parent. The parent tie requires consistent native sender/identity session IDs; it is a recorded relationship, not a sender name, session ID alone, display label, text or cooperative HTTP claim. Like a native child callback, that message is the target's own work even if the child predates this input or has since been deleted. It adds no child lookup or awaited debt. Returns and follow-ups tied by the exact task ID in a completed native launch receipt continue the interval. Native tasks add no awaited debt.
  A native notice can cover several inputs but name only its first task or message ID in metadata. While this input is unabsorbed, an unowned representative keeps collection `unknown` if its omitted group could include an own task; text and display labels cannot establish that scope. A completed ordinary-message receipt can prove that representative is a message and therefore that its group has no open task, but cannot create a continuation tie. Valid passive notices remain passive. Unknown native metadata, an explicitly malformed/conflicting parent identity, or a possibly relevant launch without a recorded task ID also keeps collection `unknown` and the dependency kept. Read the session and inspect its input metadata and task receipts; recollect with the same IDs only for a launch that can still settle, never resend.
  A running attached shell's exact receipt keeps collection pending across a top-level idle until its terminal shell notice and a later closing boundary; an ordinary unattached background command does not hold collection. A validated stored shell result is stop/evidence, not a wake: with no execution or runnable inbox input, it can close passively at the last idle, preserving an interrupted outcome without inventing an answer. Pending result debt is not proof a process is still running. An exact non-stored result already in the inbox is reported as admitted but not integrated; inspect the session's recovery or staged-undo state before continuing it. With no positive activity, unclosed collection is `unknown`. Recollection can observe a later continuation but cannot cause one: recovery/revert can leave a result unwoken, and exhausted delivery can leave no visible notice indefinitely. Never replay the input. `terminal-merged` means a later input absorbed this one; `terminal-detached` means the period ended without a canonical own integrated reply, with the actual outcome and delegation facts reported separately. After a service restart the same command reads the successor; native boot recovery may have continued interrupted work at least once, repeating its external effects.
  Notice metadata has no subtype: this uncertainty can also keep single-task notices unknown, not only failure groups, while an unowned representative could concern this input's own launch.
- `busy` reports `status` (`busy` while S is in the service's running list), `subtreeBusy` (distinct running sessions in S's subtree, including S itself when S is running; `null` if a parent walk fails or exceeds 32 reads), `idleSince` (the latest native idle row's time while S is idle), and for `--message M` a `messageState`: `pending` (a user or synthetic input in the inbox), `delivered`, or `acknowledged` with `acknowledgedBy` (the next assistant or idle row after M in stored order). 200 later passive rows end the scan with `witnessScanComplete: false`.
- `where` reports S's project, parent and root. `status` reports the service, the sessions running now and recent projects.
- A `--dependency` from an old receipt is accepted for one release: it is mapped read-only from the old record (a home's control-root record, or a scratch home's `work.json`): a turn to its session and message, a creation to its session, whose recorded directory and selection must read back. Without a record it is refused with the new recipe.

## Viewers

`task`: synchronous ⇒ viewer when available, `--async` ⇒ headless; explicit `--watch`/`--headless`, then `OPENCODE_INTERLINK_HEADLESS`, override. A plain synchronous task continues headless with one note when Windows Terminal is missing or on Linux. An explicit viewer request (`--watch`, `--terminal` for a task's selected viewer, or `watch`) refuses if its terminal is unavailable. Contradictory flags and invalid source, path, terminal or policy still refuse before any service, session or window effect; they do not become headless. Managed viewers, `watch`, `focus` and `repair-dependency` are Windows-only. A viewer uses `packages/cli` from the source tree containing this driver.

If Windows refuses to launch the Windows Terminal executable in its package folder, try its App Execution Alias: search Windows Settings for **App execution aliases**, make sure the alias is on, and put its directory ahead of the package folder on your shell's `PATH`.

```powershell
bun "--config=$ILCFG" --no-env-file --no-install $IL2 watch --session $SID --terminal wt --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 repair-dependency --ledger $LEDGER --dependency $WATCH_DEP --json
```

- The viewer is a native v2 TUI started as an explicit `--server URL --session SID` client in a new Windows Terminal tab; it never starts or ensures a server. A viewer of a home whose registration is `<home>\state\opencode\service-local.json` loads that home's own client settings (`<home>\config\opencode`: `cli.json`, keybinds, plugins, themes), as the home's windows do; a setting changed inside it saves there, as in any of its windows. A viewer of an owned scratch home or of any other registration, or with that folder missing or redirected, uses private settings. The receipt's `clientSettings` names the choice made at launch; the viewer applies the same rule again when it starts the client, seconds later. A viewer's settings saves use a lock separate from the home's windows: overlapping saves could lose a change or fail, while saves made one after another are unaffected. State stays private and cache, temp and data are disposable; nothing is copied from another home. A viewer is not started as a launcher window, so the console's **Open in new window** refuses there.
- The TUI shows permission prompts only when viewing a root session, so a viewer requested for a child opens its root; the receipt names `requestedSessionId`.
- **On a home** a viewer is only a client: it blocks nothing, and closing it stops nothing. Its local mark (control root `targets\<key>\work.json`, clients only) exists to clean its disposable root once its runner and client are proved dead. After a service restart, reopen the viewer.
- **On an owned scratch home** a viewer is still a dependency. Its mark is `pending` before launch, `lifecycle-ambiguous` once its runner is admitted, `active` only after the exact runner and native-child identities are acknowledged, and `released` when the client exits. It blocks retirement until it exits. A native reconnect to a successor is not re-attested (`currentAttachedGeneration: UNVERIFIED`).
- The launcher waits up to 15 seconds for Windows Terminal to return and then up to 60 seconds for the exact viewer acknowledgment. A timeout is not proof that the window failed; a slow runner may still attach and acknowledge. Check that exact mark and window before acting. Do not close a working window or start another as a retry.
- `repair-dependency` takes the receipt's exact `ledgerFile` and dependency. It releases a mark and removes that dependency's disposable root only after proving both runner and client dead. It works after the server is gone and is never a server action. A client released without acknowledgment has no identities to prove, so its disposable root stays.
- The native TUI's own commands (for example `/reload`) remain available in the window and need their own authority.

### Linux: operator-started native attach

This is an ordinary native client in the operator's existing terminal, not an Interlink-managed viewer: there is no automatic terminal launch, watch mark, acknowledgment or inferred retirement blocker. No `wt.exe` or Windows interop is used.

Ask `status` for the selected session's root `attachCommand`, then run that command in your own terminal with that service's native authentication environment if needed. For a separately selected service, use its **original** registration path from the receipt:

```bash
bun "--config=$ILCFG" --no-env-file --no-install "$IL2" status --session "$SID" --service-file "$SERVICE_FILE" --json
```

Omit `--service-file` only for the positively verified own-home route; for an owned scratch generation use its exact instance and generation handles when required. The command is an attach instruction, not a viewer acknowledgment. For a verified owned generation it carries three paths—the recorded control root and scratch parent, and the original `<home>/state`—so the console can check the service's registration against the PID it is actually connected to. They give no authority and do not rebind the viewer's own XDG roots. For an external service it clears inherited values and sets none. Keep passwords out of commands and receipts.

Copy the reported command into that isolated terminal after refreshing status. Its `--server` URL is attach-only: after a Stop, the window disconnects and does not start a replacement service. The native `--session` option can create a missing session on a still-running service, so stop if the existing session or target is uncertain. For an **isolated credential-free scratch home**, the example below prepares the native service's connection password only from its exact original registration (not a provider credential). For a user-owned home, use its native one-home shell with its existing authentication environment instead. Do not copy provider credentials or databases between homes, or read a user-owned home's auth record.

```bash
# Run in the operator's own terminal; SERVICE_FILE is the selected isolated test registration.
(
  set +x
  unset OPENCODE_PASSWORD OPENCODE_SERVER_PASSWORD
  [ -f "$SERVICE_FILE" ] && [ ! -L "$SERVICE_FILE" ] && [ "$(realpath -e -- "$SERVICE_FILE")" = "$SERVICE_FILE" ] || { printf '%s\n' 'Registration is missing or redirected; stop.' >&2; exit 1; }
  test_password="$(bun --no-env-file --no-install -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(r.password!==undefined && typeof r.password!=="string") process.exit(1); process.stdout.write(r.password ?? "")' "$SERVICE_FILE")" || exit 1
  if [ -n "$test_password" ]; then export OPENCODE_PASSWORD="$test_password"; fi
  unset test_password
  # Paste the exact attachCommand from the status receipt here, before the closing parenthesis.
)
```

For a service whose original registration has no password, do not invent one: leave both password variables unset. Keep the terminal private; do not include the registration contents, password or environment in receipts or shared output. The selected server can change between inspection and attach; a native attach is not a generation fence.

## Diagnosing a quiet session on v2

```powershell
bun "--config=$ILCFG" --no-env-file --no-install $IL2 inspect --session $SID --scan-messages 50
bun "--config=$ILCFG" --no-env-file --no-install $IL2 read --session $SID --since 120 --text-only --wait 300
```

`inspect` applies the SKILL.md table to native evidence. Positive activity is the process-local `/api/session/active` entry; retry facts come from assistant/compaction records; waiting-on-delegation needs an exact linked child that is currently active. It examines 1–200 semantic messages plus one disclosed coverage probe whose row is never examined, and reports coverage, truncation and probe errors.

`read` is a raw view, never collection or release proof. `--last 1..200` gives the newest rows in stored order; `--cursor` gives one native page as returned; `--since N` takes a zero-based **native** row index (including idle and synthetic rows) and returns at most 200 rows and `nextSince`. `--text-only` drops tool and reasoning parts. `--wait` waits for a native idle close; its timeout is a collection timeout, not a stall determination.

## Owned scratch homes

A scratch home is Interlink's isolated test home for testing changed builds. On Windows its parent defaults to `%SystemDrive%\ACF\interlink\scratch`, outside your profile; its base is `ACF\interlink`. `ACF` is an ordinary folder shared with other ACF components, which rely on it keeping the permissions it inherits: this first-setup recipe creates it if it is missing and never changes its permissions. It then creates the base and scratch parent on a local fixed drive with a protected ACL, owner and SYSTEM only. A plain `mkdir` at the drive root can inherit other users' access. Use a new base and scratch parent, not existing shared directories, and do not change another folder's permissions.

```powershell
function New-PrivateInterlinkDirectory([string]$Path) {
    $ErrorActionPreference = 'Stop'
    $parent = Split-Path -Parent $Path
    if ($Path -notmatch '^[A-Za-z]:[\\/]' -or (Test-Path -LiteralPath $Path) -or -not (Test-Path -LiteralPath $parent -PathType Container)) {
        throw 'Use a new absolute local folder under the existing destination.'
    }
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($owner)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in $owner, $system) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if ($PSVersionTable.PSEdition -eq 'Desktop') { [void][IO.Directory]::CreateDirectory($Path, $acl) }
    else { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path), $acl) }
}
$acf = Join-Path $env:SystemDrive 'ACF' # or 'D:\ACF' on a suitable local drive
if (-not (Test-Path -LiteralPath $acf)) { New-Item -ItemType Directory -Path $acf -ErrorAction Stop | Out-Null } # ordinary folder: inherited permissions
$item = Get-Item -LiteralPath $acf -Force -ErrorAction Stop
if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "$acf must be a real folder, not a link or junction" }
$base = Join-Path $acf 'interlink'
$root = Join-Path $base 'scratch'
New-PrivateInterlinkDirectory $base
New-PrivateInterlinkDirectory $root
$env:OPENCODE_INTERLINK_V2_SCRATCH_ROOT = $root
```

If neither path is permitted, use an assigned private local workspace outside your profile as the protected base; create a new private scratch parent there. The scratch parent must be **inside** a protected base, not directly under the drive root. For a previously prepared private base/parent set the variable without recreating it. The exact built-in Administrators SID is also permitted; no other allowed SID, wrong owner, shared or redirected folder is accepted. On Windows, Interlink checks that no folder on the path is a link or junction, but not who owns the folders above the base or what their permissions allow. If `ACF` keeps the permissions a new folder at the drive root inherits by default, any other local user can rename it while no Interlink file under it is open, and put a new `ACF\interlink` in its place: those permissions give Authenticated Users Modify, which includes deleting `ACF` itself, and the drive root lets them create folders. In a test on NTFS, Windows refused to rename a folder while a file below it was open, so a scratch service holding its database open is expected to block this; the moments before a command opens its files are not covered. A fresh privacy check refuses a replacement base owned by another account, so a swap makes Interlink refuse until `ACF` is restored or a new home is set up under another scratch root. On a machine with other local users, set `OPENCODE_INTERLINK_V2_SCRATCH_ROOT` to a scratch parent inside a private base directly under a drive root, such as `C:\ACF-interlink\scratch`, made with `New-PrivateInterlinkDirectory` above: if the drive root keeps Windows' default permissions, other users cannot rename that base. All these folder checks are a preflight for cooperating users, not protection against replacement while Interlink runs: a command trusts a folder it has already checked for the rest of its run. Prepare a new private directory rather than changing another folder's permissions. Do not elevate or move a live scratch home to pass preflight. Keep the Windows control root in its private profile default, or select a private directory you own; a Windows override's ACL is not verified by the control-root marker.

On Linux, use an unprivileged account. Scratch and control state and their records need a local POSIX filesystem with enforced private modes and exclusive file creation and rename. The type and filesystem probe must agree. Ext2/3/4, XFS, Btrfs, F2FS and tmpfs are accepted; the test platform was Ubuntu 24.04 on WSL2 with ext4. Windows/host shares, network and clustered filesystems, overlay, FUSE and ambiguous mount evidence do not prove that an earlier writer is gone. Use persistent local storage if you need records after reboot: tmpfs does not retain them. The default scratch parent is `/var/tmp/acf-<numeric uid>/interlink/scratch`; its base is `interlink`. First setup only, create the folder above the base if it is missing, then the base and scratch parent as new (stop if either already exists or creation fails):

```bash
level="/var/tmp/acf-$(id -u)"; base="$level/interlink"
{ [ -e "$level" ] || [ -L "$level" ] || mkdir -m 755 -- "$level"; } &&
  [ -d "$level" ] && [ ! -L "$level" ] && [ "$(stat -c %u -- "$level")" = "$(id -u)" ] &&
  mkdir -m 700 -- "$base" && mkdir -m 700 -- "$base/scratch" || printf '%s\n' 'Scratch setup refused or failed; stop.' >&2
```

Before use, check `stat -c '%n %u %a' "$level" "$base" "$base/scratch"` and `findmnt -n -o FSTYPE --target "$base/scratch"`. The base and scratch parent must be owned by your `id -u`, mode `700`, nonredirected and on eligible local storage. Interlink also checks every folder above the base, up to `/`, without changing any: whoever owns one, or can write it without the sticky bit, could rename or replace the base, and on Linux open files do not prevent a rename that permissions allow. Each must be owned by you or root, and sticky if group or others can write it, as `/var/tmp` is. The write check uses mode bits, not group membership: a non-sticky folder its group can write is refused even if you are the group's only member. If that folder is yours, its group can write it but others cannot, and no one else needs to write to it, `chmod g-w '<folder>'` fixes it, and the refusal gives that command; otherwise choose another scratch parent. If another user creates `/var/tmp/acf-<numeric uid>` first, the check refuses it. If this location is unavailable or might be cleaned before retirement, use an assigned workspace outside your profile. For example, when `/srv/acf/<your numeric uid>` is already assigned to you:

```bash
base="/srv/acf/$(id -u)/interlink"
mkdir -m 700 -- "$base" "$base/scratch" && export OPENCODE_INTERLINK_V2_SCRATCH_ROOT="$base/scratch"
```

Verify the base and scratch directory's ownership, `700` permissions, canonical paths and local filesystem, and that every folder above the base is yours or root's and, if group or others can write it, sticky, before use. For a previously verified private override set the variable without recreating it. Do not use root, adopt or `chmod` a shared directory, or relocate a live generation. Separately, on either OS, a refusal for outside configuration names the offending config or `.claude/skills` or `.agents/skills` path on the way to the scratch parent or project. Use a different private scratch parent or project whose ancestors do not load that outside source; other files under `.claude` or `.agents` are not themselves a conflict.

In that parent, create a fresh labeled child. Create its `test-root-owner.json` with `owner` or `owner_session`, `purpose`, `retention`, `credential_free: true` and its absolute, contained `database`. Before first `serve`, the home may contain that marker, its contained `config/opencode` setup and an empty, nonredirected `project/` directory. A populated or redirected project, existing data directories or a database refuse rather than being adopted. Put any disposable project files there after `serve`. Its native registration is `<home>/state/opencode/service-local.json`.

For example on Windows, after preparing the parent and before creating the fixture config:

```powershell
$Parent = if ($env:OPENCODE_INTERLINK_V2_SCRATCH_ROOT) { $env:OPENCODE_INTERLINK_V2_SCRATCH_ROOT } else { Join-Path $env:SystemDrive 'ACF\interlink\scratch' }
$HOME_ = Join-Path $Parent ('test-' + [guid]::NewGuid().ToString('N'))
$DB = Join-Path $HOME_ 'data\opencode.db'
New-Item -ItemType Directory -Path $HOME_ -ErrorAction Stop | Out-Null
$seed = @{ owner = [Environment]::UserName; purpose = 'credential-free Interlink test'; retention = 'until retired and reviewed'; credential_free = $true; database = $DB } | ConvertTo-Json -Compress
$file = [IO.File]::Open((Join-Path $HOME_ 'test-root-owner.json'), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
    $writer = [IO.StreamWriter]::new($file, [Text.UTF8Encoding]::new($false))
    try { $writer.Write($seed) } finally { $writer.Dispose() }
} finally { $file.Dispose() }
New-Item -ItemType Directory -Path (Join-Path $HOME_ 'config\opencode') -Force | Out-Null
```

On Linux, use the verified default parent or your explicitly set override. The fresh directory and marker must both be new:

```bash
parent="${OPENCODE_INTERLINK_V2_SCRATCH_ROOT:-/var/tmp/acf-$(id -u)/interlink/scratch}"
prepare_scratch() {
  HOME_="$(mktemp -d "$parent/test-XXXXXXXX")" || return 1
  DB="$HOME_/data/opencode.db"
  export HOME_ DB
  bun --no-env-file --no-install -e 'const fs=require("node:fs"), p=require("node:path"); fs.writeFileSync(p.join(process.env.HOME_,"test-root-owner.json"),JSON.stringify({owner:String(process.getuid()),purpose:"credential-free Interlink test",retention:"until retired and reviewed",credential_free:true,database:process.env.DB}),{flag:"wx",mode:0o600})' || return 1
  mkdir -p -- "$HOME_/config/opencode"
}
prepare_scratch || { unset HOME_ DB; printf '%s\n' 'Scratch preparation failed; stop.' >&2; }
```

A scratch home is credential-free and its service listens only on loopback. For a model turn without an account, use the included fixture or configure a compatible local model endpoint on loopback. The setup is not a network or code sandbox: trusted plugins, code and a local proxy can still make outbound requests. For account sign-in, use a [separate signed-in first-run home](#separate-signed-in-first-run-home) instead.

### Local fixture model

The fixture is explicitly started, listens only on `127.0.0.1`, and returns a fixed harmless reply; it has no credentials and does not log or echo prompts. It exits after `--exit-after` seconds (1–1800, default 900). Prepare a **new**, private, nonredirected run folder outside the scratch home on a filesystem supporting hard links. On Windows use the same protected owner/SYSTEM ACL as the scratch parent; on Linux use `0700`. The folder must contain `owner.json` with `purpose: "interlink-loopback-model"` and either Windows `owner` (the account name) or Linux `owner_uid` (the numeric UID of the folder and marker owner). The fixture does not create or adopt the folder or overwrite its port file.

Set `$Bun` to the absolute path of a compatible Bun executable, `$IL2` and `$ILCFG` as above, and `$RunBase` to an existing private local folder outside the scratch home. The following creates the run folder and its marker without replacing an existing one:

```powershell
$RunRoot = Join-Path $RunBase ('interlink-fixture-' + [guid]::NewGuid().ToString('N'))
New-PrivateInterlinkDirectory $RunRoot
$marker = @{ owner = [Environment]::UserName; purpose = 'interlink-loopback-model' } | ConvertTo-Json -Compress
$file = [IO.File]::Open((Join-Path $RunRoot 'owner.json'), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
    $writer = [IO.StreamWriter]::new($file, [Text.UTF8Encoding]::new($false))
    try { $writer.Write($marker) } finally { $writer.Dispose() }
} finally { $file.Dispose() }
$PortFile = Join-Path $RunRoot 'port.json'
$Fixture = Join-Path (Split-Path -Parent $IL2) 'v2\test\loopback-model.ts'
```

Keep this shell open: a PowerShell job does not outlive its independent parent shell. Start the fixture as this shell's job, retain `$FixtureJob`, and wait at most 15 seconds for its **new** file:

```powershell
$FixtureJob = Start-Job -ArgumentList $Bun, $ILCFG, $Fixture, $PortFile -ScriptBlock {
    param($Bun, $ILCFG, $Fixture, $PortFile)
    & $Bun "--config=$ILCFG" --no-env-file --no-install $Fixture --port-file $PortFile --exit-after 900
}
$until = [DateTime]::UtcNow.AddSeconds(15)
while (-not (Test-Path -LiteralPath $PortFile) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 100 }
if (-not (Test-Path -LiteralPath $PortFile)) { throw 'Fixture did not publish its port file' }
$portInfo = Get-Content -LiteralPath $PortFile -Raw | ConvertFrom-Json
if (($portInfo.port -isnot [int] -and $portInfo.port -isnot [long]) -or $portInfo.port -lt 1 -or $portInfo.port -gt 65535 -or ($portInfo.pid -isnot [int] -and $portInfo.pid -isnot [long]) -or $portInfo.pid -lt 1) { throw 'Invalid fixture port file' }
```

Missing or invalid JSON is a stop before `serve`, not a reason to guess a port. In the fresh marked scratch home's own `config/opencode/opencode.jsonc`, put the following, replacing `<port>` with `$portInfo.port`:

```json
{
  "providers": {
    "scratch-fixture": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:<port>/v1" },
      "models": { "echo": {} }
    }
  }
}
```

After the authorized `serve` → create disposable project → `task --headless --model scratch-fixture/echo` → `collect` → authorized `retire-instance` sequence, stop only the fixture job you started (`Stop-Job $FixtureJob` while its original shell and handle remain), or let its time limit expire. Never use the printed PID or port to stop anything. A ready scratch service without a model has not completed a turn. Provider resolution and a native collected turn need their own qualification.

On Linux, set `RUN_BASE` to an existing private local folder outside the scratch home, and `ACF_SRC` to the source checkout. In a dedicated terminal, create a new marked run folder and explicitly start the fixture in the foreground:

```bash
umask 077
IL2="$ACF_SRC/acf/skills/sub-instance-interlink/oc-interlink-v2.ts"
ILCFG="$(dirname "$IL2")/bunfig.toml"
run_loopback_fixture() {
  RUN_ROOT="$(mktemp -d "$RUN_BASE/interlink-fixture-XXXXXXXX")" || return 1
  export RUN_ROOT
  bun --no-env-file --no-install -e 'const fs=require("node:fs"),p=require("node:path"); fs.writeFileSync(p.join(process.env.RUN_ROOT,"owner.json"),JSON.stringify({owner_uid:process.getuid(),purpose:"interlink-loopback-model"}),{flag:"wx",mode:0o600})' || return 1
  PORT_FILE="$RUN_ROOT/port.json"
  FIXTURE="$(dirname "$IL2")/v2/test/loopback-model.ts"
  printf 'Port file: %s\n' "$PORT_FILE"
  bun "--config=$ILCFG" --no-env-file --no-install "$FIXTURE" --port-file "$PORT_FILE" --exit-after 900
}
run_loopback_fixture
```

In the test shell, set `PORT_FILE` to the printed path. Wait at most 15 seconds for it; missing or invalid JSON is a stop before `serve`. This reads only the validated port, never the PID as a stop handle:

```bash
for _ in $(seq 1 150); do [ -f "$PORT_FILE" ] && break; sleep 0.1; done
if PORT="$(bun --no-env-file --no-install -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(!Number.isInteger(r.port)||r.port<1||r.port>65535||!Number.isInteger(r.pid)||r.pid<1) process.exit(1); console.log(r.port)' "$PORT_FILE")"; then
  printf 'Fixture port: %s\n' "$PORT"
else
  unset PORT
  printf '%s\n' 'Invalid or missing fixture port file; stop before serve.' >&2
fi
```

If validation fails, stop the walk; do not guess a port. Use the same JSON provider configuration above with `$PORT` in place of `<port>`. To stop the fixture early, use Ctrl-C in the dedicated terminal that started it; otherwise let its bounded lifetime expire. Never stop it by PID or port.

Sending, collecting and checking work as on any home (above): the same commands, receipts, guards and retry rules. A scratch home adds:
- **An exact generation.** An operation on an existing generation through `--home` or `--service-file` needs `--instance`/`--generation` from the `serve` receipt or `instance-address`; the own-home default uses the current generation. Receipts and their recipes carry both.
- **Checks around every request.** Process, listener and registration checks when connecting; the registration and the generation's state before and after each request. Once retirement has begun or a successor has replaced the generation, a request that checks refuses, and a collect stops with the cause: rediscover with `instance-address`, then collect by session and message. A post already under way when retirement begins can still land: its receipt says `admission: "unknown"` with the cause when the change is seen as the post returns, or `accepted` with `observed: "unreadable"` when it is seen only afterwards.
- **No work records.** A reply nobody collected stays in the home's database: serve the home again to collect it. An input still pending after that needs `send --message-id M` with the same text to wake it. A collect's `instanceId`, `generation` and `nativeID` name the service that observed the work, not necessarily the one that admitted it; keep the send receipt if that matters.

```powershell
bun "--config=$ILCFG" --no-env-file --no-install $IL2 serve --home $HOME_ --db $DB --port auto --json
# After serve, create the disposable project inside the home and take I, G and OWNER from the receipt.
$DIR = Join-Path $HOME_ 'project'
New-Item -ItemType Directory -Path $DIR -ErrorAction Stop | Out-Null
bun "--config=$ILCFG" --no-env-file --no-install $IL2 task --home $HOME_ --instance $I --generation $G --directory $DIR --headless --model scratch-fixture/echo --wait 600 '…'
bun "--config=$ILCFG" --no-env-file --no-install $IL2 collect --home $HOME_ --instance $I --generation $G --session $SID --message $MID --wait 600 --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 serve --home $HOME_ --db $DB --directory $DIR --watch --json   # service + new session + viewer
bun "--config=$ILCFG" --no-env-file --no-install $IL2 retire-instance --home $HOME_ --instance $I --generation $G --owner $OWNER
bun "--config=$ILCFG" --no-env-file --no-install $IL2 retire-instance --home $HOME_ --instance $I --generation $G --reason 'user-approved: …' --accept $DEP --accept-active $KEY --accept-incomplete $DIR
bun "--config=$ILCFG" --no-env-file --no-install $IL2 recover-instance --home $HOME_ --instance $I --generation $G --json
bun "--config=$ILCFG" --no-env-file --no-install $IL2 handoff --home $HOME_ --instance $I --generation $G --owner $OWNER
```

For a Linux headless walk, the corresponding commands are (use the exact receipt values for `I`, `G`, `OWNER`, `SID` and `MID`, and the creating checkout's `IL2`/`ILCFG`):

```bash
bun "--config=$ILCFG" --no-env-file --no-install "$IL2" serve --home "$HOME_" --db "$DB" --port auto --json
mkdir -- "$HOME_/project"
DIR="$HOME_/project"
bun "--config=$ILCFG" --no-env-file --no-install "$IL2" task --home "$HOME_" --instance "$I" --generation "$G" --directory "$DIR" --headless --model scratch-fixture/echo --wait 600 '…'
bun "--config=$ILCFG" --no-env-file --no-install "$IL2" collect --home "$HOME_" --instance "$I" --generation "$G" --session "$SID" --message "$MID" --wait 600 --json
bun "--config=$ILCFG" --no-env-file --no-install "$IL2" retire-instance --home "$HOME_" --instance "$I" --generation "$G" --owner "$OWNER"
```

The creating `serve`/self-start `task` receipt carries the only creator handle, in `owner`; reuse returns `owner: null`. Auto ports are 28920–28959. On Windows, `launch-instance` is the scratch alias of `serve --watch`; it returns once the viewer is acknowledged.

- **Start.** Under the home lock every previously recorded server process must be positively dead (native boot recovery assumes dead prior owners). Then a port is reserved and a runner spawns the native `serve --service` with a constructed environment whose database and XDG roots lie inside the home. Readiness binds the child's PID/start/command lineage, sole listener, authenticated info and matching registration. Native ready is not boot-recovery settlement.
- **Startup timeout.** Missing or unknown evidence before the deadline waits. On Windows only, a still-starting child with no bound native ID may be cancelled at the deadline via the runner's own spawn handle; a bound but not-ready generation is left for explicit retirement. On Linux keep unresolved startup evidence until exact exit; do not signal a PID or use a force fallback. If a runner dies before binding, its child can survive unregistered; never kill by PID or name.
- **Retire.** Authority and exact acceptance follow **Who may stop it**. The in-use report lists open viewers, sessions running now and unknown states; it does not list sent work.
  - When preparing to stop a Linux service, close **other** attached clients. The requesting window may stay only when the user confirms Stop from it and the console verifies it is the only attached client. Without that check, close all clients before separately authorized retirement; a missing watch mark does not prove none is attached.
  - A retirement that removed its own registration but cannot prove exit keeps `stopping`, and `retire-instance` cannot reconnect without that registration. Once the child exits, `recover-instance` releases it; until then it needs the user's exact-process decision, never a port or name kill.
  - Interlink shuts persistent PTYs, re-verifies, removes only the unchanged native registration and waits for graceful exit, busy and unknown reports included, never the interrupt API. On Windows only, after 30 seconds it may terminate exact, individually revalidated, creation-time-checked processes, never `taskkill /T`. On Linux there is no force fallback: an unproved exit stays held for its owner; recovery requires positive death and empty-listener proof.
  - Incomplete proof keeps `stopping`; unfinished work may resume at the next start.
- **Recover.** Any agent may release a generation whose recorded processes are all positively dead and whose port is empty; it kills nothing.
  - Linux can prove an exact local generation from an earlier kernel boot dead without comparing or signaling its old PIDs. `serve` can start a successor only after checking the old registration and its port, and the new port must be empty. `recover-instance` settles the old records without starting anything; authorized `retire-instance` settles the dead generation without contacting or stopping a process. Unknown registration or a nonempty/unknown recovery port stays held. A different PID or network namespace on the same boot is not death evidence. Use the original namespace if still available, or prepare a separate home. Restarting just a WSL distro may not restart its kernel. The user decides on a WSL or host restart; agents prepare a separate home rather than restarting it to clear a record.
- **Handoff** marks the generation permanently shared; stopping it then takes `--reason`.

## Records

| Record | Location |
|---|---|
| Scratch home: generations and viewer marks | `<home>\interlink-v2\servers.json` (home lock) |
| Scratch home: lifecycle audit | `<home>\interlink-v2\lifecycle-audit.jsonl` (an older client's `work.json` is only read, for `--dependency`) |
| Home viewers: local cleanup marks | `<control root>\targets\<registration-path key>\work.json` |
| Viewer state, and settings where the home's own are not used (retained) | `<control root>\clients\<key>\` |
| Viewer disposable roots (cache/temp/data) | `<work folder>\acf-interlink-v2\<key>\<dependency>\`, chosen when the watch is created and recorded with it; with no captured work folder: `<recorded control root>/viewer-disposable/<key>/<dependency>` |
| Port reservations | `<control root>\ports\` |

The control root can be set with `OPENCODE_INTERLINK_V2_STATE_ROOT`. On Windows it defaults to `%LOCALAPPDATA%/ACF/Interlink/v2/control`; on Linux to `$HOME/.local/state/acf/interlink/v2/control`. It is never derived from caller XDG and it holds no password. On Windows the default follows the `LOCALAPPDATA` variable. Interlink starts a scratch home's runner and service with `OPENCODE_INTERLINK_V2_STATE_ROOT` and `OPENCODE_INTERLINK_V2_SCRATCH_ROOT` set to the roots recorded for that home, so commands run inside the home use those, not the `<home>\local` folder its `LOCALAPPDATA` names. No record is kept for sent work on any home, scratch homes included: its own rows are the record.

At watch creation, the caller's `OPENCODE_WORK_DIR` takes precedence; otherwise the authenticated service's ordered, normalized `GET /api/config` documents for the watched session's location supply top-level `work_dir`, with Core's last-defining-document rule. Core translates deprecated file aliases before this reply; the client does not read a raw `experimental.work_dir` alias. That read may load a cold location; an HTTP failure or the client's ordinary timeout refuses the watch before publication. A service-process variable is not returned by this route: a no-variable caller follows config, so homes that set a separate service-process variable must keep their sources consistent. The selected work folder must be absolute, canonical and separate from the canonical OS temporary folder in both directions. A missing or rejected value uses the recorded control root's disposable area with no `workDir` field; an unreadable or malformed config response is not evidence that the key is absent. No live-tree config file is substituted for the service's selected config. The runner, lineage check and exact-exit repair use only the mark's optional `workDir`; absence means this mark stays under its recorded control root, even when a caller's variable later changes. The variable is not forwarded to the viewer. `<work folder>\acf-interlink-v2\owner.json` holds these roots for Interlink's exact-exit repair, never an age sweep.

The `workDir` field is compatible only with a tolerant reader: older closed-key readers refuse the whole ledger, including released new-form marks. Every reader of a ledger must be tolerant before new-form marks are written; rolling back the writer does not remove the field, and an older reader is safe only once no record carries it. The public client's recorded launch description and control namespace differ from the daily client's; neither client adopts the other's records. Do not migrate or prune records to bypass a reader refusal. The exact top-level marker text is a cross-version contract: malformed, truncated, unexpected or unmarked roots remain held for owner resolution, not automatic normalization or adoption.

## Shipped tests

Run the shipped tests from `acf/skills/sub-instance-interlink` in the installed source checkout, not from the fork root. Use a compatible Bun as above and Node.js on `PATH` for test children; for release qualification, record the test runner's actual Bun version. Set `OPENCODE_INTERLINK_V2_TEST_ROOT` to a new absolute private fixture folder **outside the user profile**, with no Core project config on its ancestors. On Linux one test runs the production privacy check on a fixture under it, so `OPENCODE_INTERLINK_V2_TEST_ROOT` and every folder above it must also meet the rule for the folders above a scratch base: owned by you or root, and sticky if group or others can write it. That test checks this first and reports a failure as a test precondition. Use a short path in a private workspace you own (for example a sibling of `scratch` in the private base prepared above); do not use a profile-local `%TEMP%`. The isolation test must detect only config it plants itself, not inherited user or project settings. Place `test-root-owner.json` there with your `owner_session`, `purpose` and `retention`, and set `OPENCODE_INTERLINK_V2_TEST_OWNER` to the same `owner_session`. The suites create isolated child roots; do not set test mode globally or target a real home. Run the five `oc-interlink-v2*.test.ts` suites, `watch-window.test.ts` and the tests under `v2/test/` with `bun --config=./bunfig.toml --no-env-file --no-install test`. Run suites serially in a shared test process (the default), not with `--concurrent`. For the strict check use `bun check --no-script -p ./tsconfig.interlink.json`, as the fork's packages do for their standalone profiles. No global `tsc` is needed.
