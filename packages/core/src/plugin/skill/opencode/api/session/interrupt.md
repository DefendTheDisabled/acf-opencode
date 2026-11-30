# session/interrupt

## POST /api/session/{sessionID}/interrupt

Stop the session and the live subagent branch under it, in this server process. interrupted=true means the session accepted the interrupt or work under it was found to stop; false means there was nothing to stop. With resume=true, eligible steering work (pending steer items, compaction, moves) may continue; queued messages stay parked. To stop only the session's own execution and leave its background subagents running, use experimental.session.interruptOwn.

Parameters:
- `resume?: "true" | "false"` Set to true to resume pending steering input and next-in-line control items after interrupting.

Returns: `SessionInterruptResponse`

## Types

- `SessionInterruptResponse`: `{ interrupted: boolean }`
