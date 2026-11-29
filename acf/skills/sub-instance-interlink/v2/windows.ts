import { realpathSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { demand, record } from "./wire.ts"

export const WINDOWS_ONLY = "Tracked viewers require Windows. Run without a requested viewer, or use status --session for a native Linux attach recipe."
export function requireWindows(): void { demand(process.platform === "win32", WINDOWS_ONLY) }
export class PowerShellPolicyError extends Error {
  constructor() { super("PowerShell script execution blocked by Group Policy") }
}
export function systemPowerShell(): string {
  requireWindows()
  const root = process.env.SystemRoot
  demand(root && isAbsolute(root), "Windows SystemRoot unavailable; cannot locate system PowerShell")
  return realpathSync.native(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
}
export const powershellFile = (shell: string, script: string): string[] =>
  [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]
const PROOF = fileURLToPath(new URL("./launch/process-proof.ps1", import.meta.url))
type Operation = "policy" | "process" | "listeners" | "snapshot" | "terminate" | "drive" | "acl" | "mkdir-private"
const ascii = (value: unknown): string => JSON.stringify(value).replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
function systemEnvironment(shell: string): NodeJS.ProcessEnv {
  const system = dirname(dirname(dirname(shell)))
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|SystemDrive|WINDIR|TEMP|TMP)$/i.test(key))),
    PATH: `${system};${dirname(system)}`, PSModulePath: join(dirname(shell), "Modules") }
}

