import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, homeDirectory, readHome, scratchHome } from "../state.ts"
import { requirePrivateWindowsDirectories, requirePrivateWindowsDirectory, systemPowerShell, windowsBaseAncestorVerdict } from "../windows.ts"

const fixture = fileURLToPath(new URL("./loopback-model.ts", import.meta.url))
const roots: string[] = []
const children: ReturnType<typeof Bun.spawn>[] = []
const junctions: string[] = []
let area: string | undefined

// A private parent is created with its protected ACL in the same system call. Its children
// inherit only those ACEs before the test protects each boundary or deliberately adds a share.
const aclSetup = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$r = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($r.action -eq 'create') {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class InterlinkFixtureDirectory {
  [StructLayout(LayoutKind.Sequential)] public struct SECURITY_ATTRIBUTES {
    public int Length; public IntPtr Descriptor; public int InheritHandle;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint="CreateDirectoryW")]
  [return: MarshalAs(UnmanagedType.Bool)] public static extern bool Create(string path, ref SECURITY_ATTRIBUTES attributes);
}
'@
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  $rule = { param($sid, $rights, $inherit, $propagation) [Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new($sid), $rights, $inherit, $propagation, 'Allow') }
  if ($r.model -eq 'drive-root') {
    # What a folder created normally at a Windows system drive's root inherits; this caller owns it but has no entry.
    foreach ($sid in @('S-1-5-32-544', 'S-1-5-18')) { $security.AddAccessRule((& $rule $sid 'FullControl' 'ContainerInherit,ObjectInherit' 'None')) }
    $security.AddAccessRule((& $rule 'S-1-5-32-545' 'ReadAndExecute' 'ContainerInherit,ObjectInherit' 'None'))
    $security.AddAccessRule((& $rule 'S-1-5-11' 'Modify' 'ContainerInherit,ObjectInherit' 'InheritOnly'))
    $security.AddAccessRule((& $rule 'S-1-5-11' 'AppendData' 'None' 'None'))
  } else {
    foreach ($sid in @($user, $system)) {
      $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
  }
  $bytes = $security.GetSecurityDescriptorBinaryForm()
  $pointer = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
  try {
    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $pointer, $bytes.Length)
    $attributes = [InterlinkFixtureDirectory+SECURITY_ATTRIBUTES]::new()
    $attributes.Length = [Runtime.InteropServices.Marshal]::SizeOf($attributes)
    $attributes.Descriptor = $pointer
    if (-not [InterlinkFixtureDirectory]::Create($r.path, [ref]$attributes)) {
      throw "CreateDirectoryW failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    }
  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($pointer) }
} elseif ($r.action -eq 'protect') {
  $acl = Get-Acl -LiteralPath $r.path
  $acl.SetAccessRuleProtection($true, $true)
  Set-Acl -LiteralPath $r.path -AclObject $acl
} elseif ($r.action -eq 'allow') {
  $acl = [IO.Directory]::GetAccessControl($r.path, [Security.AccessControl.AccessControlSections]::Access)
  $sid = [Security.Principal.SecurityIdentifier]::new($r.sid)
  $propagation = if ($r.propagation) { $r.propagation } else { 'None' }
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $r.rights, 'ContainerInherit,ObjectInherit', $propagation, 'Allow')
  $acl.AddAccessRule($rule)
  [IO.Directory]::SetAccessControl($r.path, $acl)
} elseif ($r.action -eq 'inspect') {
  $acl = Get-Acl -LiteralPath $r.path
  $d = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  $aces = @($d.DiscretionaryAcl | ForEach-Object { @{sid=$_.SecurityIdentifier.Value; type=$_.AceType.ToString(); inherited=[bool]$_.IsInherited; mask=[long]$_.AccessMask} })
  [Console]::Write((ConvertTo-Json -Compress -Depth 5 -InputObject @{owner=$d.Owner.Value; user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; protected=$acl.AreAccessRulesProtected; aces=$aces; sddl=$acl.Sddl}))
} else { throw 'invalid test operation' }
`

function setupAcl(input: Record<string, unknown>): string {
  const encoded = Buffer.from(aclSetup, "utf16le").toString("base64")
  const shell = systemPowerShell()
  const result = Bun.spawnSync([shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "pipe", windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, TEMP: tmpdir(), TMP: tmpdir(),
      PATH: join(process.env.SystemRoot!, "System32"), PSModulePath: join(dirname(shell), "Modules") },
  })
  if (result.exitCode !== 0) throw new Error(`Fixture ACL setup failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

