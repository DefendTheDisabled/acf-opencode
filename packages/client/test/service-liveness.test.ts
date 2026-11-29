import { afterAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import files, { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { registrationLiveness } from "../src/service-liveness"

// ACF: recovery for a stopped home may treat a leftover registration as a crashed service's only when its recorded PID
// is positively gone. Each pair runs opposite outcomes through the same file and the same call. Every process probed
// here is this test's own child or the test itself, except the denied case's SYSTEM process or init, which is only
// queried with signal 0 and never signalled.

const directory = await mkdtemp(join(tmpdir(), "opencode-client-liveness-"))
const children: Bun.Subprocess[] = []

afterAll(async () => {
  children.filter((child) => child.exitCode === null && child.signalCode === null).forEach((child) => child.kill())
  await Promise.all(children.map((child) => child.exited))
  await rm(directory, { recursive: true, force: true })
})

function start() {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  })
  children.push(child)
  return child
}

// The PID of a child this test started and has ended and reaped.
async function ended() {
  const child = start()
  child.kill()
  await child.exited
  return child.pid
}

function registration(pid: unknown, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ id: "test", version: "test", url: "http://127.0.0.1:1", pid, password: "secret", ...fields })
}

async function place(text: string, name = `service-${randomUUID()}.json`) {
  const folder = join(directory, randomUUID())
  await mkdir(folder)
  const file = join(folder, name)
  await writeFile(file, text)
  return file
}

function code(query: () => unknown) {
  try {
    query()
    return "ok"
  } catch (error) {
    return error instanceof Error && "code" in error ? String(error.code) : "thrown"
  }
}

// Windows' System process and Linux's init answer EPERM to a signal check from an ordinary user; root may signal init.
const denied = process.platform === "win32" ? 4 : 1
const deniable = code(() => process.kill(denied, 0)) === "EPERM"

test("a running PID is unknown, and the same PID is dead once its process has exited", async () => {
  const child = start()
  const file = await place(registration(child.pid), "service-local.json")
  expect(await registrationLiveness(file)).toBe("unknown")
  child.kill()
  await child.exited
  expect(await registrationLiveness(file)).toBe("dead")
  // This process is running too.
  await writeFile(file, registration(process.pid))
  expect(await registrationLiveness(file)).toBe("unknown")
})

test("a partial or invalid registration is unknown where the complete one is dead", async () => {
  const pid = await ended()
  const complete = registration(pid)
  const file = await place(complete)
  expect(await registrationLiveness(file)).toBe("dead")
  const invalid = [
    complete.slice(0, -1),
    complete.slice(0, Math.floor(complete.length / 2)),
    "\uFEFF" + complete,
    "",
    " ",
    "null",
    "[]",
    String(pid),
    `[${complete}]`,
    JSON.stringify({ pid }),
    JSON.stringify({ pid, password: "secret" }),
    registration(pid, { url: 1 }),
    registration(pid, { id: 1 }),
    registration(pid, { version: null }),
    registration(pid, { password: {} }),
  ]
  for (const text of invalid) {
    await writeFile(file, text)
    expect(await registrationLiveness(file)).toBe("unknown")
  }
  await writeFile(file, complete)
  expect(await registrationLiveness(file)).toBe("dead")
})

test.skipIf(!deniable)("a PID this user may not query is unknown where an absent one is dead", async () => {
  // The premise: the operating system refuses the query rather than reporting the process absent.
  expect(code(() => process.kill(denied, 0))).toBe("EPERM")
  const file = await place(registration(denied))
  expect(await registrationLiveness(file)).toBe("unknown")
  await writeFile(file, registration(await ended()))
  expect(await registrationLiveness(file)).toBe("dead")
})

test("only a no-such-process answer from the query reads as dead", async () => {
  const file = await place(registration(await ended()))
  const coded = (name: string) => Object.assign(new Error(name), { code: name })
  const hostile = Object.defineProperty(new Error("hostile"), "code", {
    get: () => {
      throw new Error("code getter")
    },
  })
  const faults: unknown[] = [coded("EPERM"), coded("EINVAL"), coded("ENOSYS"), new Error("none"), "ESRCH", hostile]
  const original = process.kill
  const answer = async (query: () => boolean) => {
    process.kill = query as typeof process.kill
    return registrationLiveness(file).finally(() => {
      process.kill = original
    })
  }
  expect(
    await answer(() => {
      throw coded("ESRCH")
    }),
  ).toBe("dead")
  expect(await answer(() => true)).toBe("unknown")
  for (const fault of faults)
    expect(
      await answer(() => {
        throw fault
      }),
    ).toBe("unknown")
  expect(process.kill).toBe(original)
})

