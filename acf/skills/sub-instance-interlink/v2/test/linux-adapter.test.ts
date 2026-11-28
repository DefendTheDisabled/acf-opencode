// CP-int-016 Part L: focused tests of the Linux evidence adapter (v2/linux.ts).
// The parser and decision cases run on any OS. The "live" group runs only on Linux, as an unprivileged user.
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { type AddressInfo, createServer } from "node:net"
import { LINUX_ONLY, type FolderAboveFacts, LinuxScratchRefusal, missingScratchFolder, type ProcIo, type RawEpoch, type RootFacts, assertLinuxFolderAbove, assertLinuxHost,
  assertPrivateLinuxRoot, coveringFileSystem, linuxEpoch, linuxEpochFrom, linuxFoldersAbove, linuxHost, linuxListeners, linuxProcess,
  linuxRecordVerdict, parseLinuxCmdline, parseLinuxStat, parseSsListeners, requireLinuxFoldersAbove, requirePrivateLinuxRoot,
  sampleLinuxProcess, writerEpochVerdict } from "../linux.ts"

const PID = 1234, PARENT = 1200, START = 8675309, UID = 1000
const NS = { pid: "pid:[4026531836]", net: "net:[4026531840]" }
// A real /proc/<pid>/stat row: 52 fields, starttime is field 22.
const stat = (pid = PID, comm = "bun", state = "S", parent = PARENT, start = START): string =>
  `${pid} (${comm}) ${state} ${parent} ${pid} ${parent} 34816 -1 4194304 1500 0 0 0 12 5 0 0 20 0 9 0 ${start} ` +
  "123456789 2345 18446744073709551615 1 1 0 0 0 0 0 4096 16898 0 0 0 17 3 0 0 0 0 0 0 0 0 0 0 0 0 0\n"
const fail = (code: string): Error => Object.assign(new Error(code), { code })
type Entry = string | Uint8Array | Error
// A fake /proc. An array is consumed one read at a time (its last entry repeats): the before/after stat reads.
function proc(spec: { files?: Record<string, Entry | Entry[]>; links?: Record<string, string | Error>;
  owners?: Record<string, number | Error>; exists?: boolean | Error }) {
  const calls: string[] = []
  const take = <T>(table: Record<string, T | T[]> | undefined, path: string): T => {
    calls.push(path)
    const entry = table?.[path]
    const value = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry
    if (value === undefined) throw fail("ENOENT")
    if (value instanceof Error) throw value
    return value
  }
  const io: ProcIo = {
    read: async (path) => { const value = take<Entry>(spec.files, path); return typeof value === "string" ? Buffer.from(value, "latin1") : value as Uint8Array },
    link: async (path) => take<string | Error>(spec.links, path) as string,
    owner: async (path) => take<number | Error>(spec.owners, path) as number,
    exists: (pid) => { calls.push(`signal0:${pid}`); if (spec.exists instanceof Error) throw spec.exists; return spec.exists ?? true },
  }
  return { io, calls }
}
const ARGV = ["/opt/bun/bin/bun", "/srv/acf test/packages/cli/src/index.ts", "serve", "--port", "4096"]
const cmdline = (argv: string[]): Uint8Array => Buffer.from(argv.map((arg) => `${arg}\0`).join(""), "utf8")
const own = (over: Parameters<typeof proc>[0] = {}) => proc({
  files: { [`/proc/${PID}/stat`]: stat(), [`/proc/${PID}/cmdline`]: cmdline(ARGV), ...over.files },
  links: { [`/proc/${PID}/exe`]: "/opt/bun/bin/bun", [`/proc/${PID}/ns/pid`]: NS.pid, [`/proc/${PID}/ns/net`]: NS.net,
    "/proc/self/ns/pid": NS.pid, "/proc/self/ns/net": NS.net, ...over.links },
  owners: { [`/proc/${PID}`]: UID, ...over.owners }, exists: over.exists })
const sample = (fake: { io: ProcIo }, signal?: AbortSignal) => sampleLinuxProcess(PID, UID, fake.io, signal)

