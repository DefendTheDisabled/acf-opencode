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
type Operation = "policy" | "process" | "listeners" | "snapshot" | "terminate" | "drive" | "acl"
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
  if (operation === "acl") process.once("exit", exitCleanup)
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
    if (operation === "acl") process.removeListener("exit", exitCleanup)
    bounded.removeEventListener("abort", abort)
    if (!exited) { child.kill(); await ended }
  }
}
export async function checkPowerShellPolicy(shell: string): Promise<void> {
  demand(record(await windowsProof("policy", {}, shell))?.ok === true, "PowerShell script preflight unavailable")
}

type PrivateDirectory = { folder: string; protectedRoot: boolean }
// The folder above a private base. It is not private and is never changed (it can be a shared ACF folder), but whoever
// owns it or holds control rights in it can rename or replace the base between checks.
type BaseAncestor = { folder: string; ancestor: true }
export type DirectoryBoundary = PrivateDirectory | BaseAncestor
const isAncestor = (boundary: DirectoryBoundary): boundary is BaseAncestor => "ancestor" in boundary && boundary.ancestor === true

const SID = /^S-\d+(?:-\d+){2,15}$/
// SYSTEM, built-in Administrators and TrustedInstaller, beside the caller.
const TRUSTED_SIDS = new Set(["S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"])
// FILE_DELETE_CHILD, WRITE_DAC, WRITE_OWNER and GENERIC_ALL. Full Control includes the first three. Modify does not:
// its DELETE covers the folder itself, so an inherited Authenticated Users Modify ACE passes.
const CONTROL_RIGHTS = 0x40 | 0x40000 | 0x80000 | 0x10000000
const INHERIT_ONLY = 0x08
export type BaseAncestorVerdict = { owner: string } | { sid: string } | undefined
/** Who besides the caller and trusted system principals could rename or replace a folder's entries. Allow entries that
 * apply to the folder itself count; inherit-only entries apply only below it. Deny entries are not credited. */
export function windowsBaseAncestorVerdict(facts: unknown): BaseAncestorVerdict {
  const item = record(facts), aces = item?.aces
  demand(item && Object.keys(item).length === 3 && typeof item.user === "string" && SID.test(item.user) &&
    typeof item.owner === "string" && SID.test(item.owner) && Array.isArray(aces) && aces.every((raw) => {
      const ace = record(raw)
      return ace && Object.keys(ace).length === 4 && typeof ace.sid === "string" && SID.test(ace.sid) && typeof ace.allow === "boolean" &&
        Number.isSafeInteger(ace.mask) && (ace.mask as number) >= -0x80000000 && (ace.mask as number) <= 0xffffffff &&
        Number.isSafeInteger(ace.flags) && (ace.flags as number) >= 0 && (ace.flags as number) <= 0xff
    }), "Windows base-ancestor evidence is malformed")
  const trusted = (sid: string) => sid === item.user || TRUSTED_SIDS.has(sid)
  if (!trusted(item.owner as string)) return { owner: item.owner as string }
  for (const raw of aces as Record<string, unknown>[]) {
    if (!raw.allow || ((raw.flags as number) & INHERIT_ONLY) !== 0 || trusted(raw.sid as string)) continue
    if (((raw.mask as number) & CONTROL_RIGHTS) !== 0) return { sid: raw.sid as string }
  }
  return undefined
}

// Sample all requested boundaries in one bounded process, without sharing filesystem evidence across folders.
// This is a cooperating-operator check, not a handle-bound defence against concurrent path replacement.
export async function requirePrivateWindowsDirectories(directories: readonly DirectoryBoundary[], shell?: string): Promise<void> {
  requireWindows()
  demand(directories.length > 0 && directories.length <= 4 && directories.filter(isAncestor).length <= 1 &&
    directories.length - directories.filter(isAncestor).length <= 3, "expected one to three private directory boundaries and at most one base ancestor")
  const folders = directories.map((boundary) => {
    demand(typeof boundary.folder === "string" && /^[A-Za-z]:[\\/]/.test(boundary.folder) &&
      (isAncestor(boundary) || typeof boundary.protectedRoot === "boolean"), "private directory must be an absolute local drive path")
    const folder = boundary.folder.replace(/\//g, "\\").replace(/\\+$/, "")
    return isAncestor(boundary) ? { folder, ancestor: true } : { folder, protectedRoot: boundary.protectedRoot }
  })
  const unavailable = (boundary: DirectoryBoundary) => new Error(isAncestor(boundary) ?
    `cannot inspect the folder above the scratch base: ${boundary.folder}; it must be a real folder, not a link or junction, on a local fixed NTFS/ReFS drive, with an owner and permissions that can be read` :
    `cannot prove a private Windows directory: ${boundary.folder}; require a local fixed NTFS/ReFS folder owned by you, with only your SID, SYSTEM and optionally built-in Administrators allowed${boundary.protectedRoot ? " and inheritance disabled" : ""}`)
  const evidence = await windowsProof("acl", { folders }, shell).catch((error: unknown) => {
    if (error instanceof PowerShellPolicyError) throw error
    throw directories.length === 1 ? unavailable(directories[0]!) :
      new Error("Windows private-directory probe did not complete the batch; no folder-specific evidence is available")
  })
  const result = record(evidence)
  const ancestor = directories.find(isAncestor)
  // An ancestor sampled before a refused folder is judged first: it is the outer boundary.
  if (ancestor && result && Object.hasOwn(result, "ancestor")) {
    const verdict = windowsBaseAncestorVerdict(result.ancestor)
    if (verdict && "owner" in verdict) throw new Error(`the folder above the scratch base, ${ancestor.folder}, is owned by ${verdict.owner}, who could rename or replace the base inside it. Choose a scratch base under a folder owned by you, SYSTEM, Administrators or TrustedInstaller; do not change this folder's permissions.`)
    if (verdict) throw new Error(`the folder above the scratch base, ${ancestor.folder}, gives ${verdict.sid} delete-child, change-permissions, take-ownership or full control, so ${verdict.sid} could rename or replace the base inside it. Choose a scratch base under a folder where only you, SYSTEM, Administrators and TrustedInstaller hold those rights; do not change this folder's permissions.`)
  }
  const keys = result ? Object.keys(result).filter((key) => key !== "ancestor") : []
  const refused = typeof result?.refused === "number" && Number.isInteger(result.refused) ? directories[result.refused] : undefined
  if (refused && result) {
    if (!isAncestor(refused) && keys.length === 2 && typeof result.otherSid === "string" && SID.test(result.otherSid))
      throw new Error(`not a private Windows directory: ${refused.folder}; its ACL allows ${result.otherSid}. Prepare a new owner/SYSTEM-only directory; do not change another folder's permissions.`)
    throw unavailable(refused)
  }
  demand(result && keys.length === 1 && result.checked === directories.length && (ancestor ? Object.hasOwn(result, "ancestor") : !Object.hasOwn(result, "ancestor")),
    "private directory ownership, ACL or local drive could not be proved")
}
export function requirePrivateWindowsDirectory(folder: string, protectedRoot = true, shell?: string): Promise<void> {
  return requirePrivateWindowsDirectories([{ folder, protectedRoot }], shell)
}
