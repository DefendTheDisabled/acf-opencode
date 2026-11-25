# Fixed Interlink host adapter. Input is JSON on stdin, never interpolated script or arguments.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function UInt($value, [long]$min, [long]$max) {
    if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt $min -or $value -gt $max) { throw 'Invalid integer' }
    return [long]$value
}
function Incarnation($pidValue) {
    $processId = UInt $pidValue 1 4294967295
    Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
}
function Birth($process) {
    if ($null -eq $process.CreationDate) { throw 'No creation stamp' }
    return ([DateTimeOffset]$process.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()
}
function Row($rowValue) {
    $foundId = UInt $rowValue.pid 1 4294967295
    $parentId = UInt $rowValue.parentPid 0 4294967295
    if ($rowValue.birth -isnot [string] -or $rowValue.birth -cnotmatch '^[1-9][0-9]{0,18}$') { throw 'Invalid birth' }
    return @{pid=$foundId; parentPid=$parentId; birth=$rowValue.birth}
}
function RealDirectory($folder) {
    if ($folder -isnot [string] -or $folder -cnotmatch '^[A-Za-z]:\\' -or $folder -match '[\x00-\x1f*?<>|"/]' -or
        $folder.Substring(2).Contains(':')) { throw 'Invalid private directory path' }
    $root = [IO.Path]::GetPathRoot($folder)
    $drive = [IO.DriveInfo]::new($root)
    # Fixed alone includes filesystems such as FAT which do not enforce persistent ACLs.
    if ($root -cnotmatch '^[A-Za-z]:\\$' -or $drive.DriveType -ne [IO.DriveType]::Fixed -or
        @('NTFS', 'ReFS') -notcontains $drive.DriveFormat -or
        [IO.Path]::GetFullPath($folder) -ine $folder) { throw 'Not a canonical local fixed drive' }
    $current = $root
    $parts = @($folder.Substring($root.Length).Split('\'))
    if ($parts.Count -eq 0 -or @($parts | Where-Object { -not $_ -or $_ -eq '.' -or $_ -eq '..' -or $_ -match '[. ]$' }).Count -ne 0) {
        throw 'Invalid directory components'
    }
    # Get-Item must identify every component itself; do not knowingly follow any reparse point.
    foreach ($part in @('') + $parts) {
        if ($part) { $current = [IO.Path]::Combine($current, $part) }
        $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Not a real filesystem directory'
        }
    }
}
function DirectoryAcl($folder, $protectedRoot, $user, $system, $administrators) {
    # Inspect the raw DACL, not localized names or a filtered list of familiar groups.
    if ($protectedRoot -isnot [bool]) { throw 'Invalid private directory path' }
    RealDirectory $folder
    $security = Get-Acl -LiteralPath $folder -ErrorAction Stop
    if ($security -isnot [Security.AccessControl.DirectorySecurity]) { throw 'Directory ACL unavailable' }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(), 0)
    $flags = $descriptor.ControlFlags
    if ($null -eq $descriptor.Owner -or -not $descriptor.Owner.Equals($user) -or
        -not ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -or
        ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclUntrusted) -or
        ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInheritRequired) -or
        $null -eq $descriptor.DiscretionaryAcl -or ($protectedRoot -and
        (-not ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -or -not $security.AreAccessRulesProtected))) {
        throw 'Owner or DACL protection not proved'
    }
    $otherSid = $null
    foreach ($ace in $descriptor.DiscretionaryAcl) {
        if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
            ($protectedRoot -and $ace.IsInherited) -or
            ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -and
             $ace.AceType -ne [Security.AccessControl.AceType]::AccessDenied) -or
            (([int]$ace.AceFlags -band 0xe0) -ne 0) -or
            $null -eq $ace.SecurityIdentifier) { throw 'Unexpected DACL entry' }
        # Local Administrators can already take ownership; permit that exact built-in SID, not another group or owner.
        if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed -and
            -not $ace.SecurityIdentifier.Equals($user) -and -not $ace.SecurityIdentifier.Equals($system) -and
            -not $ace.SecurityIdentifier.Equals($administrators)) {
            $otherSid = $ace.SecurityIdentifier.Value
        }
    }
    return $otherSid
}
# The folder above a private base is not private and is never changed here. Report its owner and raw DACL entries;
# the caller decides who could rename or replace the base inside it.
function BaseAncestorFacts($folder, $user) {
    RealDirectory $folder
    $security = Get-Acl -LiteralPath $folder -ErrorAction Stop
    if ($security -isnot [Security.AccessControl.DirectorySecurity]) { throw 'Directory ACL unavailable' }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(), 0)
    $flags = $descriptor.ControlFlags
    if ($null -eq $descriptor.Owner -or -not ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -or
        ($flags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclUntrusted) -or $null -eq $descriptor.DiscretionaryAcl) {
        throw 'Owner or DACL not proved'
    }
    $aces = @(foreach ($ace in $descriptor.DiscretionaryAcl) {
        if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or $null -eq $ace.SecurityIdentifier -or
            ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -and
             $ace.AceType -ne [Security.AccessControl.AceType]::AccessDenied)) { throw 'Unexpected DACL entry' }
        @{sid=$ace.SecurityIdentifier.Value; allow=($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed);
          mask=[long]$ace.AccessMask; flags=[int]$ace.AceFlags}
    })
    return @{user=$user.Value; owner=$descriptor.Owner.Value; aces=$aces}
}

