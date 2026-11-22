// ACF: CP-ocp-114 (independent permission damage and observation for N-T-HELPER; never the SUT's own writer).
// Windows uses icacls (SID-only grants, DACL read back as SDDL); Linux uses chmod and the raw POSIX ACL xattr.
import { dlopen } from "bun:ffi"
import { createHash, randomUUID } from "node:crypto"
import { chmod, readFile, rm, stat } from "node:fs/promises"
import { join } from "node:path"

export type Damage = "wide" | "inherit" | "owner-lost" | "acl"
/** Damage the owner can still repair through an opened handle; "owner-lost" is the refused opposite. */
export const damages: readonly Damage[] = process.platform === "win32" ? ["wide", "inherit"] : ["wide", "acl"]
export type Observation =
  | { platform: "win32"; protected: boolean; aces: string[] }
  | { platform: "linux"; uid: number; mode: number; acl: boolean }

/** BUILTIN\Users by SID; icacls accepts the leading asterisk form for SIDs. */
export const USERS = "*S-1-5-32-545"

function run(argv: string[]) {
  const child = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" })
  if (child.exitCode !== 0) throw new Error(`${argv[0]} exited ${child.exitCode}: ${child.stderr.toString().trim()}`)
  return child.stdout.toString()
}

let userSID: string | undefined
export function owner() {
  if (process.platform !== "win32") return String(process.geteuid?.())
  // The CSV SID column is locale-independent; the account name is not used.
  userSID ??= /"(S-1-5-[0-9-]+)"\s*$/.exec(run(["whoami", "/user", "/fo", "csv", "/nh"]).trim())?.[1]
  if (!userSID) throw new Error("Could not read the current user SID")
  return userSID
}

/** icacls: grant, deny or remove one ACE for BUILTIN\Users by SID. */
export function icacls(path: string, ...args: string[]) {
  run(["icacls", path, ...args])
}
export const users = (rights: string) => `${USERS}:${rights}`

const openLibc = () =>
  dlopen("libc.so.6", {
    setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    listxattr: { args: ["ptr", "ptr", "u64"], returns: "i64" },
  }).symbols
let libc: ReturnType<typeof openLibc> | undefined
const xattr = () => (libc ??= openLibc())
const cstring = (value: string) => Buffer.from(`${value}\0`)

/** A version-2 access ACL granting UID 65534 read, with a matching mask: an extended grant beyond owner-only. */
function namedReadACL() {
  const entries: [number, number, number][] = [
    [0x01, 6, 0xffffffff],
    [0x02, 4, 65534],
    [0x04, 0, 0xffffffff],
    [0x10, 4, 0xffffffff],
    [0x20, 0, 0xffffffff],
  ]
  const value = Buffer.alloc(4 + entries.length * 8)
  value.writeUInt32LE(2, 0)
  entries.forEach(([tag, perm, id], index) => {
    value.writeUInt16LE(tag, 4 + index * 8)
    value.writeUInt16LE(perm, 6 + index * 8)
    value.writeUInt32LE(id, 8 + index * 8)
  })
  return value
}

export async function observe(path: string): Promise<Observation> {
  if (process.platform === "win32") {
    const saved = `${path}.acl-${randomUUID()}.txt`
    try {
      run(["icacls", path, "/save", saved])
      const text = new TextDecoder("utf-16le").decode(await readFile(saved)).replace(/^\uFEFF/, "")
      const sddl = text.split(/\r?\n/)[1]?.trim() ?? ""
      const match = /^D:([A-Z]*)((?:\([^)]*\))*)$/.exec(sddl)
      if (!match) throw new Error(`Unexpected icacls DACL: ${sddl}`)
      return { platform: "win32", protected: match[1].includes("P"), aces: (match[2].match(/\([^)]*\)/g) ?? []).sort() }
    } finally {
      await rm(saved, { force: true })
    }
  }
  const value = await stat(path)
  const size = xattr().listxattr(cstring(path), null, 0n)
  let acl = false
  if (size > 0n) {
    const names = Buffer.alloc(Number(size))
    xattr().listxattr(cstring(path), names, size)
    acl = names.toString().split("\0").includes("system.posix_acl_access")
  }
  return { platform: "linux", uid: value.uid, mode: value.mode & 0o7777, acl }
}

export function isPrivate(value: Observation, directory = false) {
  if (value.platform === "linux")
    return value.uid === process.geteuid?.() && value.mode === (directory ? 0o700 : 0o600) && !value.acl
  const flags = directory ? "OICI" : ""
  return (
    value.protected &&
    JSON.stringify(value.aces) === JSON.stringify([`(A;${flags};FA;;;${owner()})`, `(A;${flags};FA;;;SY)`].sort())
  )
}

export async function damage(path: string, kind: Damage) {
  if (process.platform === "win32") {
    if (kind === "wide") icacls(path, "/grant", users("(R)"))
    else if (kind === "inherit") icacls(path, "/inheritance:e")
    else if (kind === "owner-lost") {
      // BUILTIN\Guests, which this token is not in: afterwards the owner has only implicit READ_CONTROL/WRITE_DAC,
      // and CreateFileW's added SYNCHRONIZE cannot be granted, so no handle can be opened.
      icacls(path, "/grant", "*S-1-5-32-546:(R)")
      icacls(path, "/remove:g", `*${owner()}`)
    } else throw new Error(`No Windows damage named ${kind}`)
    return
  }
  if (kind === "wide") await chmod(path, 0o644)
  else if (kind === "owner-lost") await chmod(path, 0o000)
  else if (kind === "acl") {
    const value = namedReadACL()
    if (xattr().setxattr(cstring(path), cstring("system.posix_acl_access"), value, BigInt(value.byteLength), 0) !== 0)
      throw new Error("Could not set the fixture POSIX ACL")
  } else throw new Error(`No Linux damage named ${kind}`)
}

/** Let another account rename or replace entries of a directory (Users write on Windows, other-write on Linux). */
export async function widenDirectory(path: string) {
  if (process.platform === "win32") icacls(path, "/grant", users("(W)"))
  else await chmod(path, 0o757)
}

export function leaseFile(vault: string, canonicalHome: string) {
  const name = createHash("sha256").update("opencode-interlink-home-lease-v1\0").update(canonicalHome).digest("hex")
  return join(vault, "leases", `${name}.lock`)
}

/**
 * Windows only: open an existing folder for FILE_WRITE_DATA (a folder's create-file right), as another account holding
 * that right would before setting a mount point. Returns 0 when the open succeeds, else the Win32 error code.
 */
export function writeDataOpen(folder: string): number {
  const k = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  })
  try {
    const name = Buffer.from(`${folder}\0`, "utf16le")
    const handle = k.symbols.CreateFileW(name, 0x2, 7, null, 3, 0x02000000 | 0x00200000, 0n)
    if (handle === 0xffffffffffffffffn) return k.symbols.GetLastError()
    k.symbols.CloseHandle(handle)
    return 0
  } finally {
    k.close()
  }
}