function testArea(): string {
  if (area) return area
  if (process.platform === "win32") {
    const target = join(tmpdir(), `interlink loopback area ${crypto.randomUUID()}`)
    setupAcl({ action: "create", path: target })
    area = target
  } else area = mkdtempSync(join(tmpdir(), "interlink loopback area "))
  return area
}

function root(mark = true): string {
  const directory = mkdtempSync(join(testArea(), "interlink loopback test "))
  roots.push(directory)
  if (process.platform === "win32") setupAcl({ action: "protect", path: directory })
  writeFileSync(join(directory, "bunfig.toml"), "# isolated fixture test\n", { flag: "wx" })
  if (mark) writeFileSync(join(directory, "owner.json"), JSON.stringify({
    ...(process.platform === "win32" ? { owner: userInfo().username } : { owner_uid: process.getuid!() }),
    purpose: "interlink-loopback-model",
  }), { flag: "wx" })
  return directory
}

function launch(directory: string, args: string[], preload?: string, user?: string) {
  const child = Bun.spawn({
    cmd: [process.execPath, `--config=${join(directory, "bunfig.toml")}`, "--no-env-file", "--no-install",
      ...(preload ? ["--preload", preload] : []), fixture, ...args],
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      SystemRoot: process.env.SystemRoot,
      ...(user ? { USER: user } : {}),
      TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir(),
      HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost,::1",
    },
  })
  children.push(child)
  return child
}
function start(directory: string, ...args: string[]) { return launch(directory, args) }

async function published(path: string, attempts: ReturnType<typeof start>[], milliseconds = 5000): Promise<{ port: number; pid: number }> {
  const deadline = Date.now() + milliseconds
  while (!existsSync(path) && attempts.some((child) => child.exitCode === null) && Date.now() < deadline) await Bun.sleep(20)
  if (!existsSync(path)) {
    const results = await Promise.all(attempts.map(async (child) => child.exitCode === null ? "still running" :
      `exit ${child.exitCode}: ${(await output(child)).stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 240) ?? ""}`))
    throw new Error(`Fixture failed to publish (${results.join("; ")})`)
  }
  return JSON.parse(readFileSync(path, "utf8")) as { port: number; pid: number }
}

async function output(child: ReturnType<typeof Bun.spawn>) {
  const code = await child.exited
  const stdout = child.stdout
  const stderr = child.stderr
  if (!stdout || typeof stdout === "number" || !stderr || typeof stderr === "number") throw new Error("Fixture output was not piped")
  return { code, stdout: await new Response(stdout).text(), stderr: await new Response(stderr).text() }
}

afterAll(async () => {
  for (const child of children) if (child.exitCode === null) child.kill()
  await Promise.all(children.map((child) => child.exited))
  for (const path of junctions) if (existsSync(path) || (() => { try { lstatSync(path); return true } catch { return false } })()) unlinkSync(path)
  for (const directory of roots) rmSync(directory, { recursive: true, force: true })
  if (area) rmSync(area, { recursive: true, force: true })
})