function policyOverride(shell: string): boolean {
  // Read-only diagnostic; never execute a refused file via this alternate route.
  const result = Bun.spawnSync([shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$p=Get-ExecutionPolicy -Scope MachinePolicy; if($p -eq 'Undefined') {$p=Get-ExecutionPolicy -Scope UserPolicy}; [Console]::Write($p)"],
    { timeout: 2_000, windowsHide: true, cwd: import.meta.dir, env: systemEnvironment(shell) })
  return result.exitCode === 0 && /^(Restricted|AllSigned|RemoteSigned)$/.test(result.stdout.toString().trim())
}
export async function windowsProof(operation: Operation, input: Record<string, unknown> = {}, shell = systemPowerShell(),
  signal?: AbortSignal, remaining?: () => number): Promise<unknown> {
  requireWindows()
  // Constrain the script to its static operation vocabulary. Absolute tool/script, no caller PowerShell profile.
  const timeout = Math.min(operation === "listeners" || operation === "snapshot" || operation === "terminate" ? 10_000 : 5_000,
    remaining?.() ?? Infinity)
  const deadline = AbortSignal.timeout(Math.max(1, Math.floor(timeout)))
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
  bounded.throwIfAborted()
  const child = Bun.spawn(powershellFile(shell, PROOF), { cwd: import.meta.dir, env: systemEnvironment(shell), stdin: Buffer.from(ascii({ ...input, operation })),
    stdout: "pipe", stderr: "pipe", windowsHide: true })
  let exited = false
  const ended = child.exited.then((code) => { exited = true; return code })
  const abort = () => { if (!exited) child.kill() } // Only this probe's own handle; never a service PID.
  // A bounded fixture can exit while its ACL probe is pending. Do not leave that own child behind.
  const exitCleanup = () => { try { abort() } catch { /* process is already exiting */ } }
  const directoryProbe = operation === "acl" || operation === "mkdir-private"
  if (directoryProbe) process.once("exit", exitCleanup)
  bounded.addEventListener("abort", abort, { once: true })
  if (bounded.aborted) abort()
  try {
    const [exitCode, stdout, stderr] = await Promise.all([ended, new Response(child.stdout).text(), new Response(child.stderr).text()])
    bounded.throwIfAborted()
    if (exitCode !== 0) {
      // Runtime/CIM failures are explicitly labelled by our script, not mislabeled as a Group Policy denial.
      if (!stderr.includes("INTERLINK_PROBE_FAILED") && policyOverride(shell)) throw new PowerShellPolicyError()
      throw new Error(`Windows ${operation} evidence unavailable`)
    }
    return JSON.parse(stdout)
  } finally {
    if (directoryProbe) process.removeListener("exit", exitCleanup)
    bounded.removeEventListener("abort", abort)
    if (!exited) { child.kill(); await ended }
  }
}
export async function checkPowerShellPolicy(shell: string): Promise<void> {
  demand(record(await windowsProof("policy", {}, shell))?.ok === true, "PowerShell script preflight unavailable")
}

type PrivateDirectory = { folder: string; protectedRoot: boolean }
/** The probe inspected a folder and it does not qualify, as distinct from a probe that failed or returned unusable evidence. */
export class WindowsPrivacyRefusal extends Error {}

/** Create one leaf with its protected DACL in effect from creation. An existing entry is never changed. */
export async function createPrivateWindowsDirectory(folder: string): Promise<void> {
  const evidence = record(await windowsProof("mkdir-private", { folder }))
  demand(evidence && Object.keys(evidence).length === 1 && Number.isInteger(evidence.code), "Windows private directory creation evidence unavailable")
  if (evidence.code !== 0 && evidence.code !== 183) // ERROR_ALREADY_EXISTS: checked by the caller, like any existing folder.
    throw new WindowsPrivacyRefusal(`cannot create a private Windows directory: ${folder}; Windows error ${evidence.code}`)
}

// Sample all requested boundaries in one bounded process, without sharing filesystem evidence across folders.
// This is a cooperating-operator check, not a handle-bound defence against concurrent path replacement.
export async function requirePrivateWindowsDirectories(directories: readonly PrivateDirectory[], shell?: string): Promise<void> {
  requireWindows()
  demand(directories.length > 0 && directories.length <= 3, "expected one to three private directory boundaries")
  const folders = directories.map(({ folder, protectedRoot }) => {
    demand(typeof folder === "string" && /^[A-Za-z]:[\\/]/.test(folder) && typeof protectedRoot === "boolean",
      "private directory must be an absolute local drive path")
    return { folder: folder.replace(/\//g, "\\").replace(/\\+$/, ""), protectedRoot }
  })
  const unavailable = ({ folder, protectedRoot }: PrivateDirectory, Kind: new (message: string) => Error = Error) => new Kind(
    `cannot prove a private Windows directory: ${folder}; require a local fixed NTFS/ReFS folder owned by you, with only your SID, SYSTEM and optionally built-in Administrators allowed${protectedRoot ? " and inheritance disabled" : ""}`)
  const evidence = await windowsProof("acl", { folders }, shell).catch((error: unknown) => {
    if (error instanceof PowerShellPolicyError) throw error
    throw directories.length === 1 ? unavailable(directories[0]!) :
      new Error("Windows private-directory probe did not complete the batch; no folder-specific evidence is available")
  })
  const result = record(evidence)
  const refused = typeof result?.refused === "number" && Number.isInteger(result.refused) ? directories[result.refused] : undefined
  if (refused && result) {
    if (Object.keys(result).length === 2 && typeof result.otherSid === "string" && /^S-\d+(?:-\d+){2,15}$/.test(result.otherSid))
      throw new WindowsPrivacyRefusal(`not a private Windows directory: ${refused.folder}; its ACL allows ${result.otherSid}. Prepare a new owner/SYSTEM-only directory; do not change another folder's permissions.`)
    throw unavailable(refused, WindowsPrivacyRefusal)
  }
  demand(result && Object.keys(result).length === 1 && result.checked === directories.length,
    "private directory ownership, ACL or local drive could not be proved")
}
export function requirePrivateWindowsDirectory(folder: string, protectedRoot = true, shell?: string): Promise<void> {
  return requirePrivateWindowsDirectories([{ folder, protectedRoot }], shell)
}