describe("/proc stat", () => {
  test("reads parent and start ticks", () => {
    expect(parseLinuxStat(stat(), PID)).toEqual({ state: "S", parentPid: PARENT, stamp: START })
  })
  test("counts fields from the last ')' when the process name forges a stat tail", () => {
    const forged = "x) R 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 42 (y\nz"
    expect(parseLinuxStat(stat(PID, forged), PID)).toEqual({ state: "S", parentPid: PARENT, stamp: START })
  })
  test("refuses another PID's row, a truncated row and a non-numeric field", () => {
    expect(() => parseLinuxStat(stat(12345), PID)).toThrow("unfamiliar /proc stat") // "12345 (" is not "1234 ("
    expect(() => parseLinuxStat(stat().slice(0, -1), PID)).toThrow("unfamiliar /proc stat")
    expect(() => parseLinuxStat(`${PID} (bun) S ${PARENT} 1 1 0 -1 0 0 0\n`, PID)).toThrow("unfamiliar /proc stat")
    expect(() => parseLinuxStat(stat().replace(` ${START} `, " soon "), PID)).toThrow("unfamiliar /proc stat")
    expect(() => parseLinuxStat("", PID)).toThrow("unfamiliar /proc stat")
  })
})

describe("/proc cmdline", () => {
  test("keeps argv as an array: spaces, empty and trailing-empty arguments survive", () => {
    expect(parseLinuxCmdline(cmdline(ARGV))).toEqual(ARGV)
    expect(parseLinuxCmdline(cmdline(["a", "", "b"]))).toEqual(["a", "", "b"])
    expect(parseLinuxCmdline(cmdline(["a", ""]))).toEqual(["a", ""])
    expect(parseLinuxCmdline(cmdline(["\ufeffa", "\u00e9\u{1f600}"]))).toEqual(["\ufeffa", "\u00e9\u{1f600}"])
  })
  test("is not an argv when empty, unterminated or not UTF-8", () => {
    expect(parseLinuxCmdline(new Uint8Array())).toBeUndefined()
    expect(parseLinuxCmdline(Buffer.from("bun serve"))).toBeUndefined()
    expect(parseLinuxCmdline(Uint8Array.from([0x62, 0xff, 0x00]))).toBeUndefined()
  })
})