test.skipIf(process.platform !== "win32")("Q4a production scratch privacy gates the home marker and the owned ledger before either is parsed", async () => {
  const base = root(false), parent = join(base, "scratch"), home = join(parent, "private inherited home")
  writeFileSync(join(base, "test-root-owner.json"), JSON.stringify({ owner: userInfo().username, purpose: "Windows scratch privacy wiring" }), { flag: "wx" })
  setupAcl({ action: "create", path: parent }); mkdirSync(home)
  const db = join(home, "fixture.sqlite"), marker = join(home, "test-root-owner.json")
  writeFileSync(marker, JSON.stringify({ owner: "test", purpose: "privacy wiring", retention: "remove on test exit", credential_free: true, database: db }))
  const prior = [STATE_ROOT_ENV, SCRATCH_ROOT_ENV, TEST_MODE_ENV].map((key) => [key, process.env[key]] as const)
  try {
    process.env[STATE_ROOT_ENV] = join(base, "control")
    process.env[SCRATCH_ROOT_ENV] = parent
    delete process.env[TEST_MODE_ENV] // Exercise the production guard, on testArea()'s uniquely created directory only.
    expect(await scratchHome(home)).toEqual({ home, database: db })
    await expect(scratchHome(join(home, "nested"))).rejects.toThrow("direct child")
    const exposed = join(parent, "exposed home")
    mkdirSync(homeDirectory(exposed), { recursive: true })
    setupAcl({ action: "allow", path: exposed, sid: "S-1-1-0", rights: "ReadAndExecute" })
    writeFileSync(join(exposed, "test-root-owner.json"), "not JSON")
    writeFileSync(join(homeDirectory(exposed), "servers.json"), "also not JSON")
    await expect(scratchHome(exposed)).rejects.toThrow("its ACL allows S-1-1-0")
    await expect(readHome(exposed)).rejects.toThrow("its ACL allows S-1-1-0")
    const inheritedBase = join(base, "unprotected base"), another = join(inheritedBase, "scratch")
    mkdirSync(inheritedBase); setupAcl({ action: "create", path: another }); mkdirSync(join(another, "home"))
    process.env[SCRATCH_ROOT_ENV] = another
    await expect(scratchHome(join(another, "home"))).rejects.toThrow("inheritance disabled")
    const exposedParent = join(base, "exposed parent"), protectedHome = join(exposedParent, "protected home")
    setupAcl({ action: "create", path: exposedParent })
    setupAcl({ action: "create", path: protectedHome })
    setupAcl({ action: "allow", path: exposedParent, sid: "S-1-1-0", rights: "ReadAndExecute" })
    writeFileSync(join(protectedHome, "test-root-owner.json"), "not JSON")
    process.env[SCRATCH_ROOT_ENV] = exposedParent
    await expect(scratchHome(protectedHome)).rejects.toThrow(`${exposedParent}; its ACL allows S-1-1-0`)
  } finally { for (const [key, value] of prior) value === undefined ? delete process.env[key] : process.env[key] = value }
}, 25000)

test.skipIf(process.platform !== "win32")("a private-directory batch refuses an unreadable final boundary without accepting a partial proof", async () => {
  const base = root(), parent = join(base, "protected scratch"), home = join(parent, "private home")
  setupAcl({ action: "create", path: parent }); mkdirSync(home)
  const protectedRoot = true
  const scopes = [{ folder: base, protectedRoot }, { folder: parent, protectedRoot }, { folder: home, protectedRoot: false }]
  await requirePrivateWindowsDirectories(scopes)
  const missing = join(parent, "missing home")
  await expect(requirePrivateWindowsDirectories([...scopes.slice(0, -1), { folder: missing, protectedRoot: false }]))
    .rejects.toThrow(`cannot prove a private Windows directory: ${missing};`)
  await expect(requirePrivateWindowsDirectories(scopes, join(parent, "missing PowerShell.exe")))
    .rejects.toThrow("probe did not complete the batch; no folder-specific evidence")
}, 20000)

