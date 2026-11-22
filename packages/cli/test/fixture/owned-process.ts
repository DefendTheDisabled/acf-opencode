// CP-ocp-115: exact process observations, never a process-name/port census.
import { readFile } from "node:fs/promises"
import path from "node:path"

export type Birth = {
  readonly pid: number
  readonly parent: number
  readonly born: string
  readonly command: readonly string[]
  readonly privateBytes?: number
  readonly privatePeakBytes?: number
}

export function sameBirth(original: Birth, current: Birth | undefined) {
  return (
    current !== undefined &&
    original.pid === current.pid &&
    original.parent === current.parent &&
    original.born === current.born &&
    original.command.length === current.command.length &&
    original.command.every((arg, index) => arg === current.command[index])
  )
}

// Native clients detach their service; on POSIX its parent can exit without changing its identity.
export function sameIncarnation(original: Birth, current: Birth | undefined) {
  return current !== undefined && sameBirth({ ...original, parent: current.parent }, current)
}

export function namesEntry(record: Birth, entry: string) {
  // Windows inspection returns the native command line as one string, not a parsed argument vector.
  if (process.platform === "win32") {
    const words = record.command[0]?.match(/"[^"]*"|[^\s"]+/g) ?? []
    return words.some(
      (word) =>
        path.win32.isAbsolute(word.replace(/^"|"$/g, "")) &&
        path.win32.relative(word.replace(/^"|"$/g, ""), entry) === "",
    )
  }
  return record.command.includes(entry)
}

export async function readBirth(pid: number, systemRoot?: string): Promise<Birth | undefined> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid process witness PID")
  if (process.platform === "linux") {
    const stat = `/proc/${pid}/stat`
    const first = await procFile(stat)
    if (!first) return
    const fields = first.slice(first.lastIndexOf(") ") + 2).split(" ")
    if (fields[0] === "Z") return
    const command = await procFile(`/proc/${pid}/cmdline`)
    const memory = await procFile(`/proc/${pid}/status`)
    if (!command || !memory || (await procFile(stat))?.split(") ").at(-1)?.split(" ")[19] !== fields[19]) return
    const data = /^VmData:\s+(\d+) kB$/m.exec(memory)?.[1]
    const stack = /^VmStk:\s+(\d+) kB$/m.exec(memory)?.[1]
    return {
      pid,
      parent: Number(fields[1]),
      born: fields[19],
      command: command.split("\0").slice(0, -1),
      // Anonymous data and stack virtual size: a Linux allocation proxy, not Windows private commit or RSS.
      privateBytes: data && stack ? (Number(data) + Number(stack)) * 1024 : undefined,
    }
  }
  if (process.platform !== "win32" || !systemRoot) throw new Error("Missing native process witness tool")
  const exe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = `
    $ErrorActionPreference = 'Stop'
    $r = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
    if ($null -eq $r) { exit 0 }
    $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
    if ($null -eq $p) { exit 0 }
    if ($null -eq $r.CommandLine -or $null -eq $r.CreationDate) { throw 'Missing birth evidence' }
    $born = $p.StartTime.ToUniversalTime()
    if ([Math]::Abs(($born - $r.CreationDate.ToUniversalTime()).TotalMilliseconds) -gt 1) { throw 'Birth changed during probe' }
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    [ordered]@{pid = ${pid}; parent = [int]$r.ParentProcessId; born = [string]$born.Ticks;
      command = @($r.CommandLine); privateBytes = $p.PrivateMemorySize64;
      privatePeakBytes = [long]$r.PeakPageFileUsage * 1KB} | ConvertTo-Json -Compress
  `
  const probe = Bun.spawn(
    [exe, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, "System32") },
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
    },
  )
  const [code, output] = await Promise.all([probe.exited, new Response(probe.stdout).text()])
  if (code !== 0) throw new Error("Could not verify Windows process birth")
  return output.trim() ? (JSON.parse(output) as Birth) : undefined
}

/** Only for the baseline's exact launcher-written record of a service spawned inside native `ensure`. */
export async function crashIncarnation(original: Birth, entries: readonly string[], systemRoot?: string) {
  const matches = (current: Birth | undefined) =>
    current !== undefined &&
    entries.some((entry) => namesEntry(current, entry)) &&
    (process.platform === "win32" ? sameBirth : sameIncarnation)(original, current)
  if (!matches(await readBirth(original.pid, systemRoot))) return false
  if (process.platform === "linux") {
    const { dlopen } = await import("bun:ffi")
    const native = dlopen("libc.so.6", {
      pidfd_open: { args: ["i32", "u32"], returns: "i32" },
      pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
      close: { args: ["i32"], returns: "i32" },
    })
    try {
      const fd = native.symbols.pidfd_open(original.pid, 0)
      if (fd < 0) return false
      try {
        if (!matches(await readBirth(original.pid))) return false
        return native.symbols.pidfd_send_signal(fd, 9, null, 0) === 0
      } finally {
        native.symbols.close(fd)
      }
    } finally {
      native.close()
    }
  }
  if (process.platform !== "win32" || !systemRoot || !/^\d+$/.test(original.born)) return false
  const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  // Open the Process HANDLE before the final birth comparison. Kill uses the retained handle, not a new PID lookup.
  const script = `
    $ErrorActionPreference = 'Stop'
    $p = Get-Process -Id ${original.pid} -ErrorAction Stop
    try {
      $null = $p.SafeHandle
      if ([string]$p.StartTime.ToUniversalTime().Ticks -cne '${original.born}' -or $p.HasExited) { exit 3 }
      $p.Kill()
    } finally { $p.Dispose() }
  `
  const child = Bun.spawn(
    [executable, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, "System32") },
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10_000,
    },
  )
  return (await child.exited) === 0
}

async function procFile(file: string) {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error
  })
}