test("a PID that is not a positive integer is unknown", async () => {
  const pid = await ended()
  const file = await place(registration(pid))
  expect(await registrationLiveness(file)).toBe("dead")
  // Windows answers ESRCH for PID -1, so only the positive-integer rule keeps it from reading as dead.
  const values: unknown[] = [0, -1, -pid, pid + 0.5, String(pid), null, true, [pid], { pid }, 2 ** 31, Number.MAX_VALUE]
  for (const value of values) {
    await writeFile(file, registration(value))
    expect(await registrationLiveness(file)).toBe("unknown")
  }
  // JSON's 1e400 parses to Infinity.
  await writeFile(file, `{"url":"http://127.0.0.1:1","pid":1e400}`)
  expect(await registrationLiveness(file)).toBe("unknown")
})

test("a file larger than 64 KiB is unknown", async () => {
  const pid = await ended()
  const file = await place(registration(pid) + " ".repeat(64 * 1024))
  expect(await registrationLiveness(file)).toBe("unknown")
  await writeFile(file, registration(pid) + " ".repeat(1024))
  expect(await registrationLiveness(file)).toBe("dead")
})

test("a short read is not the end of the file", async () => {
  const complete = registration(await ended())
  const file = await place(complete + "x")
  // Every read returns at most `size` bytes, as a read may before the end of a file.
  const probe = await open(file, "r")
  const prototype: {
    read: (buffer: Uint8Array, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>
  } = Object.getPrototypeOf(probe)
  await probe.close()
  const original = prototype.read
  const capped = async (size: number) => {
    prototype.read = function (this: unknown, buffer: Uint8Array, offset: number, length: number, position: number) {
      return original.call(this, buffer, offset, Math.min(length, size), position)
    }
    return registrationLiveness(file).finally(() => {
      prototype.read = original
    })
  }
  // The first read ends exactly where a valid registration ends; the invalid tail after it must still be read.
  expect(await capped(complete.length)).toBe("unknown")
  expect(await capped(7)).toBe("unknown")
  await writeFile(file, complete)
  expect(await capped(complete.length)).toBe("dead")
  expect(await capped(7)).toBe("dead")
  expect(prototype.read).toBe(original)
})

// Runs `change` and records whether it failed, so a fixture change that did not happen cannot pass as an `unknown`.
function attempt(change: () => void, failures: unknown[]) {
  try {
    change()
  } catch (error) {
    failures.push(error)
  }
}

// Runs the real process query, after `change` has altered the file at the moment the query is made.
async function queried(file: string, pid: number, change: () => void) {
  const original = process.kill
  const failures: unknown[] = []
  process.kill = ((target: number, signal?: number | NodeJS.Signals) => {
    if (target === pid) attempt(change, failures)
    return original.call(process, target, signal)
  }) as typeof process.kill
  const answer = await registrationLiveness(file).finally(() => {
    process.kill = original
  })
  expect(failures).toEqual([])
  return answer
}

// A new service publishes as the writer does: a temporary file renamed onto the path.
function publish(file: string, text: string) {
  return () => {
    writeFileSync(file + ".tmp", text)
    renameSync(file + ".tmp", file)
  }
}

test("a registration replaced while its PID is queried is unknown, and dead when left alone", async () => {
  const pid = await ended()
  const file = await place(registration(pid))
  expect(await queried(file, pid, () => {})).toBe("dead")
  expect(await queried(file, pid, publish(file, registration(process.pid)))).toBe("unknown")
  expect(readFileSync(file, "utf8")).toBe(registration(process.pid))
  // The same bytes renamed onto the path are another file.
  await writeFile(file, registration(pid))
  expect(await queried(file, pid, publish(file, registration(pid)))).toBe("unknown")
  await writeFile(file, registration(pid))
  expect(await queried(file, pid, () => unlinkSync(file))).toBe("unknown")
  expect(existsSync(file)).toBe(false)
  await writeFile(file, registration(pid))
  expect(await queried(file, pid, () => {})).toBe("dead")
})

test("a registration replaced after it is read again is unknown", async () => {
  // The replacement lands once the second read's file is closed, before the path's last check.
  const pid = await ended()
  const file = await place(registration(pid))
  const probe = await open(file, "r")
  const prototype: { close: () => Promise<void> } = Object.getPrototypeOf(probe)
  await probe.close()
  const original = prototype.close
  const replaced = async (change: () => void) => {
    const armed: boolean[] = []
    const failures: unknown[] = []
    prototype.close = async function (this: unknown) {
      await original.call(this)
      if (armed.length === 1) attempt(change, failures)
      if (armed.length > 0) armed.push(true)
    }
    const answer = await queried(file, pid, () => armed.push(true)).finally(() => {
      prototype.close = original
    })
    expect(failures).toEqual([])
    expect(armed.length).toBe(2)
    return answer
  }
  expect(await replaced(publish(file, registration(process.pid)))).toBe("unknown")
  expect(readFileSync(file, "utf8")).toBe(registration(process.pid))
  await writeFile(file, registration(pid))
  expect(await replaced(() => {})).toBe("dead")
  expect(prototype.close).toBe(original)
})

test("a second read that fails is unknown, though the path still names the file", async () => {
  const pid = await ended()
  const file = await place(registration(pid))
  const real = files.open
  const run = async (fail: boolean) => {
    const opens: boolean[] = []
    files.open = (async (path: string, flags?: string | number, mode?: number) => {
      opens.push(fail && opens.length === 1)
      if (opens[opens.length - 1] === true) throw Object.assign(new Error("too many open files"), { code: "EMFILE" })
      return real(path, flags, mode)
    }) as typeof files.open
    const answer = await queried(file, pid, () => {}).finally(() => {
      files.open = real
    })
    return { answer, opens }
  }
  const refused = await run(true)
  // The second open was the one refused, and the file was left as it was.
  expect(refused.opens).toEqual([false, true])
  expect(readFileSync(file, "utf8")).toBe(registration(pid))
  expect(refused.answer).toBe("unknown")
  const control = await run(false)
  expect(control.opens).toEqual([false, false])
  expect(control.answer).toBe("dead")
  expect(files.open).toBe(real)
})

test("a registration rewritten in place while its PID is queried is unknown", async () => {
  const pid = await ended()
  const file = await place(registration(pid))
  expect(await queried(file, pid, () => writeFileSync(file, registration(process.pid)))).toBe("unknown")
  expect(readFileSync(file, "utf8")).toBe(registration(process.pid))
  await writeFile(file, registration(pid))
  expect(await queried(file, pid, () => {})).toBe("dead")
})

test("a rewrite the file's identity does not show is caught by its bytes", async () => {
  // On Windows an in-place rewrite within one clock tick can leave the size and every time unchanged. Here every open
  // file and the path's last check report the first identity seen, and the rewrite keeps the length, so only the bytes
  // differ.
  const pid = await ended()
  const before = registration(pid)
  const after = registration(process.pid)
  const length = Math.max(before.length, after.length)
  const file = await place(before.padEnd(length))
  const probe = await open(file, "r")
  const prototype: { stat: (options?: { bigint?: boolean }) => Promise<unknown> } = Object.getPrototypeOf(probe)
  await probe.close()
  const stat = prototype.stat
  const lstat = files.lstat
  const freeze = () => {
    const seen: unknown[] = []
    const first = (result: unknown) => {
      if (seen.length === 0) seen.push(result)
      return seen[0]
    }
    prototype.stat = async function (this: unknown, options?: { bigint?: boolean }) {
      return first(await stat.call(this, options))
    }
    files.lstat = (async (path: string, options?: { bigint?: boolean }) =>
      options?.bigint === true ? first(await lstat(path, { bigint: true })) : lstat(path)) as typeof files.lstat
  }
  const thaw = () => {
    prototype.stat = stat
    files.lstat = lstat
  }
  freeze()
  const rewritten = await queried(file, pid, () => writeFileSync(file, after.padEnd(length))).finally(thaw)
  expect(rewritten).toBe("unknown")
  await writeFile(file, before.padEnd(length))
  freeze()
  const unchanged = await queried(file, pid, () => {}).finally(thaw)
  expect(unchanged).toBe("dead")
  expect(prototype.stat).toBe(stat)
  expect(files.lstat).toBe(lstat)
})

test("a registration without a PID is unknown", async () => {
  const file = await place(JSON.stringify({ id: "test", version: "test", url: "http://127.0.0.1:1" }))
  expect(await registrationLiveness(file)).toBe("unknown")
})

test("a missing file or a folder is unknown", async () => {
  expect(await registrationLiveness(join(directory, randomUUID(), "service.json"))).toBe("unknown")
  expect(await registrationLiveness(join(directory, `service-${randomUUID()}.json`))).toBe("unknown")
  const folder = join(directory, `service-${randomUUID()}.json`)
  await mkdir(folder)
  expect(await registrationLiveness(folder)).toBe("unknown")
})

// Creating a symbolic link on Windows needs Developer Mode or the create-symbolic-link privilege.
const linkable = await symlink(join(directory, "absent"), join(directory, "link"), "file").then(
  () => true,
  () => false,
)

test.skipIf(!linkable)("a link to a dead registration is unknown where the registration itself is dead", async () => {
  const file = await place(registration(await ended()))
  const link = join(directory, `service-${randomUUID()}.json`)
  await symlink(file, link, "file")
  expect(await registrationLiveness(file)).toBe("dead")
  expect(await registrationLiveness(link)).toBe("unknown")
})

test.skipIf(process.platform === "win32")("a named pipe is unknown without blocking on a read", async () => {
  const pipe = join(directory, `service-${randomUUID()}.json`)
  expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0)
  expect(await registrationLiveness(pipe)).toBe("unknown")
})

