// ACF (CP-ocp-109): ChatGPT usage figures, read with Core's own ChatGPT sign-in. The token, the ChatGPT account id
// and any email never leave this module; nothing is stored but one in-memory slot.
import type { UsageLimits } from "@opencode/schema/usage-limits"
import { Clock, Effect, Option, Schema, Semaphore } from "effect"
import { App } from "../../app.js"
import { Integration } from "../../integration.js"
import { browserMethodID, headlessMethodID } from "./openai.js"

/** The address the Codex CLI's `/status` reads (openai/codex `backend-client/src/client/rate_limit_resets.rs`). */
export const url = "https://chatgpt.com/backend-api/wham/usage"
/**
 * One deadline for the whole ask: waiting for plugins, credential resolution including any refresh it waits on,
 * request and body. It sits under the Usage view's 10 s reader timeout, so a slow ask still answers.
 */
export const deadline = 8_000
const floor = 60_000
const codex = new Set<string>([browserMethodID, headlessMethodID])
const lengths = new Map<number, UsageLimits.SubscriptionWindow["key"]>([
  [18_000, "5h"],
  [604_800, "7d"],
])

// The Codex client's own status labels where title-casing the plan id would read wrong
// (openai/codex c0cc9fc820, codex-rs/tui/src/subscription.rs). Other ids are title-cased.
const labels = new Map([
  ["prolite", "Pro 100"],
  ["pro", "Pro 200"],
  ["promax", "Pro 500"],
  ["team", "Business"],
  ["self_serve_business_usage_based", "Business"],
  ["self_serve_business_prolite", "Business Premium"],
  ["business", "Enterprise"],
  ["ent26", "Enterprise"],
  ["enterprise_cbp_usage_based", "Enterprise"],
  ["enterprise_cbp_automation", "Enterprise (Automation)"],
])

const Window = Schema.NullOr(
  Schema.Struct({ used_percent: Schema.Number, limit_window_seconds: Schema.Number, reset_at: Schema.Number }),
)
// Only these fields are decoded; the reply's account id, user id and anything else are never read.
const Reply = Schema.Struct({
  plan_type: Schema.String,
  rate_limit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ primary_window: Schema.optional(Window), secondary_window: Schema.optional(Window) }),
    ),
  ),
})
const decode = Schema.decodeUnknownOption(Reply)

type Usage = UsageLimits.Subscription
type Figures = Omit<Usage, "state">

// One process-wide slot for the current sign-in: when Core last asked, whether that ask failed, and the sign-in's
// last good figures. A read finding another sign-in, or none, forgets it, so figures never cross sign-ins.
let memory: { key: string; asked: number; failed: boolean; figures?: Figures } | undefined
const lock = Semaphore.makeUnsafe(1)

/**
 * Every answer carries the figures Core holds for the current sign-in, or none; `state` is how its last ask went
 * (`unavailable` before the first). Without `refresh` this answers at once from memory and never asks OpenAI, even
 * while an ask is in flight. With it, Core asks unless it asked for this sign-in less than a minute ago (a failed ask
 * counts); a refresh arriving during an ask waits for that ask and shares its result. `ready` runs inside the
 * deadline before the credential is resolved. An ask whose sign-in is no longer the active one when it ends keeps
 * and shows nothing. Never fails: anything unexpected is `unavailable`.
 */
export const read = <R = never>(input: {
  integration: Integration.Interface
  app: App.Info
  refresh?: boolean
  url?: string
  ready?: Effect.Effect<void, never, R>
}) =>
  Effect.gen(function* () {
    const connection = yield* input.integration.connection.active(Integration.ID.make("openai"))
    const signedIn = connection?.type === "credential" && connection.method === "oauth" ? connection : undefined
    const key = signedIn && codex.has(signedIn.methodID ?? "") ? signedIn.id : undefined
    if (memory?.key !== key) memory = undefined
    if (!signedIn) return empty("not_signed_in")
    if (!key) return empty("unsupported")
    const held = () => (memory?.key === key ? memory : undefined)
    const fresh = (at: number) => {
      const slot = held()
      return slot && at - slot.asked < floor
    }
    if (!input.refresh || fresh(yield* Clock.currentTimeMillis)) return answer(held())
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis
        if (fresh(at)) return answer(held())
        const figures = yield* Effect.gen(function* () {
          if (input.ready) yield* input.ready
          const credential = yield* input.integration.connection.resolve(signedIn)
          if (credential?.type !== "oauth" || !codex.has(credential.methodID)) return undefined
          return yield* request({
            access: credential.access,
            accountID: typeof credential.metadata?.accountID === "string" ? credential.metadata.accountID : undefined,
            userAgent: App.useragent(input.app),
            url: input.url,
          })
        }).pipe(
          Effect.timeoutOrElse({ duration: deadline, orElse: () => Effect.succeed(undefined) }),
          Effect.orElseSucceed(() => undefined),
          Effect.catchDefect(() => Effect.succeed(undefined)),
        )
        // The sign-in changed during the ask: neither keep nor show what it brought.
        const current = yield* input.integration.connection.active(Integration.ID.make("openai"))
        if (current?.type !== "credential" || current.id !== key) return empty("unavailable")
        memory = { key, asked: at, failed: !figures, figures: figures ?? held()?.figures }
        return answer(memory)
      }),
    )
  }).pipe(Effect.catchDefect(() => Effect.succeed(empty("unavailable"))))

/** One GET with the given token, no redirects; `undefined` for any failure. Callers bound it with `deadline`. */
export const request = (input: { access: string; accountID?: string; userAgent: string; url?: string }) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(input.url ?? url, {
        headers: {
          authorization: `Bearer ${input.access}`,
          "User-Agent": input.userAgent,
          ...(input.accountID ? { "ChatGPT-Account-Id": input.accountID } : {}),
        },
        redirect: "error",
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return undefined
      }
      return (await response.json()) as unknown
    },
    // A constant: no cause, message or body crosses this boundary.
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.flatMap((body) => Clock.currentTimeMillis.pipe(Effect.map((now) => parse(body, now)))),
    Effect.orElseSucceed(() => undefined),
  )

function parse(body: unknown, now: number): Figures | undefined {
  const reply = Option.getOrUndefined(decode(body))
  if (!reply) return
  const windows = [reply.rate_limit?.primary_window, reply.rate_limit?.secondary_window]
    .flatMap((item) => {
      const key = item ? lengths.get(item.limit_window_seconds) : undefined
      return item && key ? [{ key, usedPercent: item.used_percent, resetAt: item.reset_at * 1000 }] : []
    })
    .toSorted((a, b) => a.key.localeCompare(b.key))
  const plan = !/^[a-z][a-z0-9_]{0,31}$/.test(reply.plan_type)
    ? undefined
    : (labels.get(reply.plan_type) ??
      reply.plan_type
        .split("_")
        .filter(Boolean)
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(" "))
  return { ...(plan ? { plan } : {}), windows, sampledAt: now }
}

/** What Core holds, and whether its last ask succeeded. */
function answer(slot?: { failed: boolean; figures?: Figures }): Usage {
  if (!slot?.figures) return empty("unavailable")
  return { state: slot.failed ? "unavailable" : "ok", ...slot.figures }
}

/** An answer holding no figures. */
export function empty(state: Usage["state"]): Usage {
  return { state, windows: [], sampledAt: 0 }
}

export * as OpenAIUsage from "./openai-usage.js"
