# CP-ocp-073 C4, CP-int-016 C2/C3. Internal, literal-argument invocation AFTER TS root/build/marker preflight.
# Windows Terminal applies profile environment overrides even with inheritance. Sanitize AFTER WT, BEFORE the first Bun import.
# Every executable, root and PATH entry arrives as a literal parameter copied from the viewer's recorded launch description:
# nothing here is searched for, defaulted or derived from this (WT-supplied) environment, and no credential is accepted or set.
# The PATH list is '|'-separated because Windows Terminal reads ';' as a command separator and no Windows path can contain '|'.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Ledger,
  [Parameter(Mandatory)][string]$Dependency,
  [Parameter(Mandatory)][string]$PersistentRoot,
  [Parameter(Mandatory)][string]$DisposableRoot,
  [Parameter(Mandatory)][string]$ControlRoot,
  [Parameter(Mandatory)][string]$ScratchRoot,
  [Parameter(Mandatory)][string]$Bun,
  [Parameter(Mandatory)][string]$BunConfig,
  [Parameter(Mandatory)][string]$PathList,
  [string]$TestRoot
)
$ErrorActionPreference = 'Stop'
# Shape only, no filesystem reads: every path is fully qualified. TS owns existence, ownership and the process proof.
$qualified = '\A[A-Za-z]:\\'
foreach ($value in @($Ledger, $PersistentRoot, $DisposableRoot, $ControlRoot, $ScratchRoot, $Bun, $BunConfig)) {
  if ($value -notmatch $qualified) { throw "attach-watch: a path parameter is not fully qualified: $value" }
}
$path = $PathList.Split('|')
foreach ($entry in $path) {
  if ($entry -notmatch $qualified) { throw "attach-watch: a PATH entry is not fully qualified: $entry" }
}
foreach ($key in @([Environment]::GetEnvironmentVariables().Keys)) {
  if ($key -notmatch '\A(?:SystemRoot|SystemDrive|WINDIR|COMSPEC|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramW6432|USERNAME|USERDOMAIN|COMPUTERNAME|SESSIONNAME|PSModulePath|TERM|COLORTERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|LANG|LC_ALL|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PROCESSOR_IDENTIFIER)\z') {
    [Environment]::SetEnvironmentVariable($key, $null, 'Process')
  }
}
$roots = @{
  HOME = $DisposableRoot; USERPROFILE = $DisposableRoot; APPDATA = $DisposableRoot; ProgramData = $DisposableRoot; OPENCODE_TEST_HOME = $DisposableRoot
  XDG_CONFIG_HOME = "$PersistentRoot\config"; XDG_STATE_HOME = "$PersistentRoot\state"; OPENCODE_CONFIG_DIR = "$PersistentRoot\config\opencode"
  XDG_CACHE_HOME = "$DisposableRoot\cache"; XDG_DATA_HOME = "$DisposableRoot\share"; LOCALAPPDATA = "$DisposableRoot\local"
  TEMP = "$DisposableRoot\tmp"; TMP = "$DisposableRoot\tmp"; TMPDIR = "$DisposableRoot\tmp"; OPENCODE_DB = "$DisposableRoot\share\unused-client.db"
  BUN_INSTALL = "$DisposableRoot\bun"; BUN_INSTALL_CACHE_DIR = "$DisposableRoot\cache\bun"; BUN_RUNTIME_TRANSPILER_CACHE_PATH = "$DisposableRoot\cache\bun-transpiler"
  OPENCODE_INTERLINK_V2_STATE_ROOT = $ControlRoot; OPENCODE_INTERLINK_V2_SCRATCH_ROOT = $ScratchRoot
  PATH = $path -join ';'
}
if ($TestRoot) { $roots.OPENCODE_INTERLINK_V2_TEST_MODE = '1'; $roots.OPENCODE_INTERLINK_V2_TEST_ROOT = $TestRoot }
foreach ($key in $roots.Keys) { [Environment]::SetEnvironmentVariable($key, $roots[$key], 'Process') }
$runner = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\watch.ts'))
# One '--config=' token: Bun 1.4.x given '--config <file>' runs that file as the entry and exits 0 without running the runner.
& $Bun "--config=$BunConfig" --no-env-file --no-install $runner --ledger $Ledger --dependency $Dependency
exit $LASTEXITCODE