test("an argument it cannot use is unknown, never a rejection", async () => {
  const inputs: unknown[] = ["", "\u0000", "service.json\u0000", undefined, null, 42, {}]
  for (const input of inputs) expect(await registrationLiveness(input as string)).toBe("unknown")
})

test("the file's name does not change the answer", async () => {
  const pid = await ended()
  const names = ["service.json", "service-local.json", "SERVICE-local.JSON", "service-preview-a.json", "notes.txt"]
  for (const name of names) {
    expect(await registrationLiveness(await place(registration(pid), name))).toBe("dead")
    expect(await registrationLiveness(await place(registration(process.pid), name))).toBe("unknown")
  }
})

test("never returns or writes out the registration's URL or password", async () => {
  const marker = `planted-${randomUUID()}`
  const fields = { url: `http://${marker}.invalid:1/${marker}`, password: marker }
  const pid = await ended()
  const files = [
    await place(registration(pid, fields)),
    await place(registration(process.pid, fields)),
    await place(registration(pid, fields).slice(0, -2)),
    await place(registration(-1, fields)),
    await place(registration(marker, fields)),
  ]
  // A fresh process imports only the module and reports each answer, so any output from the module reaches this test.
  const script = join(directory, `${randomUUID()}.ts`)
  const source = pathToFileURL(resolve(import.meta.dir, "../src/service-liveness.ts")).href
  await writeFile(
    script,
    [
      `import { registrationLiveness } from ${JSON.stringify(source)}`,
      `const files = JSON.parse(await Bun.stdin.text())`,
      `const answers = []`,
      `for (const file of files) answers.push(await registrationLiveness(file))`,
      `console.log(JSON.stringify(answers))`,
    ].join("\n"),
  )
  const child = Bun.spawn([process.execPath, script], {
    cwd: directory,
    stdin: new Blob([JSON.stringify(files)]),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  children.push(child)
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  expect(await child.exited).toBe(0)
  const printed = await stdout
  expect(JSON.parse(printed)).toEqual(["dead", "unknown", "unknown", "unknown", "unknown"])
  expect(printed + (await stderr)).not.toContain(marker)
  // And in this process.
  const answers = await Promise.all(files.map(registrationLiveness))
  expect(answers).toEqual(["dead", "unknown", "unknown", "unknown", "unknown"])
  expect(answers.join("\n")).not.toContain(marker)
})
