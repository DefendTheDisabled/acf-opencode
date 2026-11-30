import { Session } from "@opencode/core/session"
import type { Snapshot } from "@opencode/core/snapshot"
import { Skill } from "@opencode/core/skill"
import {
  MessageNotFoundError,
  SessionNotFoundError,
  SkillLoadError,
  // ACF: V2-5 (CP-ocp-056). A refused undo or redo reaches the client as a 409 with its reason (failedRestore below).
  SnapshotRefusalError,
  UnknownError,
} from "@opencode/protocol/errors"
import { Snapshot as SnapshotSchema } from "@opencode/schema/snapshot"
import { Effect, Schema } from "effect"

export function missingSession(error: Session.NotFoundError) {
  return new SessionNotFoundError({
    sessionID: error.sessionID,
    message: `Session not found: ${error.sessionID}`,
  })
}

export function skillLoadFailed(error: Skill.LoadError) {
  return new SkillLoadError({ skill: Skill.ID.make(error.skill), message: error.message })
}

export function missingMessage(error: Session.MessageNotFoundError) {
  return new MessageNotFoundError({
    sessionID: error.sessionID,
    messageID: error.messageID,
    message: `Message not found: ${error.messageID}`,
  })
}

export function failedMessageDecode(error: Session.MessageDecodeError) {
  const ref = `err_${crypto.randomUUID().slice(0, 8)}`
  return Effect.logError("failed to decode session message").pipe(
    Effect.annotateLogs({ ref, sessionID: error.sessionID, messageID: error.messageID }),
    Effect.andThen(
      Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
    ),
  )
}

const isRefusal = Schema.is(SnapshotSchema.Refusal)
const unsafePath = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

const refusalText: Partial<Record<SnapshotSchema.RefusalReason, (target: string) => string>> = {
  nested_repository_boundary: (target) => `${target} is inside a separate Git repository, which is never changed.`,
  gitlink_pointer: (target) =>
    `the snapshot records ${target} as a pointer to a separate Git repository, not as file content.`,
  invalid_restore_target: (target) =>
    `${target} is not a plain file that can be safely restored (for example, it is a directory or a link).`,
}

/**
 * A refused undo or redo changed no file and the user can act on its reason, so it reaches the client as a 409.
 * Any other restore failure keeps the generic log-reference response.
 */
export function failedRestore(operation: "stage" | "clear" | "commit" | "resume" | "diff", sessionID: Session.ID) {
  const fallback = failedSnapshot(`${operation} session revert`, sessionID)
  return (error: Snapshot.Error): Effect.Effect<never, SnapshotRefusalError | UnknownError> => {
    const refusal = isRefusal(error.refusal) ? error.refusal : undefined
    if (!refusal) return fallback(error)
    const path =
      refusal.path !== undefined && Array.from(refusal.path).length <= 512 && !unsafePath.test(refusal.path)
        ? refusal.path
        : undefined
    const action = operation === "stage" ? "Undo" : "Redo"
    const message =
      operation === "diff"
        ? "File preview unavailable."
        : refusal.reason === "incomplete_coverage"
          ? "Undo refused: Snapshot coverage is incomplete or cannot be verified in the selected range. No files or messages were changed."
          : refusal.reason === "baseline_unavailable"
            ? "Undo refused: the Snapshot baseline could not be captured. No files or messages were changed."
            : refusal.reason === "saved_authority_unavailable"
              ? `${action} refused: the saved Snapshot baseline or exact file list is unavailable. No files or messages were changed. Start a new session from current files to continue; this session and its saved state remain.`
              : refusal.reason === "unresolved_marker"
                ? "Cannot continue from this undo point: Snapshot coverage is incomplete or cannot be verified in the reverted history. No messages were removed. Redo if its saved authority is available, or start a new session from current files; this session remains."
                : refusal.reason === "staged_resume"
                  ? "Resolve the staged undo with a new prompt or redo before resuming agent work. No files or messages were changed."
                  : refusal.reason === "imported_history_files"
                    ? "Undo refused: imported v1 history cannot restore files. Choose messages-only revert (files: false); files will not be restored. No files or messages were changed."
                    : `${action} refused: ${refusalText[refusal.reason]?.(path ?? "a selected path")} No files were changed.`
    return Effect.logInfo(`refused ${operation} session revert`, { reason: refusal.reason, path }).pipe(
      Effect.annotateLogs({ sessionID }),
      Effect.andThen(
        Effect.fail(
          new SnapshotRefusalError({
            reason: refusal.reason,
            ...(path === undefined ? {} : { path }),
            sessionID,
            message,
          }),
        ),
      ),
    )
  }
}

/** Snapshot repositories are host state clients cannot repair, so surface only a log reference. */
export function failedSnapshot(operation: string, sessionID: Session.ID) {
  return (error: Snapshot.Error) => {
    const ref = `err_${crypto.randomUUID().slice(0, 8)}`
    return Effect.logError(`failed to ${operation}`, { cause: error }).pipe(
      Effect.annotateLogs({ ref, sessionID }),
      Effect.andThen(
        Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
      ),
    )
  }
}
