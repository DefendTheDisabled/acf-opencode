// ACF: CP-ocp-114 (Windows x64 NTFS custody, noninheritable exclusive handles and atomic publication).
export * as InterlinkNetworkStoreWin32 from "./store.win32.js"

import { dlopen, toBuffer } from "bun:ffi"
import { randomUUID } from "node:crypto"
import { dirname, isAbsolute } from "node:path"
import { BackendError, RepairRefused } from "./store.js"
import type { Backend, BackendControls, Release, Resolved } from "./store.js"

const invalid = 0xffffffffffffffffn
const readAccess = 0x80000000
const writeAccess = 0x40000000
const backup = 0x02000000
const noReparse = 0x00200000
const allAccess = 0x001f01ff
const readControl = 0x00020000
const writeDac = 0x00040000
const readAttributes = 0x00000080
const deleteAccess = 0x00010000
const traverse = 0x00000020
// DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL/WRITE, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES/EA. Create-only rights
// (FILE_ADD_FILE/ADD_SUBDIRECTORY) cannot replace an existing entry and stay allowed.
const ancestorChangeRights = 0x500d0150
const trustedAncestorSIDs = new Set([
  "S-1-5-18",
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
])

export function make(controls: BackendControls = {}): Backend {
  if (process.platform !== "win32" || process.arch !== "x64") throw new BackendError("runtime", "unsupported")
  // Keep the libraries alive with their closures; no native symbol survives a dlclose.
  const kernel = dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetHandleInformation: { args: ["u64", "ptr"], returns: "i32" },
    GetFinalPathNameByHandleW: { args: ["u64", "ptr", "u32", "u32"], returns: "u32" },
    GetFileInformationByHandle: { args: ["u64", "ptr"], returns: "i32" },
    GetVolumeInformationByHandleW: { args: ["u64", "ptr", "u32", "ptr", "ptr", "ptr", "ptr", "u32"], returns: "i32" },
    GetFileSizeEx: { args: ["u64", "ptr"], returns: "i32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    FlushFileBuffers: { args: ["u64"], returns: "i32" },
    MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    DeleteFileW: { args: ["ptr"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
    lstrlenW: { args: ["ptr"], returns: "i32" },
    LCMapStringEx: { args: ["ptr", "u32", "ptr", "i32", "ptr", "i32", "ptr", "ptr", "u64"], returns: "i32" },
  })
  const security = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityInfo: { args: ["u64", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetSecurityInfo: { args: ["u64", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetSecurityDescriptorDacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorControl: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    GetAclInformation: { args: ["ptr", "ptr", "u32", "u32"], returns: "i32" },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  })
  const k = kernel.symbols
  const s = security.symbols
  const error = (operation: string, phase: "before" | "uncertain" = "before") =>
    new BackendError(operation, k.GetLastError(), phase)
  const wide = (value: string) => {
    if (!value.isWellFormed() || value.includes("\0") || !isAbsolute(value)) throw new BackendError("path", "invalid")
    return Buffer.from(`${value}\0`, "utf16le")
  }
  const close = (handle: bigint) => {
    if (k.CloseHandle(handle) === 0) throw error("close")
  }
  // The system's file-system case rule (LCMAP_UPPERCASE without linguistic casing), the one ordinal case-insensitive
  // comparison uses: one unit for one unit, so ß stays ß. A comparison key only; nothing is opened by it.
  const invariantLocale = Buffer.from("\0", "utf16le")
  const fold = (value: string) => {
    const source = Buffer.from(value, "utf16le")
    const folded = Buffer.alloc(source.byteLength)
    const count = k.LCMapStringEx(invariantLocale, 0x200, source, value.length, folded, value.length, null, null, 0n)
    if (count !== value.length) throw error("case-fold")
    return folded.toString("utf16le")
  }
  const noninherited = (handle: bigint) => {
    const flags = new Uint32Array(1)
    if (k.GetHandleInformation(handle, flags) === 0) throw error("handle-flags")
    if ((flags[0] & 1) !== 0) throw new BackendError("handle-flags", "inherited")
  }
  const sidText = (sid: bigint): string => {
    const output = new BigUint64Array(1)
    if (s.ConvertSidToStringSidW(sid, output) === 0) throw error("sid")
    try {
      const length = k.lstrlenW(output[0])
      if (length < 1 || length > 183) throw new BackendError("sid", "length")
      return toBuffer(output[0], 0, length * 2).toString("utf16le")
    } finally {
      k.LocalFree(output[0])
    }
  }
  const token = new BigUint64Array(1)
  if (s.OpenProcessToken(invalid, 8, token) === 0) throw error("token")
  const owner = (() => {
    try {
      const length = new Uint32Array(1)
      s.GetTokenInformation(token[0], 1, null, 0, length)
      if (length[0] < 16 || length[0] > 65536) throw new BackendError("token", "size")
      const user = Buffer.alloc(length[0])
      if (s.GetTokenInformation(token[0], 1, user, user.byteLength, length) === 0) throw error("token-user")
      return sidText(user.readBigUInt64LE(0))
    } finally {
      close(token[0])
    }
  })()

  const descriptor = (directory: boolean) => {
    const output = new BigUint64Array(1)
    const source = Buffer.from(
      `O:${owner}D:P(A;${directory ? "OICI" : ""};FA;;;SY)(A;${directory ? "OICI" : ""};FA;;;${owner})\0`,
      "utf16le",
    )
    if (s.ConvertStringSecurityDescriptorToSecurityDescriptorW(source, 1, output, null) === 0)
      throw error("security-descriptor")
    return output[0]
  }
  const attributes = (descriptor: bigint) => {
    const value = Buffer.alloc(24)
    value.writeUInt32LE(24, 0)
    value.writeBigUInt64LE(descriptor, 8)
    // bInheritHandle at16 stays zero.
    return value
  }
  const info = (handle: bigint) => {
    const result = Buffer.alloc(52)
    if (k.GetFileInformationByHandle(handle, result) === 0) throw error("file-info")
    if ((result.readUInt32LE(0) & 0x400) !== 0) throw new BackendError("file-info", "reparse-point")
    return result
  }
  const ntfs = (handle: bigint) => {
    const filesystem = Buffer.alloc(64)
    if (k.GetVolumeInformationByHandleW(handle, null, 0, null, null, null, filesystem, 32) === 0)
      throw error("volume-info")
    if (filesystem.toString("utf16le").split("\0", 1)[0] !== "NTFS") throw new BackendError("filesystem", "unsupported")
  }
  const privateHandle = (handle: bigint, directory: boolean) => {
    noninherited(handle)
    const file = info(handle)
    if (((file.readUInt32LE(0) & 0x10) !== 0) !== directory || (!directory && file.readUInt32LE(40) !== 1))
      throw new BackendError("file-info", "kind-or-links")
    const actualOwner = new BigUint64Array(1)
    const dacl = new BigUint64Array(1)
    const sd = new BigUint64Array(1)
    const status = s.GetSecurityInfo(handle, 1, 5, actualOwner, null, dacl, null, sd)
    if (status !== 0) throw new BackendError("security-readback", status)
    try {
      const control = new Uint16Array(1)
      const revision = new Uint32Array(1)
      if (s.GetSecurityDescriptorControl(sd[0], control, revision) === 0) throw error("security-control")
      if (actualOwner[0] === 0n || dacl[0] === 0n || (control[0] & 0x1000) === 0 || sidText(actualOwner[0]) !== owner)
        throw new BackendError("security-readback", "owner-or-protection")
      const acl = Buffer.alloc(12)
      if (s.GetAclInformation(dacl[0], acl, 12, 2) === 0) throw error("acl-info")
      if (acl.readUInt32LE(0) !== 2) throw new BackendError("security-readback", "ace-count")
      const seen = new Set<string>()
      for (let index = 0; index < 2; index++) {
        const pointer = new BigUint64Array(1)
        if (s.GetAce(dacl[0], index, pointer) === 0) throw error("ace")
        const header = toBuffer(pointer[0], 0, 8)
        if (
          header[0] !== 0 ||
          header[1] !== (directory ? 3 : 0) ||
          header.readUInt16LE(2) < 12 ||
          header.readUInt32LE(4) !== allAccess
        )
          throw new BackendError("security-readback", "ace-shape")
        seen.add(sidText(pointer[0] + 8n))
      }
      if (seen.size !== 2 || !seen.has(owner) || !seen.has("S-1-5-18"))
        throw new BackendError("security-readback", "ace-principals")
    } finally {
      k.LocalFree(sd[0])
    }
  }
  const open = (
    path: string,
    access: number,
    share: number,
    creation: number,
    flags: number,
    sd: bigint | null = null,
  ) => {
    const handle = k.CreateFileW(wide(path), access, share, sd === null ? null : attributes(sd), creation, flags, 0n)
    if (handle === invalid || handle === 0n) throw error("open")
    try {
      if (share === 0 && creation === 4) controls.cut?.("lock-acquired")
      noninherited(handle)
      return handle
    } catch (cause) {
      close(handle)
      throw cause
    }
  }
  const fileID = (file: Buffer) =>
    `${file.readUInt32LE(28)}:${file.readBigUInt64LE(4)}:${file.readUInt32LE(44)}:${file.readUInt32LE(48)}`
  const stageSize = (file: Buffer) => (BigInt(file.readUInt32LE(32)) << 32n) | BigInt(file.readUInt32LE(36))
  const stageMetadata = (file: Buffer) =>
    `${fileID(file)}:${stageSize(file)}:${file.readBigUInt64LE(20)}:${file.readUInt32LE(40)}`

  function repairSecurity<A>(handle: bigint, path: string, check: (sid: string, dacl: bigint) => A) {
    const actualOwner = new BigUint64Array(1)
    const dacl = new BigUint64Array(1)
    const sd = new BigUint64Array(1)
    const status = s.GetSecurityInfo(handle, 1, 5, actualOwner, null, dacl, null, sd)
    if (status !== 0) throw new RepairRefused(path, "owner and permissions could not be verified")
    try {
      if (actualOwner[0] === 0n) throw new RepairRefused(path, "unknown owner")
      return check(sidText(actualOwner[0]), dacl[0])
    } finally {
      k.LocalFree(sd[0])
    }
  }

  function safeAncestor(handle: bigint, path: string) {
    repairSecurity(handle, path, (sid, dacl) => {
      // SIDs, never localized names: this user, SYSTEM, Administrators and TrustedInstaller (the usual volume-root
      // owner). Each can already take over this user's files, so trusting them adds no new principal.
      const trusted = (id: string) => id === owner || trustedAncestorSIDs.has(id)
      if (!trusted(sid)) throw new RepairRefused(path, "wrong ancestor owner")
      const details = Buffer.alloc(12)
      if (!dacl || s.GetAclInformation(dacl, details, 12, 2) === 0)
        throw new RepairRefused(path, "uncertain ancestor DACL")
      for (let index = 0; index < details.readUInt32LE(0); index++) {
        const pointer = new BigUint64Array(1)
        if (s.GetAce(dacl, index, pointer) === 0) throw new RepairRefused(path, "unreadable ancestor ACE")
        const ace = toBuffer(pointer[0], 0, 8)
        if ((ace[1] & 8) !== 0 || ace[0] === 1) continue // Inherit-only, or an access denial.
        if (ace[0] !== 0 || ace.readUInt16LE(2) < 12) throw new RepairRefused(path, "uncertain ancestor ACE")
        if ((ace.readUInt32LE(4) & ancestorChangeRights) !== 0 && !trusted(sidText(pointer[0] + 8n)))
          throw new RepairRefused(path, "other accounts can write to the ancestor")
      }
    })
  }

  return {
    close() {
      // No directory or transient IO handles are retained. FFI libraries stay loaded for process lifetime.
    },
    canonical(path): Resolved {
      // Following aliases is deliberate for home folders; private opens below refuse reparse points.
      const handle = open(path, 0, 7, 3, backup)
      try {
        const file = info(handle)
        if ((file.readUInt32LE(0) & 0x10) === 0) throw new BackendError("binding", "not-directory")
        ntfs(handle)
        const name = Buffer.alloc(65536)
        const length = k.GetFinalPathNameByHandleW(handle, name, 32768, 1)
        if (length === 0 || length >= 32768) throw error("canonical-path")
        // The handle's own spelling of each name (as stored, whatever case was asked for) is the one opened again.
        const finalPath = name
          .subarray(0, length * 2)
          .toString("utf16le")
          .replace(/\\+$/, "")
        return {
          finalPath,
          canonicalPath: fold(finalPath),
          platformObjectIdentity: {
            platform: "win32",
            volume: file.readUInt32LE(28).toString(16).padStart(8, "0"),
            fileID: `${file.readUInt32LE(44).toString(16).padStart(8, "0")}${file.readUInt32LE(48).toString(16).padStart(8, "0")}`,
            birth: file.readBigUInt64LE(4).toString(),
          },
        }
      } finally {
        close(handle)
      }
    },
    directory(path, create) {
      if (create) {
        const sd = descriptor(true)
        try {
          if (k.CreateDirectoryW(wide(path), attributes(sd)) === 0) {
            const code = k.GetLastError()
            if (code !== 183) throw new BackendError("mkdir", code)
          }
        } finally {
          k.LocalFree(sd)
        }
      }
      const handle = open(path, readAccess, 7, 3, backup | noReparse)
      try {
        ntfs(handle)
        privateHandle(handle, true)
      } finally {
        close(handle)
      }
    },
    read(path, maxBytes) {
      controls.cut?.("before-read")
      const handle = open(path, readAccess, 7, 3, noReparse)
      try {
        privateHandle(handle, false)
        const size = new BigInt64Array(1)
        if (k.GetFileSizeEx(handle, size) === 0) throw error("size")
        if (size[0] < 0n || size[0] > BigInt(maxBytes)) throw new BackendError("read", "oversize")
        const bytes = Buffer.alloc(Number(size[0]) + 1)
        let offset = 0
        while (offset < bytes.byteLength) {
          const count = new Uint32Array(1)
          if (k.ReadFile(handle, bytes.subarray(offset), bytes.byteLength - offset, count, null) === 0)
            throw error("read")
          if (count[0] === 0) break
          offset += count[0]
        }
        if (BigInt(offset) !== size[0]) throw new BackendError("read", "changed-size")
        controls.cut?.("after-read")
        return bytes.subarray(0, offset)
      } finally {
        close(handle)
      }
    },
    write(path, bytes, replace) {
      const temp = `${path}.tmp.${randomUUID()}`
      const tempName = wide(temp)
      let created = false
      try {
        const sd = descriptor(false)
        const handle = (() => {
          try {
            return open(temp, readAccess | writeAccess, 0, 1, 0x80 | noReparse, sd)
          } finally {
            k.LocalFree(sd)
          }
        })()
        created = true
        try {
          privateHandle(handle, false)
          let offset = 0
          while (offset < bytes.byteLength) {
            const count = new Uint32Array(1)
            if (k.WriteFile(handle, bytes.subarray(offset), bytes.byteLength - offset, count, null) === 0)
              throw error("write")
            if (count[0] === 0) throw new BackendError("write", "no-progress")
            offset += count[0]
          }
          if (k.FlushFileBuffers(handle) === 0) throw error("flush")
        } finally {
          close(handle)
        }
        controls.cut?.("before-replace")
        if (k.MoveFileExW(tempName, wide(path), 8 | (replace ? 1 : 0)) === 0) {
          const code = k.GetLastError()
          throw new BackendError("replace", code, !replace && (code === 80 || code === 183) ? "before" : "uncertain")
        }
        try {
          controls.cut?.("after-replace")
        } catch {
          throw new BackendError("replace", "post-publication", "uncertain")
        }
      } catch (cause) {
        // Only this call's unreferenced unique temp, best effort; never retract the destination or collect orphans.
        if (created) k.DeleteFileW(tempName)
        throw cause
      }
    },
    stageAddress(path) {
      // Deny renaming the private parent while its stage is lent; the stage itself is a new protected file.
      const directory = open(dirname(path), readAccess, 3, 3, backup | noReparse)
      const temp = `${path}.tmp.${randomUUID()}`
      const name = wide(temp)
      let writer: bigint | undefined
      let witness: bigint | undefined
      let original: string | undefined
      let sealed: string | undefined
      let replaced = false
      const closeWriter = () => {
        const handle = writer
        writer = undefined
        if (handle !== undefined) close(handle)
      }
      const closeWitness = () => {
        const handle = witness
        witness = undefined
        if (handle !== undefined) close(handle)
      }
      const dispose = () => {
        try {
          closeWriter()
          if (!replaced && original !== undefined) {
            try {
              const linked = open(temp, 0, 1 | 4, 3, noReparse)
              try {
                if (fileID(info(linked)) === original) k.DeleteFileW(name)
              } finally {
                close(linked)
              }
            } catch {
              /* A missing or unproved name is not ours to clean. */
            }
          }
        } finally {
          try {
            closeWitness()
          } finally {
            close(directory)
          }
        }
      }
      try {
        ntfs(directory)
        privateHandle(directory, true)
        const sd = descriptor(false)
        try {
          writer = open(temp, readAccess | writeAccess, 0, 1, 0x80 | noReparse, sd)
        } finally {
          k.LocalFree(sd)
        }
        original = fileID(info(writer))
        privateHandle(writer, false)
        return {
          handle: writer,
          seal(size) {
            closeWriter()
            // The writing handle stayed exclusive through the worker's flush and actual exit. This witness
            // denies new writes and shares DELETE for the already-qualified atomic write-through rename.
            witness = open(temp, readAccess, 1 | 4, 3, noReparse)
            privateHandle(witness, false)
            const file = info(witness)
            if (fileID(file) !== original || stageSize(file) !== BigInt(size))
              throw new BackendError("stage-identity", "invalid")
            sealed = stageMetadata(file)
          },
          replace() {
            let attempted = false
            try {
              try {
                const linked = open(temp, 0, 1 | 4, 3, noReparse)
                try {
                  if (sealed === undefined || stageMetadata(info(linked)) !== sealed)
                    throw new BackendError("stage-identity", "changed")
                  controls.cut?.("before-replace")
                  const target = wide(path)
                  attempted = true
                  if (k.MoveFileExW(name, target, 8 | 1) === 0) throw error("replace", "uncertain")
                  replaced = true
                } finally {
                  close(linked)
                }
                controls.cut?.("after-replace")
              } finally {
                // After rename this handle refers to the live registry. Close it before another writer acquires the guard.
                closeWitness()
              }
            } catch (cause) {
              if (attempted && !(cause instanceof BackendError && cause.phase === "uncertain"))
                throw new BackendError("replace", "post-publication", "uncertain")
              throw cause
            }
          },
          flushDirectory: () => Promise.resolve(),
          dispose,
        }
      } catch (cause) {
        dispose()
        throw cause
      }
    },
    lock(path, createLock = true): Release | null {
      const sd = descriptor(false)
      const handle = (() => {
        try {
          // This is the W1-qualified nonblocking, exclusive-open primitive, not a PID/TTL lock.
          return open(path, readAccess | writeAccess, 0, createLock ? 4 : 3, noReparse, sd)
        } catch (cause) {
          if (cause instanceof BackendError && (cause.code === 32 || cause.code === 33)) return null
          throw cause
        } finally {
          k.LocalFree(sd)
        }
      })()
      if (handle === null) return null
      try {
        privateHandle(handle, false)
      } catch (cause) {
        close(handle)
        throw cause
      }
      let released = false
      return () => {
        if (released) return
        close(handle)
        released = true
      }
    },
    checkAncestors(path) {
      for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
        let handle: bigint
        try {
          handle = open(ancestor, readControl, 7, 3, backup | noReparse)
        } catch {
          throw new RepairRefused(ancestor, "unavailable ancestor")
        }
        try {
          try {
            info(handle)
            ntfs(handle)
          } catch {
            throw new RepairRefused(ancestor, "reparse point or unqualified ancestor object")
          }
          safeAncestor(handle, ancestor)
        } finally {
          close(handle)
        }
        if (dirname(ancestor) === ancestor) break
      }
    },
    repairFile(path) {
      let handle: bigint
      let changed = false
      try {
        // Metadata rights, never key data. DELETE (granted through the protected parent's delete-child right) makes the
        // unshared open exclude any other delete, rename or data open until readback: metadata-only access records no
        // share access, so it would not. A DACL that lost the owner's own read stays repairable.
        handle = open(path, readControl | writeDac | readAttributes | deleteAccess, 0, 3, backup | noReparse)
      } catch {
        throw new RepairRefused(path, "cannot hold the exact file for ACL repair")
      }
      try {
        let file: Buffer
        try {
          file = info(handle)
          ntfs(handle)
        } catch {
          throw new RepairRefused(path, "reparse point or unqualified file object")
        }
        if (file.readUInt32LE(0) & 0x10) throw new RepairRefused(path, "not a regular file")
        if (file.readUInt32LE(40) !== 1) throw new RepairRefused(path, "hard link")
        controls.cut?.("repair-held")
        repairSecurity(handle, path, (sid) => {
          if (sid !== owner) throw new RepairRefused(path, "wrong owner")
        })
        try {
          privateHandle(handle, false)
          return false
        } catch (cause) {
          if (
            !(cause instanceof BackendError) ||
            cause.operation !== "security-readback" ||
            typeof cause.code !== "string"
          )
            throw cause
        }
        const sd = descriptor(false)
        try {
          const acl = new BigUint64Array(1)
          if (s.GetSecurityDescriptorDacl(sd, new Uint32Array(1), acl, new Uint32Array(1)) === 0 || !acl[0])
            throw error("repair-descriptor")
          // Owner unchanged; protect this file's DACL. No directory ACE propagation or takeover.
          const status = s.SetSecurityInfo(handle, 1, 0x80000004, null, null, acl[0], null)
          if (status !== 0) throw new BackendError("repair-dacl", status)
          changed = true
        } finally {
          k.LocalFree(sd)
        }
        try {
          privateHandle(handle, false)
        } catch {
          throw new RepairRefused(path, "its permissions changed but the private readback did not verify", true)
        }
        return true
      } finally {
        try {
          close(handle)
        } catch (cause) {
          // A cleanup failure must not erase the record that this file's permissions already changed.
          if (changed) throw new RepairRefused(path, "its permissions changed but its handle could not be closed", true)
          throw cause
        }
      }
    },
    holdParent(path) {
      // Another account's create-file right lets it turn an EMPTY folder into a junction. A traverse open that refuses
      // write and delete sharing keeps that open, and any rename of the folder, out from before the walk until the vault
      // exists inside; it reads no data.
      let handle: bigint
      try {
        handle = open(path, traverse | readControl, 1, 3, backup | noReparse)
      } catch {
        throw new RepairRefused(path, "the folder could not be held against change")
      }
      try {
        const file = info(handle)
        ntfs(handle)
        if ((file.readUInt32LE(0) & 0x10) === 0) throw new BackendError("binding", "not-directory")
      } catch {
        close(handle)
        throw new RepairRefused(path, "reparse point or unqualified folder object")
      }
      let released = false
      return () => {
        if (released) return
        released = true
        close(handle)
      }
    },
  }
}
