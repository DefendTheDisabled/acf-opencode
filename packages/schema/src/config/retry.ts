export * as ConfigRetry from "./retry.js"

import { Schema } from "effect"
import { PositiveInt, optional } from "../schema.js"

export class Info extends Schema.Class<Info>("Config.Retry")({
  persistent: Schema.Boolean.pipe(optional).annotate({
    description:
      "Keep retrying long-running work: wait out usage limits that a retryable failure, not an unfinished response, marks with the response header x-opencode-retry: limit and a stated wait (a provider plugin is meant to set the mark; its origin is not checked), proposing up to 7 days per wait, which a retry hook can change; retry interrupted answers under their own allowance; and retry other failures in the outage lane, after nominal waits doubling from 2 to 256 seconds, stopping at the failure after eight retries in one outage streak, or sooner once give_up_after of outage time has passed. Defaults to true (ACF: CP-ocp-117); false restores the standard policy.",
  }),
  give_up_after: Schema.Union([PositiveInt, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        "With persistent retry, how much failing time in milliseconds, excluding marked usage-limit waits, ends retrying at the next failure; a marked usage-limit failure is still retried after it. Defaults to 10800000 (3 hours); false removes this time limit, leaving the outage lane's eight-retry stop.",
    }),
}) {}