try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    switch -CaseSensitive ($request.operation) {
        'policy' { $result = @{ok=$true} }
        'drive' {
            if ($request.root -isnot [string] -or $request.root -cnotmatch '^[A-Za-z]:\\$') { throw 'Invalid drive root' }
            $result = @{local=([System.IO.DriveInfo]::new($request.root).DriveType -eq 'Fixed')}
        }
        'acl' {
            if ($request.folders -isnot [Array] -or $request.folders.Count -lt 1 -or $request.folders.Count -gt 4 -or
                @($request.folders | Where-Object { $_.ancestor -eq $true }).Count -gt 1 -or
                @($request.folders | Where-Object { $_.ancestor -ne $true }).Count -gt 3) {
                throw 'Expected one to four folder checks, at most one of them a base ancestor'
            }
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            try { $user = $identity.User } finally { $identity.Dispose() }
            if ($null -eq $user) { throw 'Caller SID unavailable' }
            $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
            $administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
            $result = @{checked=0}
            $ancestor = $null
            foreach ($directory in $request.folders) {
                $index = $result.checked
                if ($directory.ancestor -is [bool] -and $directory.ancestor) {
                    try { $ancestor = BaseAncestorFacts $directory.folder $user } catch { $result = @{refused=$index}; break }
                    $result.checked++
                    continue
                }
                try {
                    $otherSid = DirectoryAcl $directory.folder $directory.protectedRoot $user $system $administrators
                } catch { $result = @{refused=$index}; break }
                if ($otherSid) { $result = @{refused=$index; otherSid=$otherSid}; break }
                $result.checked++
            }
            # Facts already sampled are returned even when a later folder is refused, so the caller reports the outer one first.
            if ($null -ne $ancestor) { $result.ancestor = $ancestor }
        }
        'process' {
            $found = Incarnation $request.pid
            $result = if ($null -eq $found) { @{present=$false} } else {
                @{present=$true; pid=[long]$found.ProcessId; parentPid=[long]$found.ParentProcessId; processStartedAtMs=(Birth $found);
                  executable=[string]$found.ExecutablePath; commandLine=[string]$found.CommandLine}
            }
        }
        'listeners' {
            $port = UInt $request.port 1 65535
            # One TCP table surface, both families. Empty successful query is distinct from CIM refusal.
            $rows = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort=$port AND State=2" -ErrorAction Stop)
            $pids = @(foreach ($row in $rows) {
                $address = $null
                if ($row.LocalPort -ne $port -or $row.State -ne 2 -or -not [Net.IPAddress]::TryParse([string]$row.LocalAddress, [ref]$address)) { throw 'Incomplete listener row' }
                UInt ([long]$row.OwningProcess) 1 4294967295
            })
            $result = @{pids=@($pids | Sort-Object -Unique)}
        }
        'snapshot' {
            $result = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | ForEach-Object {
                $stamp = if ($null -eq $_.CreationDate) { $null } else { $_.CreationDate.ToUniversalTime().Ticks.ToString() }
                @{pid=[long]$_.ProcessId; parentPid=[long]$_.ParentProcessId; birth=$stamp}
            })
        }
        'terminate' {
            # Exact owned fallback only. Re-check the whole request before a stop; do not walk new tree edges here.
            $root = Row $request.root
            $child = $request.child
            $stamp = UInt $child.processStartedAtMs 1 9007199254740991
            if ((UInt $child.pid 1 4294967295) -ne $root.pid -or (UInt $child.parentPid 1 4294967295) -ne $root.parentPid -or
                $child.executable -isnot [string] -or -not [IO.Path]::IsPathRooted($child.executable) -or
                $child.commandLine -isnot [string] -or -not $child.commandLine) { throw 'Invalid root identity' }
            $rows = @($root)
            if ($null -ne $request.descendants) { $rows += @($request.descendants | ForEach-Object { Row $_ }) }
            $seen = @{}
            foreach ($row in $rows) {
                if ($row.pid -eq $PID -or $seen.ContainsKey($row.pid) -or ($row.pid -ne $root.pid -and
                    (-not $seen.ContainsKey($row.parentPid) -or [long]$row.birth -le [long]$seen[$row.parentPid]))) { throw 'Invalid lineage' }
                $seen[$row.pid] = $row.birth
            }
            $result = @{rootKilled=$false; descendantsTerminated=0; skippedUnverified=(UInt $request.skipped 0 4294967295); vanished=0}
            foreach ($row in $rows) {
                $isRoot = $row.pid -eq $root.pid
                if (-not $isRoot -and -not $result.rootKilled) { $result.skippedUnverified++; continue }
                try {
                    $found = Incarnation $row.pid
                    if ($null -eq $found) { $result.vanished++; continue }
                    if ($null -eq $found.CreationDate -or $found.CreationDate.ToUniversalTime().Ticks.ToString() -cne $row.birth -or
                        $found.ParentProcessId -ne $row.parentPid -or ($isRoot -and ((Birth $found) -ne $stamp -or
                        $found.ExecutablePath -ine $child.executable -or $found.CommandLine -cne $child.commandLine))) {
                        $result.skippedUnverified++; continue
                    }
                    # Last-sample-to-stop PID race is residual, as in the daily adapter. No taskkill/tree/port fallback.
                    Stop-Process -Id $row.pid -Force -ErrorAction Stop
                    if ($isRoot) { $result.rootKilled = $true } else { $result.descendantsTerminated++ }
                } catch { $result.skippedUnverified++ }
            }
        }
        default { throw 'Unknown process-proof operation' }
    }
    [Console]::Write((ConvertTo-Json -InputObject $result -Depth 5 -Compress))
} catch {
    [Console]::Error.WriteLine('INTERLINK_PROBE_FAILED')
    exit 1
}
