// ACF: CP-ocp-114 (one service-owned address preparation; no in-process fallback).
import { Worker } from "node:worker_threads"
import { BackendError, StoreError, type AddressRequest, type AddressPublication } from "./store.js"
import type { InterlinkNetworkIdentity } from "./identity.js"

export type WorkControls = {
  readonly budgetMs?: number
  readonly mode?: "crash" | "js-stuck" | "native-sleep"
  readonly waiting?: () => void
  readonly joined?: () => void
}
export type Work =
  | { kind: "inspect" }
  | { kind: "prepare"; request: AddressRequest; handle: number | bigint; mode?: WorkControls["mode"] }
export type PreparedAddress = {
  preimage: string
  image: string
  notBefore: number
  notAfter: number
  size: number
  publication: AddressPublication
}
export type Message =
  | { type: "draft"; version: string; label: string }
  | { type: "prepared"; value: PreparedAddress }
  | { type: "inspected"; generation: string }
  | { type: "fault"; cause?: StoreError["cause"]; message: string }
  | { type: "waiting" }

async function run<A>(
  work: Work,
  bytes: Uint8Array,
  deadline: number,
  signal: AbortSignal | undefined,
  reply: (message: Message, worker: Worker) => { value: A } | undefined,
  joined?: () => void,
  earlyFailure?: (reason: BackendError) => void,
): Promise<A> {
  const error = (code: string) => new BackendError("address-preparation", code)
  const recent = () => !signal?.aborted && performance.now() < deadline
  if (!recent()) throw error(signal?.aborted ? "stopped" : "timeout")
  // The native reader supplies owned, bounded bytes. Transfer rather than clone the near-cap image.
  const snapshot =
    bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.buffer.byteLength <= bytes.byteLength + 1
      ? bytes
      : new Uint8Array(bytes)
  const worker = new Worker(new URL("./store-address.worker.js", import.meta.url), {
    workerData: { work, snapshot },
    transferList: [snapshot.buffer as ArrayBuffer],
    env: {},
    execArgv: [],
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let revoke = () => {}
  let exited = false
  const exit = new Promise<void>((resolve) =>
    worker.once("exit", () => {
      exited = true
      resolve()
    }),
  )
  try {
    return await new Promise<A>((resolve, reject) => {
      let active = true
      const stop = (code: string) => {
        if (!active) return
        active = false
        const failure = error(code)
        if (code === "timeout" || code === "stopped") earlyFailure?.(failure)
        reject(failure)
      }
      revoke = () => stop("stopped")
      signal?.addEventListener("abort", revoke, { once: true })
      worker.on("error", () => stop("worker-failed"))
      worker.on("messageerror", () => stop("worker-failed"))
      void exit.then(() => {
        if (active) stop("worker-exited")
      })
      timer = setTimeout(() => stop("timeout"), Math.max(0, deadline - performance.now()))
      worker.on("message", (message: Message) => {
        if (!active) return
        if (!recent()) return stop(signal?.aborted ? "stopped" : "timeout")
        try {
          if (message.type === "fault") {
            if (message.cause === undefined) throw error("invalid-snapshot-or-candidate")
            throw new StoreError(message.cause, message.message)
          }
          const result = reply(message, worker)
          if (result !== undefined) {
            active = false
            resolve(result.value)
          }
        } catch (cause) {
          active = false
          reject(cause)
        }
      })
      if (signal?.aborted) revoke()
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", revoke)
    // Bun exit is posted after VM disposal. Release no borrowed handle in the synchronous exit listener:
    // the native parent joins the OS thread after the listener, before this awaited continuation.
    if (!exited) await worker.terminate()
    await exit
    joined?.()
  }
}

export function prepareInWorker(
  request: AddressRequest,
  bytes: Uint8Array,
  handle: number | bigint,
  deadline: number,
  signal: AbortSignal | undefined,
  sign: (version: string, label: string) => InterlinkNetworkIdentity.SignedRecord,
  controls?: WorkControls,
  earlyFailure?: (reason: BackendError) => void,
): Promise<PreparedAddress> {
  let recordID: string | undefined
  return run(
    { kind: "prepare", request, handle, mode: controls?.mode },
    bytes,
    deadline,
    signal,
    (message, worker) => {
      if (message.type === "draft" && recordID === undefined) {
        const signed = sign(message.version, message.label)
        recordID = signed.id
        worker.postMessage(signed)
        return
      }
      if (message.type === "waiting" && (controls?.mode === "js-stuck" || controls?.mode === "native-sleep")) {
        controls.waiting?.()
        return
      }
      if (message.type === "prepared" && recordID !== undefined && message.value.publication.recordID === recordID)
        return { value: message.value }
      throw new BackendError("address-preparation", "unexpected-reply")
    },
    controls?.joined,
    earlyFailure,
  )
}

export function inspectInWorker(bytes: Uint8Array, deadline: number, signal?: AbortSignal): Promise<string> {
  return run({ kind: "inspect" }, bytes, deadline, signal, (message) => {
    if (message.type !== "inspected") throw new BackendError("address-inspection", "unexpected-reply")
    return { value: message.generation }
  })
}
