// ACF: CP-ocp-114 (short-lived thread; it cannot acquire a guard, rename, open a native file or hold a key).
import { dlopen, read } from "bun:ffi"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import { parseRegistry, prepareAddress, StoreError } from "./store.js"
import type { Message, Work } from "./store-address-job.js"
import type { InterlinkNetworkIdentity } from "./identity.js"

/** Write and flush only the borrowed, already protected descriptor; the parent closes it after join. */
export function writeStage(handle: number | bigint, bytes: Uint8Array): void {
  if (typeof handle === "bigint") {
    const library = dlopen("kernel32.dll", {
      WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
      FlushFileBuffers: { args: ["u64"], returns: "i32" },
    })
    try {
      for (let offset = 0; offset < bytes.byteLength; ) {
        const count = new Uint32Array(1)
        if (
          library.symbols.WriteFile(handle, bytes.subarray(offset), bytes.byteLength - offset, count, null) === 0 ||
          !count[0]
        )
          throw new StoreError("vault", "The address stage write failed")
        offset += count[0]
      }
      if (!library.symbols.FlushFileBuffers(handle)) throw new StoreError("vault", "The address stage flush failed")
    } finally {
      library.close()
    }
  } else {
    const library = dlopen("libc.so.6", {
      write: { args: ["i32", "ptr", "u64"], returns: "i64" },
      fsync: { args: ["i32"], returns: "i32" },
      __errno_location: { args: [], returns: "ptr" },
    })
    try {
      for (let offset = 0; offset < bytes.byteLength; ) {
        const count = library.symbols.write(handle, bytes.subarray(offset), BigInt(bytes.byteLength - offset))
        const errno = count < 0n ? library.symbols.__errno_location() : null
        if (errno !== null && read.i32(errno) === 4) continue
        if (count <= 0n) throw new StoreError("vault", "The address stage write failed")
        offset += Number(count)
      }
      if (library.symbols.fsync(handle) !== 0) throw new StoreError("vault", "The address stage flush failed")
    } finally {
      library.close()
    }
  }
}

if (!isMainThread && parentPort) {
  const port = parentPort
  const { work, snapshot } = workerData as { work: Work; snapshot: Uint8Array }
  const send = (message: Message) => port.postMessage(message)
  const fail = (cause: unknown) => {
    send(
      cause instanceof StoreError
        ? { type: "fault", cause: cause.cause, message: cause.message }
        : { type: "fault", message: "The address snapshot or candidate could not be verified" },
    )
    port.close()
  }
  if (work.kind === "prepare" && work.mode === "crash") throw new Error("Fixture address preparation crash")
  try {
    if (work.kind === "inspect") {
      send({ type: "inspected", generation: parseRegistry(snapshot).generation })
      port.close()
    } else {
      const draft = prepareAddress(work.request, snapshot)
      port.once("message", (signed: InterlinkNetworkIdentity.SignedRecord) => {
        try {
          const { encoded, ...value } = draft.finish(signed)
          writeStage(work.handle, encoded)
          if (work.mode === "js-stuck" || work.mode === "native-sleep") {
            port.ref()
            send({ type: "waiting" })
            if (work.mode === "native-sleep") Bun.sleepSync(2_500)
            else
              for (;;) {
                /* Fixture-only loop; Bun must interrupt its VM. */
              }
            return
          }
          send({ type: "prepared", value })
          port.close()
        } catch (cause) {
          fail(cause)
        }
      })
      send({ type: "draft", version: draft.version, label: draft.label })
    }
  } catch (cause) {
    fail(cause)
  }
}
