import path from "path"
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "fs/promises"

export function readText(filePath: string) {
  return readFile(filePath, "utf8")
}

export async function readJson<T>(filePath: string) {
  return JSON.parse(await readFile(filePath, "utf8")) as T
}

export async function writeText(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, content)
}

export async function appendText(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await appendFile(filePath, content)
}

export async function writeJsonAtomic(filePath: string, value: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value)).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
  await replace(temporary, filePath).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
}

// ACF: on Windows a rename over a file that another handle holds open, such as the storage watcher's reload reading
// it, fails with EPERM or EBUSY until that handle closes. A failed write lost a tab change; the service registration
// writer retries the same way.
async function replace(temporary: string, filePath: string) {
  for (let attempt = 1; ; attempt++) {
    const error = await rename(temporary, filePath).then(
      () => undefined,
      (error: unknown) => error,
    )
    if (error === undefined) return
    if (attempt >= 20 || !held(error)) throw error
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function held(error: unknown) {
  return (
    process.platform === "win32" &&
    error instanceof Error &&
    "code" in error &&
    (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES")
  )
}
