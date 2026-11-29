# First run: keep ACF separate

The README's first run uses the [launcher](launcher.md), which sets up these folders for you and adds update and
rollback. This guide is the manual way: it runs ACF straight from your clone, with no launcher.

Running from source uses OpenCode's `local` channel. That gives it its own database file (`opencode-local.db`) and
its own background-service registration, but it still uses OpenCode's usual config, data, state and cache folders,
where another OpenCode installation may keep its settings, plugins and sign-ins. For a first try, give ACF folders,
a database and a service port of its own, in this order: `auth login` and `models` start the background service,
which keeps the settings of the shell that started it until it stops.

These steps assume you have the source and its packages, as the [README](../../README.md) describes.
The registration command saves the checkout's absolute `acf/skills` directory in the new home's `skills` list.
It does not start a service or overwrite an existing home. The bundled `/sub-instance-interlink` skill loads
on demand whether or not native Interlink tools are enabled.

## Linux (bash)

From the folder you cloned:

```bash
export ACF_SRC="$PWD"                   # this repository
export ACF_HOME="$HOME/acf-oc-home"     # a new, empty folder for ACF's settings and data
unset OPENCODE_CONFIG OPENCODE_CONFIG_DIR OPENCODE_CONFIG_CONTENT   # settings another OpenCode may have left
export XDG_CONFIG_HOME="$ACF_HOME/config" XDG_DATA_HOME="$ACF_HOME/data"
export XDG_STATE_HOME="$ACF_HOME/state" XDG_CACHE_HOME="$ACF_HOME/cache"
export OPENCODE_DB="$ACF_HOME/data/acf.db"
acf() {
  local preload
  preload="$(bun --config="$ACF_SRC/bunfig.toml" --no-env-file -e "process.stdout.write(Bun.resolveSync('@opentui/solid/preload', process.env.ACF_SRC + '/packages/cli'))")" || return
  bun --config="$ACF_SRC/bunfig.toml" --preload "$preload" --no-env-file --no-install "$ACF_SRC/packages/cli/src/index.ts" "$@"
}

bun --no-env-file --no-install "$ACF_SRC/acf/skills/register.ts" # stop if registration fails
acf debug paths              # stop here unless the config, data, state, cache and db lines are under $ACF_HOME
acf service set port 28911   # any free port, so ACF's service never meets another OpenCode's
acf service status           # should say "stopped"
acf auth login               # connect a model provider (starts ACF's service)
acf models                   # list the models it can use
acf ~/path/to/project        # or acf . in the project folder
acf service stop             # stop ACF's service when you are done
```

## Windows (PowerShell)

From the folder you cloned:

```powershell
$env:ACF_SRC = (Get-Location).Path      # this repository
$env:ACF_HOME = "$HOME\acf-oc-home"     # a new, empty folder for ACF's settings and data
Remove-Item Env:OPENCODE_CONFIG, Env:OPENCODE_CONFIG_DIR, Env:OPENCODE_CONFIG_CONTENT -ErrorAction SilentlyContinue
$env:XDG_CONFIG_HOME = "$env:ACF_HOME\config"; $env:XDG_DATA_HOME = "$env:ACF_HOME\data"
$env:XDG_STATE_HOME = "$env:ACF_HOME\state"; $env:XDG_CACHE_HOME = "$env:ACF_HOME\cache"
$env:OPENCODE_DB = "$env:ACF_HOME\data\acf.db"
function acf {
  $preload = bun "--config=$env:ACF_SRC\bunfig.toml" --no-env-file -e "process.stdout.write(Bun.resolveSync('@opentui/solid/preload', process.env.ACF_SRC + '/packages/cli'))"
  if ($LASTEXITCODE) { return }
  bun "--config=$env:ACF_SRC\bunfig.toml" --preload $preload --no-env-file --no-install "$env:ACF_SRC\packages\cli\src\index.ts" @args
}

bun --no-env-file --no-install "$env:ACF_SRC\acf\skills\register.ts" # stop if registration fails
acf debug paths              # stop here unless the config, data, state, cache and db lines are under $env:ACF_HOME
acf service set port 28911   # any free port, so ACF's service never meets another OpenCode's
acf service status           # should say "stopped"
acf auth login               # connect a model provider (starts ACF's service)
acf models                   # list the models it can use
acf C:\path\to\project       # or acf . in the project folder
acf service stop             # stop ACF's service when you are done
```

## Notes

For an existing ACF home, add the checkout's absolute `acf/skills` directory to `skills` in its `opencode.json`
or `opencode.jsonc` instead of rerunning registration. Keep that list when merging other configuration, and
update it if you move the checkout. This is skill discovery, not a change to native Interlink permissions.

`acf` runs OpenCode in the folder you are in, so `acf models`, `acf run` and a relative project path work on that
folder.

On Linux, `acf service stop` (and `restart`) need `lsof`: OpenCode uses it to confirm which process listens on the
service's port, and without it refuses to stop the service. Do not use `acf upgrade` or its other name, `acf update`:
from a clone it can install or update a separate copy of upstream OpenCode, but does not update ACF. To update, check
out a newer release in your clone and install its packages, with ACF's service stopped.

To add ACF's plugins to this home, follow each plugin's README and put its `plugins` entry in this home's
`opencode.jsonc`, the file the registration step above created in the config folder that `acf debug paths` prints, while
ACF's service is stopped (`acf service stop`); the next `acf` command that needs the service starts it with the plugin.
Installed this way, ISC (InterSession Coordination, ACF's plugin for sessions that coordinate their work) also gives
this home's terminal-interface windows its coordination console, on Windows and Linux. ISC's
[README](https://github.com/DefendTheDisabled/intersession-coordination#install-on-acf-opencode) covers its setup, where
the console appears and how to leave it out of a window.

The Bun flags matter: `--config` makes Bun use this repository's settings rather than a project's `bunfig.toml`,
`--preload` loads the terminal interface's Solid support (the function looks it up in the checkout each time), and
`--no-env-file` and `--no-install` stop it from loading a project's `.env` file or installing packages. They do not stop
OpenCode from reading `opencode.json`, `opencode.jsonc` or `.opencode` folders in the project and the folders above it,
so start in a project you trust. To check without the background service, add `--standalone`, which runs a private
server for that one command; Interlink needs the background service.
