// ACF: CP-ocp-114 (Linux x64 ext4 identity, close-on-exec guards and directory-fsynced publication).
export * as InterlinkNetworkStorePosix from "./store.posix.js"

import { dlopen, read } from "bun:ffi"
import { randomUUID } from "node:crypto"
import { fsync } from "node:fs"
import { basename, dirname, isAbsolute, normalize } from "node:path"
import { BackendError, RepairRefused } from "./store.js"
import type { Backend, BackendControls, BoundObject, Release } from "./store.js"

const create = 0o100
const exclusive = 0o200
const directory = 0o200000
const nofollow = 0o400000
const cloexec = 0o2000000

export function make(controls: BackendControls = {}): Backend {
  if (process.platform !== "linux" || process.arch !== "x64") throw new BackendError("runtime", "unsupported")
  const library = dlopen("libc.so.6", {
    open: { args: ["ptr", "i32", "u32"], returns: "i32" },
    openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    read: { args: ["i32", "ptr", "u64"], returns: "i64" },
    write: { args: ["i32", "ptr", "u64"], returns: "i64" },
    readlink: { args: ["ptr", "ptr", "u64"], returns: "i64" },
    fsync: { args: ["i32"], returns: "i32" },
    flock: { args: ["i32", "i32"], returns: "i32" },
    fcntl: { args: ["i32", "i32"], returns: "i32" },
    mkdir: { args: ["ptr", "u32"], returns: "i32" },
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    statx: { args: ["i32", "ptr", "i32", "u32", "ptr"], returns: "i32" },
    fstatfs: { args: ["i32", "ptr"], returns: "i32" },
    ioctl: { args: ["i32", "u64", "ptr"], returns: "i32" },
    flistxattr: { args: ["i32", "ptr", "u64"], returns: "i64" },
    fchmod: { args: ["i32", "u32"], returns: "i32" },
    fremovexattr: { args: ["i32", "ptr"], returns: "i32" },
    geteuid: { args: [], returns: "u32" },
    __errno_location: { args: [], returns: "ptr" },
  })
  const native = library.symbols
  const directories = new Map<string, { fd: number; canonical: string }>()
  const errno = () => {
    const pointer = native.__errno_location()
    if (pointer === null) throw new BackendError("errno", "unavailable")
    return read.i32(pointer)
  }
  const fail = (operation: string, phase: "before" | "uncertain" = "before") =>
    new BackendError(operation, errno(), phase)
  const bytes = (value: string) => {
    if (!value.isWellFormed() || value.includes("\0")) throw new BackendError("path", "invalid")
    return Buffer.from(`${value}\0`)
  }
  const pathBytes = (value: string) => {
    if (!isAbsolute(value)) throw new BackendError("path", "relative")
    return bytes(value)
  }
  const close = (fd: number) => {
    // Linux releases the descriptor even when close returns EINTR: never retry a potentially reused number.
    if (native.close(fd) !== 0) {
      const code = errno()
      if (code !== 4) throw new BackendError("close", code)
    }
  }
  const stat = (fd: number) => {
    const value = Buffer.alloc(256)
    if (native.statx(fd, bytes(""), 0x1000, 0xfff, value) !== 0) throw fail("statx")
    return value
  }
  const canonical = (fd: number) => {
    const value = Buffer.alloc(4096)
    const count = native.readlink(bytes(`/proc/self/fd/${fd}`), value, BigInt(value.byteLength))
    if (count < 0n) throw fail("canonical-path")
    if (count === 0n || count >= BigInt(value.byteLength)) throw new BackendError("canonical-path", "size")
    const result = new TextDecoder("utf-8", { fatal: true }).decode(value.subarray(0, Number(count)))
    // procfs marks an unlinked folder with this suffix, which a live name could also end with: not proved current.
    if (!isAbsolute(result) || result.endsWith(" (deleted)"))
      throw new BackendError("canonical-path", "not-proved-current")
    return result
  }
  const noninherited = (fd: number) => {
    const flags = native.fcntl(fd, 1)
    if (flags < 0) throw fail("descriptor-flags")
    if ((flags & 1) === 0) throw new BackendError("descriptor-flags", "inherited")
  }
  const privateFD = (fd: number, dir: boolean) => {
    noninherited(fd)
    const value = stat(fd)
    const mode = value.readUInt16LE(28)
    if (
      value.readUInt32LE(20) !== native.geteuid() ||
      (mode & 0o170000) !== (dir ? 0o40000 : 0o100000) ||
      (mode & 0o7777) !== (dir ? 0o700 : 0o600) ||
      (!dir && value.readUInt32LE(16) !== 1)
    )
      throw new BackendError("permissions", "owner-mode-kind-or-links")
    const length = native.flistxattr(fd, null, 0n)
    if (length < 0n) throw fail("acl-readback")
    if (length > 65536n) throw new BackendError("acl-readback", "size")
    if (length > 0n) {
      const names = Buffer.alloc(Number(length))
      if (native.flistxattr(fd, names, length) !== length) throw fail("acl-readback")
      if (
        names
          .toString()
          .split("\0")
          .some((name) => name === "system.posix_acl_access" || name === "system.posix_acl_default")
      )
        throw new BackendError("acl-readback", "extended-acl")
    }
    return value
  }
  const identity = (fd: number): BoundObject => {
    noninherited(fd)
    const value = stat(fd)
    const filesystem = Buffer.alloc(128)
    if (native.fstatfs(fd, filesystem) !== 0) throw fail("filesystem")
    if (filesystem.readBigInt64LE(0) !== 0xef53n || (value.readUInt32LE(0) & 0x800) === 0)
      throw new BackendError("binding", "unsupported-filesystem-or-birth")
    if ((value.readUInt16LE(28) & 0o170000) !== 0o40000) throw new BackendError("binding", "not-directory")
    const generation = new Uint32Array(2)
    if (native.ioctl(fd, 0x80087601n, generation) !== 0) throw fail("inode-generation")
    return {
      canonicalPath: canonical(fd),
      platformObjectIdentity: {
        platform: "linux",
        filesystem: `${filesystem.readUInt32LE(56).toString(16).padStart(8, "0")}${filesystem.readUInt32LE(60).toString(16).padStart(8, "0")}`,
        inode: value.readBigUInt64LE(32).toString(),
        generation: generation[0].toString(),
        birth: `${value.readBigInt64LE(80)}:${value.readUInt32LE(88)}`,
      },
    }
  }
  const parent = (path: string) => {
    pathBytes(path)
    const held = directories.get(normalize(dirname(path)))
    if (!held || canonical(held.fd) !== held.canonical) throw new BackendError("private-parent", "unavailable-or-moved")
    const name = basename(path)
    if (!name || name === "." || name === "..") throw new BackendError("private-path", "invalid")
    return { fd: held.fd, name }
  }
  const openPrivate = (path: string, flags: number) => {
    const target = parent(path)
    const fd = native.openat(target.fd, bytes(target.name), flags | cloexec | nofollow, 0o600)
    if (fd < 0) throw fail("open")
    try {
      privateFD(fd, false)
      return fd
    } catch (cause) {
      close(fd)
      throw cause
    }
  }
  const fileID = (value: Buffer) => `${value.readBigUInt64LE(32)}:${value.readBigInt64LE(80)}:${value.readUInt32LE(88)}`
  const stageMetadata = (value: Buffer) =>
    `${fileID(value)}:${value.readBigUInt64LE(40)}:${value.readBigInt64LE(96)}:${value.readUInt32LE(104)}:${value.readBigInt64LE(112)}:${value.readUInt32LE(120)}:${value.readUInt16LE(28)}:${value.readUInt32LE(20)}:${value.readUInt32LE(16)}`

  return {
    close() {
      for (const held of directories.values()) close(held.fd)
      directories.clear()
    },
    canonical(path) {
      const fd = native.open(pathBytes(path), directory | cloexec, 0)
      if (fd < 0) throw fail("binding-open")
      try {
        return identity(fd)
      } finally {
        close(fd)
      }
    },
    directory(path, make) {
      if (make && native.mkdir(pathBytes(path), 0o700) !== 0) {
        const code = errno()
        if (code !== 17) throw new BackendError("mkdir", code)
      }
      const fd = native.open(pathBytes(path), directory | cloexec | nofollow, 0)
      if (fd < 0) throw fail("directory-open")
      try {
        privateFD(fd, true)
        const bound = identity(fd)
        const previous = directories.get(normalize(path))
        if (previous) close(previous.fd)
        directories.set(normalize(path), { fd, canonical: bound.canonicalPath })
      } catch (cause) {
        close(fd)
        throw cause
      }
    },
    read(path, maxBytes) {
      controls.cut?.("before-read")
      const fd = openPrivate(path, 0)
      try {
        const size = stat(fd).readBigUInt64LE(40)
        if (size > BigInt(maxBytes)) throw new BackendError("read", "oversize")
        const value = Buffer.alloc(Number(size) + 1)
        let offset = 0
        while (offset < value.byteLength) {
          const count = native.read(fd, value.subarray(offset), BigInt(value.byteLength - offset))
          if (count < 0n) {
            const code = errno()
            if (code === 4) continue
            throw new BackendError("read", code)
          }
          if (count === 0n) break
          offset += Number(count)
        }
        if (BigInt(offset) !== size) throw new BackendError("read", "changed-size")
        controls.cut?.("after-read")
        return value.subarray(0, offset)
      } finally {
        close(fd)
      }
    },
    write(path, value, replace) {
      const target = parent(path)
      const temp = `${target.name}.tmp.${randomUUID()}`
      let created = false
      try {
        const fd = native.openat(target.fd, bytes(temp), 1 | create | exclusive | cloexec | nofollow, 0o600)
        if (fd < 0) throw fail("temp-open")
        created = true
        try {
          privateFD(fd, false)
          let offset = 0
          while (offset < value.byteLength) {
            const count = native.write(fd, value.subarray(offset), BigInt(value.byteLength - offset))
            if (count < 0n) {
              const code = errno()
              if (code === 4) continue
              throw new BackendError("write", code)
            }
            if (count === 0n) throw new BackendError("write", "no-progress")
            offset += Number(count)
          }
          if (native.fsync(fd) !== 0) throw fail("flush")
        } finally {
          close(fd)
        }
        controls.cut?.("before-replace")
        if (native.renameat2(target.fd, bytes(temp), target.fd, bytes(target.name), replace ? 0 : 1) !== 0) {
          const code = errno()
          throw new BackendError("replace", code, !replace && code === 17 ? "before" : "uncertain")
        }
        try {
          controls.cut?.("after-replace")
          if (native.fsync(target.fd) !== 0) throw fail("directory-flush", "uncertain")
        } catch (cause) {
          if (cause instanceof BackendError) throw cause
          throw new BackendError("replace", "post-publication", "uncertain")
        }
      } catch (cause) {
        // Only this call's unreferenced unique temp, best effort; crashes may still leave ignored private orphans.
        if (created) native.unlinkat(target.fd, bytes(temp), 0)
        throw cause
      }
    },
    stageAddress(path) {
      const target = parent(path)
      const dir = native.openat(target.fd, bytes("."), directory | cloexec | nofollow, 0)
      if (dir < 0) throw fail("stage-parent")
      const temp = bytes(`${target.name}.tmp.${randomUUID()}`)
      const fd = native.openat(dir, temp, 2 | create | exclusive | cloexec | nofollow, 0o600)
      if (fd < 0) {
        const cause = fail("temp-open")
        close(dir)
        throw cause
      }
      const linked = () => {
        const value = Buffer.alloc(256)
        if (native.statx(dir, temp, 0x100, 0xfff, value) !== 0) throw fail("stage-identity")
        return value
      }
      let owned = true
      const dispose = () => {
        try {
          if (owned && fileID(linked()) === fileID(stat(fd))) native.unlinkat(dir, temp, 0)
        } catch {
          /* A missing or unproved name is not ours to clean. */
        } finally {
          try {
            close(fd)
          } finally {
            close(dir)
          }
        }
      }
      try {
        privateFD(dir, true)
        const directoryPath = canonical(dir)
        const original = fileID(privateFD(fd, false))
        let sealed: string | undefined
        return {
          handle: fd,
          seal(size) {
            const value = privateFD(fd, false)
            if (fileID(value) !== original || value.readBigUInt64LE(40) !== BigInt(size))
              throw new BackendError("stage-identity", "invalid")
            sealed = stageMetadata(value)
          },
          replace() {
            if (canonical(dir) !== directoryPath || sealed === undefined || stageMetadata(linked()) !== sealed)
              throw new BackendError("stage-identity", "changed")
            controls.cut?.("before-replace")
            if (native.renameat2(dir, temp, dir, bytes(target.name), 0) !== 0) throw fail("replace", "uncertain")
            owned = false
            try {
              controls.cut?.("after-replace")
            } catch {
              throw new BackendError("replace", "post-publication", "uncertain")
            }
          },
          // libuv flushes this same pinned directory descriptor, no pathname reopen or early close.
          flushDirectory: () =>
            new Promise<void>((resolve, reject) => fsync(dir, (error) => (error ? reject(error) : resolve()))),
          dispose,
        }
      } catch (cause) {
        dispose()
        throw cause
      }
    },
    lock(path, createLock = true): Release | null {
      const fd = openPrivate(path, 2 | (createLock ? create : 0))
      if (native.flock(fd, 2 | 4) !== 0) {
        const code = errno()
        close(fd)
        if (code === 11) return null
        throw new BackendError("lock", code)
      }
      try {
        controls.cut?.("lock-acquired")
      } catch (cause) {
        close(fd)
        throw cause
      }
      let released = false
      return () => {
        if (released) return
        close(fd)
        released = true
      }
    },
    checkAncestors(path) {
      // Owner this user or root, and no group/other write bit; an ACL grant shows in the group-class mask bits.
      for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
        const fd = native.open(pathBytes(ancestor), directory | cloexec | nofollow, 0)
        if (fd < 0) throw new RepairRefused(ancestor, "ancestor is unavailable or a symbolic link")
        try {
          const value = stat(fd)
          const owner = value.readUInt32LE(20)
          if (owner !== native.geteuid() && owner !== 0) throw new RepairRefused(ancestor, "wrong ancestor owner")
          const mode = value.readUInt16LE(28)
          if (mode & 0o002) throw new RepairRefused(ancestor, "other accounts can write to the ancestor")
          // Group write stays refused: membership is not checked. The remedy names both honest ways out; the path is
          // quoted for a POSIX shell (single quotes, an embedded one closed and escaped), so it runs as shown.
          if (mode & 0o020)
            throw new RepairRefused(
              ancestor,
              `the folder's group can write to it; if that group is yours alone, run chmod g-w -- '${ancestor.replaceAll("'", "'\\''")}', otherwise move the vault`,
            )
        } finally {
          close(fd)
        }
        if (dirname(ancestor) === ancestor) break
      }
    },
    repairFile(path) {
      const target = parent(path)
      // O_NONBLOCK prevents an unexpected FIFO from blocking before its kind is refused.
      const fd = native.openat(target.fd, bytes(target.name), cloexec | nofollow | 0o4000, 0)
      if (fd < 0) throw new RepairRefused(path, errno() === 40 ? "symbolic link" : "file is unavailable")
      let changed = false
      try {
        noninherited(fd)
        const value = stat(fd)
        if (value.readUInt32LE(20) !== native.geteuid()) throw new RepairRefused(path, "wrong owner")
        if ((value.readUInt16LE(28) & 0o170000) !== 0o100000) throw new RepairRefused(path, "not a regular file")
        if (value.readUInt32LE(16) !== 1) throw new RepairRefused(path, "hard link")
        try {
          privateFD(fd, false)
          return false
        } catch (cause) {
          if (
            !(cause instanceof BackendError) ||
            !["owner-mode-kind-or-links", "extended-acl"].includes(String(cause.code))
          )
            throw cause
        }
        if (native.fchmod(fd, 0o600) !== 0) throw fail("repair-mode")
        changed = true
        try {
          if (native.fremovexattr(fd, bytes("system.posix_acl_access")) !== 0 && errno() !== 61)
            throw fail("repair-acl")
          privateFD(fd, false)
        } catch {
          throw new RepairRefused(
            path,
            "its mode changed but the extended-ACL removal or private readback failed",
            true,
          )
        }
        return true
      } finally {
        try {
          close(fd)
        } catch (cause) {
          // A cleanup failure must not erase the record that this file's mode already changed.
          if (changed) throw new RepairRefused(path, "its mode changed but its descriptor could not be closed", true)
          throw cause
        }
      }
    },
    // A safe POSIX parent grants no other account write, so nothing can replace it before the vault exists.
    holdParent: () => () => {},
    ownedByUser(path) {
      const fd = native.open(pathBytes(path), directory | cloexec | nofollow, 0)
      if (fd < 0) throw new RepairRefused(path, "the folder is unavailable or a symbolic link")
      try {
        return stat(fd).readUInt32LE(20) === native.geteuid()
      } finally {
        close(fd)
      }
    },
  }
}