describe("folder above a private base (Windows ACL decision)", () => {
  const USER = "S-1-5-21-1111-2222-3333-1001", OTHER = "S-1-5-21-1111-2222-3333-1002", EVERYONE = "S-1-1-0", AUTHENTICATED = "S-1-5-11"
  const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
  const allow = (sid: string, mask: number, flags = 0x03) => ({ sid, allow: true, mask, flags })
  // A folder created normally under a system drive's root: Administrators and SYSTEM full, Users read, Authenticated Users Modify.
  const ordinary = [allow("S-1-5-32-544", 0x1f01ff, 0x13), allow("S-1-5-18", 0x1f01ff, 0x13), allow("S-1-5-32-545", 0x1200a9, 0x13),
    allow(AUTHENTICATED, 0x1301bf, 0x13)]
  const facts = (aces: object[], owner = USER) => ({ user: USER, owner, aces })
  test("an ordinary inherited ACL passes, owned by the caller or a trusted system principal", () => {
    for (const owner of [USER, "S-1-5-18", "S-1-5-32-544", TRUSTED_INSTALLER]) expect(windowsBaseAncestorVerdict(facts(ordinary, owner))).toBeUndefined()
    expect(windowsBaseAncestorVerdict(facts([]))).toBeUndefined()
  })
  test("another owner, or another SID with delete-child, change-permissions, take-ownership or full control, is refused", () => {
    expect(windowsBaseAncestorVerdict(facts(ordinary, OTHER))).toEqual({ owner: OTHER })
    expect(windowsBaseAncestorVerdict(facts(ordinary, EVERYONE))).toEqual({ owner: EVERYONE })
    for (const mask of [0x1f01ff, 0x40, 0x40000, 0x80000, 0x10000000, 0x1301bf | 0x40])
      expect(windowsBaseAncestorVerdict(facts([...ordinary, allow(EVERYONE, mask)]))).toEqual({ sid: EVERYONE })
    expect(windowsBaseAncestorVerdict(facts([allow(OTHER, 0x1f01ff, 0x10)]))).toEqual({ sid: OTHER }) // inherited, applies here
    // AccessMask arrives as a signed Int32: GENERIC_READ (0x80000000) alone is -2147483648.
    expect(windowsBaseAncestorVerdict(facts([allow(EVERYONE, -0x80000000 | 0x40)]))).toEqual({ sid: EVERYONE })
    expect(windowsBaseAncestorVerdict(facts([allow(EVERYONE, -0x80000000)]))).toBeUndefined()
  })
  test("confusable entries that grant no control of this folder's entries pass", () => {
    expect(windowsBaseAncestorVerdict(facts([allow(EVERYONE, 0x1301bf)]))).toBeUndefined() // Modify: DELETE of the folder itself
    expect(windowsBaseAncestorVerdict(facts([allow(EVERYONE, 0x1f01ff, 0x0b)]))).toBeUndefined() // inherit-only: applies below it
    expect(windowsBaseAncestorVerdict(facts([{ sid: EVERYONE, allow: false, mask: 0x1f01ff, flags: 0 }]))).toBeUndefined()
    expect(windowsBaseAncestorVerdict(facts([allow(USER, 0x1f01ff), allow(TRUSTED_INSTALLER, 0x1f01ff)]))).toBeUndefined()
  })
  test("malformed evidence is not a verdict", () => {
    for (const bad of [undefined, {}, { ...facts(ordinary), extra: 1 }, facts([{ sid: EVERYONE, allow: true, mask: 1.5, flags: 0 }]),
      facts([{ sid: "Everyone", allow: true, mask: 0x40, flags: 0 }]), { user: USER, owner: USER, aces: "none" }])
      expect(() => windowsBaseAncestorVerdict(bad)).toThrow("malformed")
  })
})

test.skipIf(process.platform !== "win32")("the folder above a private base: drive-root inheritance passes; another SID's delete-child, permission, ownership or full control refuses; nothing is changed", async () => {
  const driveRoot = join(root(false), "drive root")
  setupAcl({ action: "create", path: driveRoot, model: "drive-root" })
  const level = (name: string) => { const folder = join(driveRoot, name); mkdirSync(folder); return folder } // a normal mkdir: inherited ACL
  const acf = level("ACF")
  const inherited = JSON.parse(setupAcl({ action: "inspect", path: acf }))
  expect(inherited.owner).toBe(inherited.user)
  // Inherited Authenticated Users Modify, without delete-child: the case a folder created normally under C:\ presents.
  expect(inherited.aces.some((ace: any) => ace.sid === "S-1-5-11" && ace.type === "AccessAllowed" && ace.inherited &&
    (ace.mask & 0x1301bf) === 0x1301bf && (ace.mask & 0x40) === 0)).toBe(true)
  await requirePrivateWindowsDirectories([{ folder: acf, ancestor: true }])
  expect(JSON.parse(setupAcl({ action: "inspect", path: acf }))).toEqual(inherited) // checked, never changed
  for (const rights of ["FullControl", "DeleteSubdirectoriesAndFiles", "ChangePermissions", "TakeOwnership"]) {
    const folder = level(`shared ${rights}`)
    setupAcl({ action: "allow", path: folder, sid: "S-1-1-0", rights })
    const before = JSON.parse(setupAcl({ action: "inspect", path: folder }))
    await expect(requirePrivateWindowsDirectories([{ folder, ancestor: true }])).rejects.toThrow(`the folder above the scratch base, ${folder}, gives S-1-1-0`)
    expect(JSON.parse(setupAcl({ action: "inspect", path: folder }))).toEqual(before)
  }
  for (const [rights, propagation] of [["Modify", "None"], ["FullControl", "InheritOnly"]]) {
    const folder = level(`confusable ${rights} ${propagation}`)
    setupAcl({ action: "allow", path: folder, sid: "S-1-1-0", rights, propagation })
    await requirePrivateWindowsDirectories([{ folder, ancestor: true }])
  }
  await expect(requirePrivateWindowsDirectories([{ folder: join(driveRoot, "missing"), ancestor: true }])).rejects.toThrow("cannot inspect the folder above the scratch base")
  // In one batch the ancestor is judged first; a safe ancestor leaves a later folder's refusal to be reported.
  const missing = { folder: join(acf, "missing base"), protectedRoot: true }
  await expect(requirePrivateWindowsDirectories([{ folder: join(driveRoot, "shared FullControl"), ancestor: true }, missing]))
    .rejects.toThrow("the folder above the scratch base")
  await expect(requirePrivateWindowsDirectories([{ folder: acf, ancestor: true }, missing])).rejects.toThrow(`cannot prove a private Windows directory: ${missing.folder}`)
}, 30000)