describe("process sample", () => {
  test("own running process: stamp and full identity, argv as JSON", async () => {
    expect(await sample(own())).toEqual({ present: true, stamp: START, identity: { pid: PID, parentPid: PARENT,
      processStartedAtMs: START, executable: "/opt/bun/bin/bun", commandLine: JSON.stringify(ARGV) } })
  })
  test("absent only when /proc and the kernel both say so", async () => {
    for (const code of ["ENOENT", "ESRCH"])
      expect(await sample(proc({ files: { [`/proc/${PID}/stat`]: fail(code) }, exists: false }))).toEqual({ present: false })
  })
  test("a missing /proc entry for a PID the kernel still has is unknown, not absent", async () => {
    await expect(sample(proc({ files: {}, exists: true }))).rejects.toThrow("Linux process evidence unavailable")
    await expect(sample(proc({ files: {}, exists: fail("EINVAL") }))).rejects.toThrow()
  })
  test("an unreadable stat is unknown, not absent, and asks the kernel nothing", async () => {
    const fake = proc({ files: { [`/proc/${PID}/stat`]: fail("EACCES") }, exists: false })
    await expect(sample(fake)).rejects.toThrow("Linux process evidence unavailable")
    expect(fake.calls).toEqual([`/proc/${PID}/stat`])
  })
  test("another user's process: present, no identity, its executable and command line never read", async () => {
    const fake = own({ owners: { [`/proc/${PID}`]: 0 } })
    expect(await sample(fake)).toEqual({ present: true, stamp: START })
    expect(fake.calls).toEqual([`/proc/${PID}/stat`, `/proc/${PID}`, `/proc/${PID}/stat`])
  })
  test("own process without full proof stays present, without identity", async () => {
    const cases: Array<Parameters<typeof proc>[0]> = [
      { links: { [`/proc/${PID}/exe`]: fail("EACCES") } },
      { links: { [`/proc/${PID}/exe`]: "/opt/bun/bin/bun (deleted)" } },
      { links: { [`/proc/${PID}/ns/pid`]: "pid:[4026532999]" } },
      { links: { [`/proc/${PID}/ns/net`]: "net:[4026532999]" } },
      { links: { [`/proc/${PID}/ns/pid`]: fail("EACCES") } },
      { files: { [`/proc/${PID}/cmdline`]: "" } },
      { owners: { [`/proc/${PID}`]: fail("EACCES") } },
    ]
    for (const over of cases) expect(await sample(own(over))).toEqual({ present: true, stamp: START })
  })
  test("a zombie leader stays present and its executable is not read", async () => {
    const fake = own({ files: { [`/proc/${PID}/stat`]: stat(PID, "bun", "Z") } })
    expect(await sample(fake)).toEqual({ present: true, stamp: START })
    expect(fake.calls).toEqual([`/proc/${PID}/stat`, `/proc/${PID}/stat`])
  })
  test("PID reused during the sample is unknown", async () => {
    const fake = own({ files: { [`/proc/${PID}/stat`]: [stat(), stat(PID, "bun", "S", PARENT, START + 1)] } })
    await expect(sample(fake)).rejects.toThrow("Linux process changed while sampled")
  })
  test("exit during the sample is positive absence, with both witnesses", async () => {
    expect(await sample(own({ files: { [`/proc/${PID}/stat`]: [stat(), fail("ENOENT")] }, exists: false }))).toEqual({ present: false })
    await expect(sample(own({ files: { [`/proc/${PID}/stat`]: [stat(), fail("ENOENT")] }, exists: true }))).rejects.toThrow()
  })
  test("reparented during the sample: still present with the same stamp, identity withheld", async () => {
    const fake = own({ files: { [`/proc/${PID}/stat`]: [stat(), stat(PID, "bun", "S", 1)] } })
    expect(await sample(fake)).toEqual({ present: true, stamp: START })
  })
  test("refuses a PID that would address a process group, before any read or signal", async () => {
    for (const pid of [0, -1, -PID, 1.5, Number.NaN]) {
      const fake = proc({ exists: false })
      await expect(sampleLinuxProcess(pid, UID, fake.io)).rejects.toThrow("invalid PID")
      expect(fake.calls).toEqual([])
    }
  })
  test("a cancelled sample reads nothing", async () => {
    const fake = own()
    await expect(sample(fake, AbortSignal.abort())).rejects.toThrow()
    expect(fake.calls).toEqual([])
  })
})

describe("ss listeners", () => {
  const HEADER = "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process\n"
  const GLUED = "State  Recv-Q Send-Q Local Address:Port  Peer Address:PortProcess\n"
  const row = (local: string, peer = "0.0.0.0:*", users = `users:(("bun",pid=${PID},fd=23))`): string =>
    `LISTEN 0      511    ${local.padStart(20)} ${peer.padStart(12)}    ${users}\n`
  test("header and no rows is a positively empty port; no header is unknown", () => {
    expect(parseSsListeners(HEADER, 4096)).toEqual({ known: true, pids: [] })
    expect(parseSsListeners(GLUED, 4096)).toEqual({ known: true, pids: [] })
    expect(parseSsListeners("", 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners("\n", 4096)).toEqual({ known: false, pids: [] })
  })
  test("attributes the selected port's listeners, IPv4 and IPv6", () => {
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096"), 4096)).toEqual({ known: true, pids: [PID] })
    expect(parseSsListeners(GLUED + row("127.0.0.1:4096"), 4096)).toEqual({ known: true, pids: [PID] })
    expect(parseSsListeners(HEADER + row("[::1]:4096", "[::]:*") + row("*:4096", "*:*", `users:(("node",pid=77,fd=5))`), 4096))
      .toEqual({ known: true, pids: [77, PID] })
    expect(parseSsListeners(HEADER + row("127.0.0.53%lo:4096") + row("[fe80::1]%eth0:4096", "[::]:*"), 4096)).toEqual({ known: true, pids: [PID] })
  })
  test("a shared socket lists every owner once, and a process name may hold spaces", () => {
    const users = `users:(("my svc",pid=90,fd=6),("my svc",pid=${PID},fd=6),("my svc",pid=90,fd=7))`
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096", "0.0.0.0:*", users), 4096)).toEqual({ known: true, pids: [90, PID] })
  })
  test("a listener whose owner is not shown is unknown, never empty", () => {
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096", "0.0.0.0:*", ""), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096") + row("0.0.0.0:4096", "0.0.0.0:*", ""), 4096)).toEqual({ known: false, pids: [] })
  })
  test("a row for another port, an unfamiliar line or a cut-off last line is unknown", () => {
    expect(parseSsListeners(HEADER + row("127.0.0.1:40960"), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096"), 409)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + "Cannot open netlink socket: Protocol not supported\n", 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096").slice(0, -1), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("localhost:4096"), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096").replace("LISTEN", "ESTAB "), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners("Netid " + HEADER + row("127.0.0.1:4096"), 4096)).toEqual({ known: false, pids: [] })
  })
  test("a process name cannot forge an owner, and PID 0 is not an owner", () => {
    const forged = `users:(("a",pid=1,fd=1",pid=${PID},fd=23))` // comm set to: a",pid=1,fd=1
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096", "0.0.0.0:*", forged), 4096)).toEqual({ known: false, pids: [] })
    expect(parseSsListeners(HEADER + row("127.0.0.1:4096", "0.0.0.0:*", `users:(("x",pid=0,fd=3))`), 4096)).toEqual({ known: false, pids: [] })
  })
})

