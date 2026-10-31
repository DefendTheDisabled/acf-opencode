// Compile-only Core check, intentionally outside the portable manifest.
import type { NoticePolicy } from "@opencode/plugin/effect/session"
import type { ContextNoticePolicy } from "@opencode/plugin/effect/acf-context"

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
type Narrow = Omit<NoticePolicy, "requestOnly"> & { readonly requestOnly: "allow" }
export type NoticePolicyMatches = Assert<Same<ContextNoticePolicy, NoticePolicy>>
// @ts-expect-error a narrowed allow-only policy must not pass the same equality check
export type NoticePolicyNegative = Assert<Same<ContextNoticePolicy, Narrow>>