test.skipIf(process.platform !== "win32")("production scratch privacy refuses a base whose folder above it another SID controls, before parsing the marker", async () => {
  const outer = root(false)
  const prior = [STATE_ROOT_ENV, SCRATCH_ROOT_ENV, TEST_MODE_ENV].map((key) => [key, process.env[key]] as const)
  try {
    delete process.env[TEST_MODE_ENV] // Exercise the production guard, on testArea()'s uniquely created directories only.
    for (const shared of [false, true]) {
      const above = join(outer, shared ? "shared ACF" : "ACF")
      mkdirSync(above)
      if (shared) setupAcl({ action: "allow", path: above, sid: "S-1-1-0", rights: "DeleteSubdirectoriesAndFiles" })
      const base = join(above, "interlink"), parent = join(base, "scratch"), home = join(parent, "home")
      setupAcl({ action: "create", path: base }); setupAcl({ action: "create", path: parent }); mkdirSync(home)
      const database = join(home, "fixture.sqlite")
      writeFileSync(join(home, "test-root-owner.json"), shared ? "not JSON" : JSON.stringify({ owner: "test", purpose: "ancestor wiring",
        retention: "remove on test exit", credential_free: true, database }))
      process.env[STATE_ROOT_ENV] = join(outer, `control ${shared}`)
      process.env[SCRATCH_ROOT_ENV] = parent
      const before = JSON.parse(setupAcl({ action: "inspect", path: above }))
      if (shared) await expect(scratchHome(home)).rejects.toThrow(`the folder above the scratch base, ${above}, gives S-1-1-0`)
      else expect(await scratchHome(home)).toEqual({ home, database })
      expect(JSON.parse(setupAcl({ action: "inspect", path: above }))).toEqual(before)
    }
  } finally { for (const [key, value] of prior) value === undefined ? delete process.env[key] : process.env[key] = value }
}, 25000)