describe("host epoch", () => {
  const raw: RawEpoch = { uid: UID, euid: UID, pid: PID, bootId: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f\n",
    pidNamespace: NS.pid, netNamespace: NS.net, status: `Name:\tbun\nPid:\t${PID}\nNSpid:\t${PID}\nNSpgid:\t${PID}\n` }
  test("one unprivileged user in its own PID namespace", () => {
    expect(linuxEpochFrom(raw)).toEqual({ bootId: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", pidNamespace: NS.pid, netNamespace: NS.net, uid: UID })
  })
  test("refuses root, setuid, an outer /proc, and unreadable boot or namespace identity", () => {
    expect(() => linuxEpochFrom({ ...raw, uid: 0, euid: 0 })).toThrow("unprivileged")
    expect(() => linuxEpochFrom({ ...raw, euid: 0 })).toThrow("unprivileged")
    expect(() => linuxEpochFrom({ ...raw, status: `NSpid:\t${PID}\t1\n` })).toThrow("PID namespace") // nested: /proc is the outer namespace's
    expect(() => linuxEpochFrom({ ...raw, status: `NSpid:\t${PID + 1}\n` })).toThrow("PID namespace")
    expect(() => linuxEpochFrom({ ...raw, status: `Pid:\t${PID}\n` })).toThrow("PID namespace")
    expect(() => linuxEpochFrom({ ...raw, bootId: "" })).toThrow("boot identity")
    expect(() => linuxEpochFrom({ ...raw, pidNamespace: NS.net })).toThrow("namespace identity")
    expect(() => linuxEpochFrom({ ...raw, netNamespace: "net:[x]" })).toThrow("namespace identity")
  })
  test("earlier boot is not a shorthand for a foreign same-boot namespace, owner, or malformed epoch", () => {
    const now = linuxEpochFrom(raw), old = { ...now, bootId: "908274aa-9ac7-4b25-b804-a5630b341af3", pidNamespace: "pid:[1]", netNamespace: "net:[2]" }
    const row = (epoch: typeof now) => `linux:${epoch.bootId}:${epoch.pidNamespace}:${epoch.netNamespace}:uid:${epoch.uid}`
    expect(linuxRecordVerdict(now, now)).toBe("current")
    expect(writerEpochVerdict(row(now), now)).toBe("current")
    expect(linuxRecordVerdict(old, now)).toBe("earlier-boot")
    expect(writerEpochVerdict(row(old), now)).toBe("earlier-boot")
    for (const [other, reason] of [[{ ...now, pidNamespace: old.pidNamespace }, "pidNamespace"],
      [{ ...now, netNamespace: old.netNamespace }, "netNamespace"], [{ ...old, uid: now.uid + 1 }, "uid"]] as const) {
      expect(() => linuxRecordVerdict(other, now)).toThrow(reason)
      expect(() => writerEpochVerdict(row(other), now)).toThrow(reason)
    }
    expect(() => linuxRecordVerdict({ ...old, bootId: "-".repeat(36) }, now)).toThrow("boot identity")
    expect(() => writerEpochVerdict(row({ ...old, bootId: "-".repeat(36) }), now)).toThrow("epoch unavailable")
  })
})

describe("private scratch root", () => {
  const ROOT = "/var/tmp/acf-1000/interlink/scratch"
  const facts: RootFacts = { real: ROOT, directory: true, uid: UID, mode: 0o40700, filesystem: 0xef53, mountType: "ext4" }

  test("select the unique closest covering mount, not a lexical prefix or a particular ext release", () => {
    const root = "1 0 8:0 / / rw - ext4 /dev/sda rw\n"
    const filesystems = root + "2 1 8:1 / /var/tmp/with\\040space rw - ext3 /dev/sdb rw\n"
    expect(coveringFileSystem("/var/tmp/with space/private", filesystems)).toBe("ext3")
    expect(coveringFileSystem("/var/tmp/with spaces/private", filesystems)).toBe("ext4")
    expect(coveringFileSystem("/var/tmp/with space/private", filesystems + "3 1 8:2 / /var/tmp/with\\040space rw - ext4 /dev/sdc rw\n")).toBeUndefined()
    expect(coveringFileSystem("/var/tmp", filesystems + "truncated")).toBeUndefined()
    expect(coveringFileSystem("/var/tmp/with space/private", filesystems + "3 1 8:2 / /var/tmp/with\\040space rw - ext3 /dev/sdc rw\n")).toBe("ext3")
    expect(coveringFileSystem("/var/tmp/with space/private", filesystems + "3 1 8:2 / /var/tmp/with\\040space rw - ext4 /dev/sdc rw\n" +
      "4 1 8:2 / /var/tmp/with\\040space rw - ext3 /dev/sdc rw\n")).toBeUndefined()
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mountType: "ext3" }, UID)).not.toThrow()
  })
  test("own 0700 directory on ext", () => { expect(() => assertPrivateLinuxRoot(ROOT, facts, UID)).not.toThrow() })
  test("refuses shared, foreign, redirected and non-directory roots independently of the filesystem", () => {
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mode: 0o40750 }, UID)).toThrow("0700")
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mode: 0o40701 }, UID)).toThrow("0700")
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mode: 0o40500 }, UID)).toThrow("0700")
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, uid: 0 }, UID)).toThrow("another user")
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, real: "/srv/elsewhere/scratch" }, UID)).toThrow("canonical")
    expect(() => assertPrivateLinuxRoot("scratch", { ...facts, real: "scratch" }, UID)).toThrow("canonical")
    expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, directory: false }, UID)).toThrow("not a directory")
  })
  test("local writable filesystem evidence is not a network, overlay or unknown mount", () => {
    for (const [mountType, filesystem] of [["ext2", 0xef53], ["xfs", 0x58465342], ["btrfs", 0x9123683e], ["f2fs", 0xf2f52010],
      ["tmpfs", 0x01021994]] as const) expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mountType, filesystem }, UID)).not.toThrow()
    for (const [mountType, filesystem, reason] of [["9p", 0x01021997, "host or Windows drive"], ["overlay", 0x794c7630, "backing files"],
      ["nfs4", 0x6969, "another kernel"], ["ceph", 0x00c36400, "another kernel"], ["fuse.sshfs", 0x65735546, "FUSE ownership"],
      ["unknown-user-fs", 42, "cannot establish"], [undefined, 0xef53, "unknown or ambiguous"], ["xfs", 0xef53, "probe disagree"]] as const)
      expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, mountType, filesystem }, UID)).toThrow(reason)
  })
  test("a Windows or host drive is refused for its filesystem before its owner or mode", () => {
    // WSL's /mnt/c usually shows 0777 directories owned by the default user, or by root.
    for (const mountType of ["9p", "drvfs"]) for (const change of [{ mode: 0o40777 }, { uid: 0 }, { uid: 0, mode: 0o40777 }])
      expect(() => assertPrivateLinuxRoot(ROOT, { ...facts, ...change, mountType, filesystem: 0x01021997 }, UID)).toThrow("host or Windows drive")
  })
})

