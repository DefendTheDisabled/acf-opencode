# CP-ocp-083 tests only: constructed child environment; never starts OpenCode.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Install','Test','Typecheck','Format','Mutate')][string]$Action,
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]+$')][string]$Label,
  [string[]]$TestArgument = @()
)
$ErrorActionPreference = 'Stop'
$worktree = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if ((git -C $worktree branch --show-current) -cne 'agent/cp-ocp-083-tests') { throw 'Wrong test worktree' }
$binary = 'C:\Users\Sean\AppData\Local\Temp\opencode\bunx-1996244086-bun@1.3.14\node_modules\@oven\bun-windows-x64-baseline\bin\bun.exe'
if ((& $binary --version) -cne '1.3.14') { throw 'Wrong Bun version' }
$root = Join-Path $worktree "tmp\cp083\$Label"
if (Test-Path -LiteralPath $root) { throw 'Run label already exists' }
if (-not (Test-Path -LiteralPath $worktree -PathType Container)) { throw 'Missing worktree parent' }
foreach ($name in @('home','appdata','local','config','data','cache','state','temp','trace')) {
  [void][System.IO.Directory]::CreateDirectory((Join-Path $root $name))
}
$environment = [ordered]@{
  SystemRoot='C:\Windows'; WINDIR='C:\Windows'; COMSPEC='C:\Windows\System32\cmd.exe'; PATHEXT='.COM;.EXE;.BAT;.CMD'
  PATH="$(Split-Path -Parent $binary);C:\Program Files\Git\cmd;C:\Program Files\Git\usr\bin;C:\Program Files\Git\bin;C:\Program Files\PowerShell\7;C:\Program Files\nodejs;C:\Windows\System32;C:\Windows"
  HOME="$root\home"; USERPROFILE="$root\home"; OPENCODE_TEST_HOME="$root\home"
  APPDATA="$root\appdata"; LOCALAPPDATA="$root\local"
  XDG_CONFIG_HOME="$root\config"; XDG_DATA_HOME="$root\data"; XDG_CACHE_HOME="$root\cache"; XDG_STATE_HOME="$root\state"
  OPENCODE_DB="$root\opencode.db"; TEMP="$root\temp"; TMP="$root\temp"; TMPDIR="$root\temp"; OPENCODE_TEST_TMPDIR="$root\temp"
  TRACK_E_OUT="$root\trace"; BUN_RUNTIME_TRANSPILER_CACHE_PATH='0'
  BUN_INSTALL_CACHE_DIR='C:\ai-work\testing\runtime\bun-cache'; BUN_INSTALL="$root\bun-home"
  CP083_EVIDENCE=$root; CP083_MUTATE=$(if ($Action -eq 'Mutate') { '1' } else { '0' })
}
$cwd = if ($Action -in @('Install','Format')) { $worktree } else { Join-Path $worktree 'packages\core' }
$arguments = @(switch ($Action) {
  'Install' { @('install','--no-env-file','--backend=copyfile','--frozen-lockfile','--ignore-scripts','--filter','opencode','--filter','@opencode/core','--filter','@opencode/tui','--filter','@opencode/client') }
  'Test' { @('run','--no-env-file',"$worktree\packages\core\script\test.ts",'--no-env-file') + $TestArgument }
  'Typecheck' { @('run','--no-env-file','typecheck:tsc') }
  'Mutate' { @('run','--no-env-file',"$worktree\packages\core\test\cp083-mutants.ts") + $TestArgument }
  'Format' { @('run','--no-env-file',"$worktree\node_modules\prettier\bin\prettier.cjs",'--write') + $TestArgument }
})
$start = [System.Diagnostics.ProcessStartInfo]::new()
$start.FileName=$binary; $start.WorkingDirectory=$cwd; $start.UseShellExecute=$false
$start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
$start.Environment.Clear()
foreach ($item in $environment.GetEnumerator()) { $start.Environment[$item.Key]=$item.Value }
foreach ($argument in $arguments) { $start.ArgumentList.Add($argument) }
$owner = @{ session_id='ses_e85bc8f5dffeFmORD2sSbAQS7z'; purpose='CP-ocp-083 discriminator tests'; credentials='none'; retention='owned test output; retain through handoff' }
[System.IO.File]::WriteAllText("$root\test-root-owner.json", ($owner | ConvertTo-Json))
[System.IO.File]::WriteAllText("$root\invocation.json", (@{ head=(git -C $worktree rev-parse HEAD); arguments=$arguments; environment=$environment; cwd=$cwd } | ConvertTo-Json -Depth 5))
$child=[System.Diagnostics.Process]::Start($start)
$stdout=$child.StandardOutput.ReadToEndAsync(); $stderr=$child.StandardError.ReadToEndAsync()
"Owned test child PID=$($child.Id); $Action/$Label"
$child.WaitForExit()
$out=$stdout.GetAwaiter().GetResult(); $err=$stderr.GetAwaiter().GetResult()
[System.IO.File]::WriteAllText("$root\stdout.txt", $out)
[System.IO.File]::WriteAllText("$root\stderr.txt", $err)
[System.IO.File]::WriteAllText("$root\result.json", (@{ pid=$child.Id; exit=$child.ExitCode } | ConvertTo-Json))
$out; $err
"Evidence: $root"
exit $child.ExitCode