describe("explicit loopback fixture", () => {
  test("serves fixed streaming and nonstream answers, never reflects input, and expires", async () => {
    const directory = root()
    const portFile = join(directory, "fresh port.json")
    const child = launch(directory, ["--port-file", portFile, "--exit-after", "6"], undefined,
      process.platform === "linux" ? "untrusted-fixture-display-name" : undefined)
    const { port, pid } = await published(portFile, [child])
    expect(Object.keys(JSON.parse(readFileSync(portFile, "utf8"))).sort()).toEqual(["pid", "port"])
    expect(pid).toBe(child.pid)
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)
    const url = `http://127.0.0.1:${port}/v1/chat/completions`
    const secret = "fixture-private-prompt-sentinel"
    const request = (stream: boolean, model = "echo") => fetch(url, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: secret }] }),
    })
    const streamed = await request(true)
    expect(streamed.status).toBe(200)
    expect(streamed.headers.get("content-type")).toContain("text/event-stream")
    const body = await streamed.text()
    const rows = body.trim().split("\n\n").map((row) => row.slice("data: ".length))
    expect(rows.pop()).toBe("[DONE]")
    const events = rows.map((row) => JSON.parse(row))
    expect(events[0].choices[0].delta).toEqual({ role: "assistant", content: "Hello from the loopback fixture." })
    expect(events[1].choices[0].finish_reason).toBe("stop")
    expect(events[2].usage).toEqual({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })
    expect(body).not.toContain(secret)
    const plain = await (await request(false)).json() as any
    expect(plain.choices[0].message.content).toBe("Hello from the loopback fixture.")
    expect(JSON.stringify(plain)).not.toContain(secret)
    expect((await request(true, "unrelated-model")).status).toBe(400)
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404)
    const done = await output(child)
    expect(done.code).toBe(0)
    expect(done.stdout + done.stderr + readFileSync(portFile, "utf8")).not.toContain(secret)
    await expect(fetch(url)).rejects.toThrow()
  }, 20000)

  test("refuses invalid time bounds, relative paths and an unmarked root", async () => {
    const directory = root()
    const file = join(directory, "port.json")
    for (const value of ["0", "1801", "-1", "1.5", "invalid"]) {
      const result = await output(start(directory, "--port-file", file, "--exit-after", value))
      expect(result.code).not.toBe(0)
      expect(existsSync(file)).toBe(false)
    }
    expect((await output(start(directory, "--port-file", "port.json"))).code).not.toBe(0)
    const unmarked = root(false)
    expect((await output(start(unmarked, "--port-file", join(unmarked, "port.json")))).code).not.toBe(0)
  }, 20000)

  test("does not adopt a wrong owner or overwrite an existing file or alias", async () => {
    const directory = root()
    const target = join(directory, "existing.json")
    const alias = join(directory, "alias.json")
    writeFileSync(target, "unchanged", { flag: "wx" })
    linkSync(target, alias)
    expect((await output(start(directory, "--port-file", target))).code).not.toBe(0)
    expect((await output(start(directory, "--port-file", alias))).code).not.toBe(0)
    expect(readFileSync(target, "utf8")).toBe("unchanged")
    const other = process.platform === "win32" ? { owner: "not-the-current-operator" } : { owner_uid: process.getuid!() === 0 ? 1 : 0 }
    writeFileSync(join(directory, "owner.json"), JSON.stringify({ ...other, purpose: "interlink-loopback-model" }))
    const newFile = join(directory, "not-created.json")
    const refused = await output(start(directory, "--port-file", newFile))
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("Run-folder marker must name this operator and the fixture purpose")
    expect(existsSync(newFile)).toBe(false)
  }, 20000)

  test("refuses a redirected marked folder", async () => {
    const destination = root()
    const outer = root()
    const redirect = join(outer, "redirect")
    symlinkSync(destination, redirect, process.platform === "win32" ? "junction" : "dir")
    junctions.push(redirect)
    const redirectedFile = join(redirect, "port.json")
    expect((await output(start(outer, "--port-file", redirectedFile))).code).not.toBe(0)
    expect(existsSync(join(destination, "port.json"))).toBe(false)
  }, 20000)

  test("competing fresh publications produce one complete file and one refusal", async () => {
    const directory = root()
    const file = join(directory, "race.json")
    const a = start(directory, "--port-file", file, "--exit-after", "6")
    const b = start(directory, "--port-file", file, "--exit-after", "6")
    const record = await published(file, [a, b])
    const results = await Promise.all([output(a), output(b)])
    expect(results.filter((result) => result.code === 0)).toHaveLength(1)
    expect(results.filter((result) => result.code !== 0)).toHaveLength(1)
    expect([a.pid, b.pid]).toContain(record.pid)
    expect(record.pid).toBe(results[0].code === 0 ? a.pid : b.pid)
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(record)
  }, 20000)

  test("import and help do not start a server or create a port file", async () => {
    const directory = root()
    const child = Bun.spawn({
      cmd: [process.execPath, `--config=${join(directory, "bunfig.toml")}`, "--no-env-file", "--no-install", "-e",
        'await import(process.argv[1]); console.log("import complete")', fixture],
      cwd: directory, stdout: "pipe", stderr: "pipe",
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() },
    })
    children.push(child)
    const result = await output(child)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("import complete")
    expect((await output(start(directory, "--help"))).code).toBe(0)
    expect(existsSync(join(directory, "port.json"))).toBe(false)
  }, 20000)

  test("an explicit config suppresses a caller-local preload", async () => {
    const directory = root()
    const safeConfig = join(directory, "fixture config.toml")
    writeFileSync(safeConfig, "# explicit fixture config\n", { flag: "wx" })
    writeFileSync(join(directory, "sentinel.js"), 'console.log("CALLER PRELOAD RAN")\n', { flag: "wx" })
    writeFileSync(join(directory, "bunfig.toml"), 'preload = ["./sentinel.js"]\n')
    const launch = (config: boolean) => {
      const child = Bun.spawn({
        cmd: [process.execPath, ...(config ? [`--config=${safeConfig}`] : []), "--no-env-file", "--no-install", fixture, "--help"],
        cwd: directory, stdout: "pipe", stderr: "pipe",
        env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() },
      })
      children.push(child)
      return child
    }
    const explicit = await output(launch(true))
    const control = await output(launch(false))
    expect(explicit.code).toBe(0)
    expect(explicit.stdout).toContain("loopback-model --port-file")
    expect(explicit.stdout).not.toContain("CALLER PRELOAD RAN")
    expect(control.code).toBe(0)
    expect(control.stdout).toContain("CALLER PRELOAD RAN")
  }, 20000)

  test.skipIf(process.platform !== "win32")("checks the actual SID, protected ACL and inherited private child", async () => {
    const directory = root()
    const before = JSON.parse(setupAcl({ action: "inspect", path: directory }))
    await requirePrivateWindowsDirectory(directory)
    const facts = JSON.parse(setupAcl({ action: "inspect", path: directory }))
    expect(facts.owner).toBe(facts.user)
    expect(facts.protected).toBe(true)
    expect(facts.aces.length).toBeGreaterThan(0)
    expect(facts.aces.every((ace: any) => ace.type !== "AccessAllowed" || [facts.user, "S-1-5-18"].includes(ace.sid))).toBe(true)
    expect(facts.aces.every((ace: any) => !ace.inherited)).toBe(true)
    expect(facts).toEqual(before) // Probe must not change the ACL.

    const child = mkdtempSync(join(directory, "inherited "))
    const inherited = JSON.parse(setupAcl({ action: "inspect", path: child }))
    expect(inherited.protected).toBe(false)
    expect(inherited.aces.some((ace: any) => ace.inherited)).toBe(true)
    await expect(requirePrivateWindowsDirectory(child)).rejects.toThrow()
    await requirePrivateWindowsDirectory(child, false)
    setupAcl({ action: "allow", path: directory, sid: "S-1-1-0", rights: "ReadAndExecute" })
    await expect(requirePrivateWindowsDirectory(child, false)).rejects.toThrow()
  }, 20000)

  test.skipIf(process.platform !== "win32")("refuses missing, non-directory and redirected paths", async () => {
    const directory = root()
    const other = root()
    const redirect = join(other, "redirect")
    symlinkSync(directory, redirect, "junction")
    junctions.push(redirect)
    await expect(requirePrivateWindowsDirectory(join(directory, "missing"))).rejects.toThrow()
    await expect(requirePrivateWindowsDirectory(join(directory, "bunfig.toml"))).rejects.toThrow()
    await expect(requirePrivateWindowsDirectory(redirect)).rejects.toThrow()
    await expect(requirePrivateWindowsDirectory("\\\\server\\share\\folder")).rejects.toThrow()
  }, 20000)

  test.skipIf(process.platform !== "win32")("refuses both read and write shares by any other SID", async () => {
    for (const [sid, rights] of [["S-1-1-0", "ReadAndExecute"], ["S-1-5-32-545", "Modify"],
      ["S-1-5-21-1234-5678-9012-3456", "ReadAndExecute"]]) {
      const directory = root()
      await requirePrivateWindowsDirectory(directory)
      setupAcl({ action: "allow", path: directory, sid, rights })
      await expect(requirePrivateWindowsDirectory(directory)).rejects.toThrow()
      await expect(requirePrivateWindowsDirectory(directory, false)).rejects.toThrow()
      const portFile = join(directory, "must-not-publish.json")
      const refused = await output(start(directory, "--port-file", portFile))
      expect(refused.code).not.toBe(0)
      expect(refused.stdout).not.toContain("ready")
      expect(existsSync(portFile)).toBe(false)
    }
  }, 30000)

  test.skipIf(process.platform !== "win32")("protected ACL permits built-in Administrators but not nearby built-in Users", async () => {
    const directory = root()
    setupAcl({ action: "allow", path: directory, sid: "S-1-5-32-544", rights: "Modify" })
    const child = mkdtempSync(join(directory, "inherits-admin-"))
    const before = JSON.parse(setupAcl({ action: "inspect", path: directory }))
    expect(before.aces.some((ace: { sid: string; type: string }) => ace.sid === "S-1-5-32-544" && ace.type === "AccessAllowed")).toBe(true)
    await expect(requirePrivateWindowsDirectory(directory)).resolves.toBeUndefined()
    await expect(requirePrivateWindowsDirectory(child, false)).resolves.toBeUndefined()
    expect(JSON.parse(setupAcl({ action: "inspect", path: directory }))).toEqual(before)
    setupAcl({ action: "allow", path: directory, sid: "S-1-5-32-545", rights: "Modify" })
    await expect(requirePrivateWindowsDirectory(directory)).rejects.toThrow("its ACL allows S-1-5-32-545")
    await expect(requirePrivateWindowsDirectory(child, false)).rejects.toThrow("its ACL allows S-1-5-32-545")
  }, 20000)

  test.skipIf(process.platform !== "win32")("refuses a shared run folder before invoking Bun.serve", async () => {
    const hook = join(testArea(), "intercept.js")
    const loaded = join(testArea(), "intercept-loaded")
    const called = join(testArea(), "intercept-serve-called")
    writeFileSync(hook, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loaded)}, "loaded");\nBun.serve = () => { writeFileSync(${JSON.stringify(called)}, "called"); throw new Error("fixture test intercepted serve") }\n`)
    const control = root()
    const positive = await output(launch(control, ["--port-file", join(control, "control.json")], hook))
    expect(positive.code).not.toBe(0)
    expect(existsSync(loaded)).toBe(true)
    expect(existsSync(called)).toBe(true) // The interception can distinguish a real call.
    unlinkSync(loaded)
    unlinkSync(called)
    const shared = root()
    setupAcl({ action: "allow", path: shared, sid: "S-1-1-0", rights: "ReadAndExecute" })
    const refused = await output(launch(shared, ["--port-file", join(shared, "port.json")], hook))
    expect(refused.code).not.toBe(0)
    expect(existsSync(loaded)).toBe(true)
    expect(existsSync(called)).toBe(false)
    expect(existsSync(join(shared, "port.json"))).toBe(false)
  }, 20000)

  test.skipIf(process.platform !== "win32")("expires if the publication ACL check stalls after listening", async () => {
    const directory = root()
    const hook = join(testArea(), "stall-second-probe.js")
    const serving = join(testArea(), "stalled-test-serving")
    const stalled = join(testArea(), "stalled-test-second-probe")
    const portFile = join(directory, "must-not-publish.json")
    writeFileSync(hook, `import { writeFileSync } from "node:fs";\nconst spawn = Bun.spawn, serve = Bun.serve; let calls = 0;\nBun.spawn = (...args) => { if (++calls === 1) return spawn(...args); writeFileSync(${JSON.stringify(stalled)}, "stalled"); return { exited: new Promise(() => {}), stdout: new ReadableStream(), stderr: new ReadableStream(), kill() {} } };\nBun.serve = (...args) => { writeFileSync(${JSON.stringify(serving)}, "serving"); return serve(...args) }\n`)
    const result = await output(launch(directory, ["--port-file", portFile, "--exit-after", "4"], hook))
    expect(existsSync(serving)).toBe(true)
    expect(existsSync(stalled)).toBe(true)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("expired during startup")
    expect(result.stdout).not.toContain("ready")
    expect(existsSync(portFile)).toBe(false)
  }, 15000)

  test.skipIf(process.platform !== "win32")("expires if the initial ACL check stalls before listening", async () => {
    const directory = root()
    const hook = join(testArea(), "stall-first-probe.js")
    const serving = join(testArea(), "initial-stall-serving")
    const stalled = join(testArea(), "initial-stall-probe")
    const killed = join(testArea(), "initial-stall-killed")
    const portFile = join(directory, "must-not-publish.json")
    writeFileSync(hook, `import { writeFileSync } from "node:fs";\nBun.spawn = () => { writeFileSync(${JSON.stringify(stalled)}, "stalled"); return { exited: new Promise(() => {}), stdout: new ReadableStream(), stderr: new ReadableStream(), kill() { writeFileSync(${JSON.stringify(killed)}, "killed") } } };\nBun.serve = () => { writeFileSync(${JSON.stringify(serving)}, "serving"); throw new Error("unexpected listen") }\n`)
    const result = await output(launch(directory, ["--port-file", portFile, "--exit-after", "1"], hook))
    expect(existsSync(stalled)).toBe(true)
    expect(existsSync(killed)).toBe(true) // Only the fixture's own pending probe is terminated.
    expect(existsSync(serving)).toBe(false)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("expired during startup")
    expect(existsSync(portFile)).toBe(false)
  }, 15000)
})