describe("folders above the private scratch base", () => {
  const LEVEL = "/var/tmp/acf-1000"
  const facts: FolderAboveFacts = { directory: true, uid: UID, gid: UID, mode: 0o40755 }
  test("every folder from the base's parent up to / is checked, nearest first", () => {
    expect(linuxFoldersAbove(`${LEVEL}/interlink`)).toEqual([LEVEL, "/var/tmp", "/var", "/"])
    expect(linuxFoldersAbove("/shared/me/interlink")).toEqual(["/shared/me", "/shared", "/"])
    expect(linuxFoldersAbove("/interlink")).toEqual(["/"])
    for (const base of ["/", "interlink", "/var/tmp/../interlink", "/var/tmp/./interlink", "/var//tmp/interlink", "/var/tmp/interlink/"])
      expect(() => linuxFoldersAbove(base)).toThrow("absolute path below /")
  })
  test("passes when only this user or root can replace its entries", () => {
    for (const mode of [0o40755, 0o40700, 0o40750, 0o40711]) expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, mode }, UID)).not.toThrow()
    for (const mode of [0o40755, 0o41777, 0o41770, 0o40755 | 0o1000]) expect(() => assertLinuxFolderAbove("/var/tmp", { ...facts, uid: 0, mode }, UID)).not.toThrow()
    expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, mode: 0o41777 }, UID)).not.toThrow() // others can write, but sticky
  })
  test("refuses a folder group or others can write without the sticky bit, another user's folder, and a symlink or non-directory", () => {
    for (const mode of [0o40777, 0o40775, 0o40770, 0o40757, 0o40773, 0o40722]) expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, mode }, UID)).toThrow("not sticky")
    expect(() => assertLinuxFolderAbove("/shared", { ...facts, uid: 0, mode: 0o40777 }, UID)).toThrow("/shared, above the scratch base, is writable by group or others and not sticky")
    expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, uid: 1001 }, UID)).toThrow("owned by another user")
    expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, uid: 1001, mode: 0o41777 }, UID)).toThrow("owned by another user")
    expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, directory: false }, UID)).toThrow("symlink or not a directory")
    for (const refusal of [() => assertLinuxFolderAbove(LEVEL, { ...facts, mode: 0o40777 }, UID), () => linuxFoldersAbove("interlink"),
      () => assertPrivateLinuxRoot("/var/tmp/x", { real: "/var/tmp/x", directory: true, uid: UID, mode: 0o40700, filesystem: 0x01021997, mountType: "9p" }, UID)])
      expect(refusal).toThrow(LinuxScratchRefusal) // a refusal, as distinct from a failed inspection
    expect(missingScratchFolder(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))).toBe(false) // only the walk and root checks mark one
  })
  test("only your own folder that only its group can write is offered chmod g-w, with its gid", () => {
    const remedy = (path: string, gid: number) => `${path}, above the scratch base, is yours, but its group (gid ${gid}) can write it and it is not sticky`
    for (const mode of [0o40775, 0o40770, 0o42775]) {
      expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, gid: 1234, mode }, UID)).toThrow(remedy(LEVEL, 1234))
      expect(() => assertLinuxFolderAbove(LEVEL, { ...facts, gid: 1234, mode }, UID)).toThrow(`run chmod g-w '${LEVEL}'`)
    }
    expect(() => assertLinuxFolderAbove("/srv/o'brien", { ...facts, mode: 0o40775 }, UID)).toThrow(`run chmod g-w '/srv/o'\\''brien'`)
    // Root's group-writable folder (Debian's root:staff 2775 /usr/local), and your own folder others can write: no chmod offered.
    for (const [uid, mode] of [[0, 0o42775], [0, 0o40775], [UID, 0o40777], [UID, 0o40757]] as const) {
      const refusal = (() => { try { assertLinuxFolderAbove("/usr/local", { ...facts, uid, gid: 50, mode }, UID) } catch (error) { return (error as Error).message } })()
      expect(refusal).toBe("/usr/local, above the scratch base, is writable by group or others and not sticky, so they could rename or replace the base below it.")
    }
  })
})

describe.skipIf(process.platform === "linux")("off Linux", () => {
  test("every entry point refuses before reading anything", async () => {
    for (const call of [() => linuxHost("/usr/bin/ss"), () => linuxEpoch(),
      () => assertLinuxHost({ ss: "/usr/bin/ss", bootId: "", pidNamespace: "", netNamespace: "", uid: UID })]) expect(call).toThrow(LINUX_ONLY)
    await expect(linuxProcess(process.pid)).rejects.toThrow(LINUX_ONLY)
    await expect(linuxListeners(4096, "/usr/bin/ss")).rejects.toThrow(LINUX_ONLY)
    await expect(requirePrivateLinuxRoot("/var/tmp")).rejects.toThrow(LINUX_ONLY)
    await expect(requireLinuxFoldersAbove("/var/tmp/acf-1000/interlink")).rejects.toThrow(LINUX_ONLY)
  })
})

// Live checks against the real /proc and ss. They need iproute2's ss on PATH and an unprivileged user.
describe.skipIf(process.platform !== "linux")("live Linux", () => {
  const ss = Bun.which("ss") ?? ""
  // Spawn can return before /proc reflects exec. Sample every 10 ms for up to 1 s; lack of proof still fails.
  async function waitForExec(pid: number, executable: string, budgetMs = 1_000) {
    const deadline = performance.now() + budgetMs
    while (performance.now() < deadline) {
      const sample = await linuxProcess(pid)
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      if (sample.present && sample.identity?.executable === executable) return { identity: sample.identity, stamp: sample.stamp }
      await Bun.sleep(Math.min(10, remaining))
    }
    throw new Error(`child did not exec ${executable} within ${budgetMs} ms`)
  }
  test("host and epoch agree, and another boot is refused", () => {
    const host = linuxHost(ss)
    expect(() => assertLinuxHost(host)).not.toThrow()
    expect(linuxEpoch()).toBe(`linux:${host.bootId}:${host.pidNamespace}:${host.netNamespace}:uid:${host.uid}`)
    expect(() => assertLinuxHost({ ...host, bootId: "00000000-0000-0000-0000-000000000000" })).toThrow("bootId")
    expect(() => assertLinuxHost({ ...host, pidNamespace: "pid:[1]" })).toThrow("pidNamespace")
  })
  test("this process and its own child: exact executable, parent and argv; exit is positive absence", async () => {
    const self = await linuxProcess(process.pid)
    expect(self.present && self.stamp > 0 && self.identity?.executable === realpathSync(process.execPath) &&
      self.identity.parentPid === process.ppid && self.identity.processStartedAtMs === self.stamp).toBe(true)
    const child = Bun.spawn(["/bin/sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    let stamp = -1
    try {
      const executable = realpathSync("/bin/sleep")
      const alive = await waitForExec(child.pid, executable)
      expect(alive.identity).toEqual({ pid: child.pid, parentPid: process.pid, processStartedAtMs: alive.stamp,
        executable, commandLine: JSON.stringify(["/bin/sleep", "30"]) })
      stamp = alive.stamp
    } finally { child.kill(); await child.exited } // this test's own fixture child, through its own handle
    const gone = await linuxProcess(child.pid)
    expect(!gone.present || gone.stamp !== stamp).toBe(true)
  })
  test("a child that never execs the expected image still fails the bounded wait", async () => {
    const executable = realpathSync("/bin/bash"), expected = realpathSync("/bin/sleep")
    const child = Bun.spawn(["/bin/bash", "-c", "read -r line"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
    try {
      const ready = await waitForExec(child.pid, executable)
      const start = performance.now()
      await expect(waitForExec(child.pid, expected, 50)).rejects.toThrow(`child did not exec ${expected} within 50 ms`)
      // Allow scheduler jitter in this check, not an unbounded wait or a successful timeout.
      expect(performance.now() - start).toBeLessThan(1_000)
      expect(await linuxProcess(child.pid)).toEqual({ present: true, stamp: ready.stamp, identity: ready.identity })
    } finally { child.kill(); await child.exited }
  })
  test("another user's process is present without identity", async () => {
    expect(await linuxProcess(1)).toEqual({ present: true, stamp: expect.any(Number) })
  })
  test("own listener is attributed to this process, then the port is positively empty", async () => {
    const server = createServer()
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const port = (server.address() as AddressInfo).port
    try { expect(await linuxListeners(port, ss)).toEqual({ known: true, pids: [process.pid] }) }
    finally { await new Promise((done) => server.close(done)) }
    expect(await linuxListeners(port, ss)).toEqual({ known: true, pids: [] })
  })
  test("private root: own 0700 directory passes; widened mode and a symlink to it refuse", async () => {
    const root = mkdtempSync("/var/tmp/acf-linux-adapter-test-")
    try {
      await requirePrivateLinuxRoot(root)
      symlinkSync(root, `${root}-link`)
      await expect(requirePrivateLinuxRoot(`${root}-link`)).rejects.toThrow("canonical")
      chmodSync(root, 0o750)
      await expect(requirePrivateLinuxRoot(root)).rejects.toThrow("0700")
    } finally { rmSync(`${root}-link`, { force: true }); rmSync(root, { recursive: true, force: true }) }
  })
  test("private root: a missing folder is reported plainly", async () => {
    const outer = mkdtempSync("/var/tmp/acf-linux-adapter-test-")
    try {
      const missing = await requirePrivateLinuxRoot(`${outer}/missing`).catch((error: unknown) => error)
      expect(missing).toMatchObject({ code: "ENOENT", message: `scratch root does not exist: ${outer}/missing` }) // callers still see ENOENT
      expect(missingScratchFolder(missing)).toBe(true)
    }
    finally { rmSync(outer, { recursive: true, force: true }) }
  })
  test("folders above the base: own 0755 folders under root-owned /var/tmp pass; group-writable without the sticky bit refuses at each of three levels; symlink and missing refuse; nothing is changed", async () => {
    // wrapper (0700, never widened) / a / b / c (0755) / base: the walk also reaches /var/tmp (root, sticky), /var and /.
    const wrapper = mkdtempSync("/var/tmp/acf-linux-adapter-walk-"), a = `${wrapper}/a`, b = `${a}/b`, c = `${b}/c`, base = `${c}/interlink`
    try {
      mkdirSync(base, { recursive: true, mode: 0o700 })
      for (const folder of [a, b, c]) chmodSync(folder, 0o755)
      await requireLinuxFoldersAbove(base)
      for (const folder of [c, b, a]) { // the base's parent, grandparent and great-grandparent
        chmodSync(folder, 0o770)
        await expect(requireLinuxFoldersAbove(base)).rejects.toThrow(
          `${folder}, above the scratch base, is yours, but its group (gid ${statSync(folder).gid}) can write it and it is not sticky`)
        await expect(requireLinuxFoldersAbove(base)).rejects.toThrow(`run chmod g-w '${folder}'`)
        expect(statSync(folder).mode & 0o7777).toBe(0o770)
        chmodSync(folder, 0o1770)
        await requireLinuxFoldersAbove(base)
        expect(statSync(folder).mode & 0o7777).toBe(0o1770)
        chmodSync(folder, 0o755)
      }
      expect(statSync(wrapper).mode & 0o7777).toBe(0o700)
      symlinkSync(c, `${b}/link`)
      await expect(requireLinuxFoldersAbove(`${b}/link/interlink`)).rejects.toThrow(`${b}/link, above the scratch base, is a symlink`)
      const gone = await requireLinuxFoldersAbove(`${b}/missing/interlink`).catch((error: unknown) => error)
      expect(gone).toMatchObject({ code: "ENOENT", message: `${b}/missing, above the scratch base, does not exist.` })
      expect(missingScratchFolder(gone)).toBe(true)
    } finally { rmSync(wrapper, { recursive: true, force: true }) }
  })
})
