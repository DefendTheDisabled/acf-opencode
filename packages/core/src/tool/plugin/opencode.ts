export * as OpenCodeTools from "./opencode.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Schema } from "effect"
import path from "path"
import { toolFailure } from "../runtime.js"
import { FileAccess } from "../../file-access.js"
import { Git } from "../../git.js"
import { Permission } from "../../permission.js"
import { Worktree } from "../../worktree.js"

export const RenameInput = Schema.Struct({
  sessionID: Schema.optionalKey(Session.ID).annotate({ description: "Omit to rename the current session." }),
  title: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "New session title." }),
})

const RenameOutput = Schema.Struct({ sessionID: Session.ID, title: Schema.String })

export const MoveInput = Schema.Struct({
  sessionID: Schema.optionalKey(Session.ID).annotate({ description: "Omit to move the current session." }),
  directory: AbsolutePath.check(Schema.isMinLength(1)).annotate({
    description: "Destination directory, relative to the target session's directory or absolute. Supports ~.",
  }),
})

const MoveOutput = Schema.Struct({ sessionID: Session.ID, directory: AbsolutePath })

export const WorktreeCreateInput = Schema.Struct({
  name: Schema.Trim.check(Schema.isNonEmpty()).annotate({ description: "Worktree name." }),
})

export const WorktreeRemoveInput = Schema.Struct({
  directory: AbsolutePath.check(Schema.isMinLength(1)).annotate({
    description: "Absolute path of the worktree to remove.",
  }),
  force: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Discard modified and untracked files. Only set this when the user has confirmed forced removal.",
  }),
})

const WorktreeRemoveOutput = Schema.Struct({ directory: AbsolutePath, removed: Schema.Boolean })

export const ModelsInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Text to search for in model names and IDs.",
  }),
  provider: Schema.optionalKey(Schema.String).annotate({
    description: "Provider ID or name to filter by. Try your own provider first.",
  }),
  type: Schema.optionalKey(Schema.Literals(["chat", "image", "video"])).annotate({
    description: [
      'Which kind of model to list. Defaults to "chat".',
      '"chat": a language model (LLM). Powers sessions, agents and subagents, and can call tools.',
      '"image": generates or edits images from a prompt. It can\'t chat or call tools.',
      '"video": generates videos from a prompt. It can\'t chat or call tools.',
    ].join("\n"),
  }),
  all: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include older versions of each model family. By default only the newest version is listed.",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: "Maximum number of models to return. Defaults to 20.",
  }),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Number of models to skip, for paging through results.",
  }),
})

const ModelEntry = Schema.Struct({
  id: Schema.String.annotate({ description: "providerID/modelID" }),
  name: Schema.String,
  released: Model.Info.fields.time.fields.released.annotate({
    description: "Release date as a Unix timestamp in milliseconds, or 0 when unknown.",
  }),
  variants: Schema.Array(Model.VariantID),
  cost: Model.Info.fields.cost.annotate({ description: "Pricing in USD per million tokens." }),
  status: Model.Info.fields.status,
})

const ModelsOutput = Schema.Struct({
  total: Schema.Int.annotate({ description: "Number of matching models across all pages." }),
  next: Schema.NullOr(Schema.Int).annotate({ description: "Offset of the next page, or null on the last page." }),
  providers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      models: Schema.Array(ModelEntry).annotate({ description: "Newest first." }),
    }),
  ).annotate({ description: "Matching models grouped by provider. Your own provider comes first." }),
})

export const Plugin = {
  id: "opencode.tools",
  effect: Effect.fn("OpenCodeTools.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    // ACF: session_move decides on real folders, with links (on Windows, also junctions) resolved.
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    // Windows keeps the spelling it was given when the real path differs only in case, as FSUtil.resolve does.
    const real = (value: string) =>
      fs
        .realPath(value)
        .pipe(
          Effect.map((found) =>
            AbsolutePath.make(
              process.platform === "win32" && found.toLowerCase() === value.toLowerCase() ? value : found,
            ),
          ),
        )
    const known = (value: string) => real(value).pipe(Effect.orElseSucceed(() => undefined))
    const same = (left: string, right: string) => path.relative(left, right) === ""
    // A missing destination, or one whose real folder can't be found, is refused before any approval or move.
    const destination = Effect.fnUntraced(function* (requested: AbsolutePath) {
      const info = yield* fs.stat(requested).pipe(Effect.orElseSucceed(() => undefined))
      if (info?.type !== "Directory") return yield* Effect.fail(new Error(`${requested} is not an existing directory`))
      const directory = yield* real(requested)
      // The move trims what it is given, so a real folder whose path begins or ends with whitespace would be moved to a
      // different path from the one decided. Such names are rare, so they are refused.
      if (directory.trim() !== directory)
        return yield* Effect.fail(
          new Error(`${JSON.stringify(directory)} begins or ends with whitespace, so a session cannot be moved there`),
        )
      return directory
    })
    // Inside the session's folder or its project's checkout, both by their real folders: a session opened through a
    // link moves within its project without an ask. A project at a filesystem root (the global project) counts no
    // further, as in FileAccess.
    const inside = Effect.fnUntraced(function* (directory: AbsolutePath) {
      const project = path.resolve(ctx.location.project.directory)
      const roots = [ctx.location.directory, ...(project === path.parse(project).root ? [] : [project])]
      for (const root of roots) {
        const resolved = yield* known(root)
        if (resolved && FSUtil.contains(resolved, directory)) return true
      }
      return false
    })
    // A stored worktree row is not proof of membership: clones that share a remote share a project ID, a row can
    // outlive its checkout, and a checkout's own Git files can name any common directory. A row exempts a destination
    // inside it only while both sides agree now: this project's repository lists the row's folder among its worktrees
    // (git worktree list, run in the project's checkout and read exactly), and that folder is the top of a checkout
    // whose common directory is the repository's. Anything missing or uncertain, and other worktree strategies, get the
    // ordinary ask. Rows are stored as real paths, so a destination inside none of them costs no Git process.
    const checkout = Effect.fnUntraced(function* (directory: AbsolutePath) {
      const rows = yield* ctx.worktree.list({ projectID: ctx.location.project.id }).pipe(Effect.orElseSucceed(() => []))
      if (!rows.some((row) => FSUtil.contains(row.directory, directory))) return false
      const own = yield* git.repo.discover(ctx.location.project.directory)
      const common = own ? yield* known(own.commonDirectory) : undefined
      if (!own || !common) return false
      const listed = yield* git.worktree.list(own, { exact: true }).pipe(Effect.orElseSucceed(() => []))
      for (const entry of listed) {
        const top = yield* known(entry.directory)
        if (!top || !FSUtil.contains(top, directory) || !rows.some((row) => same(row.directory, top))) continue
        const repository = yield* git.repo.discover(top)
        const local = repository ? yield* known(repository.worktree) : undefined
        const shared = repository ? yield* known(repository.commonDirectory) : undefined
        if (local && shared && same(local, top) && same(shared, common)) return true
      }
      return false
    })
    const hook = (event: SessionHooks["context"]) =>
      Effect.sync(() => {
        const text =
          "execute" in event.tools
            ? "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session.move` and make the worktree the session's working directory."
            : "opencode_session_move" in event.tools
              ? "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider calling `opencode_session_move` to make the worktree the session's working directory."
              : undefined
        if (text) event.system.push(SystemPart.make(text))
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
    yield* ctx.tool
      .transform((draft) => {
        draft.namespace({
          name: "opencode",
          description:
            "Tools for managing OpenCode itself, such as working with sessions and worktrees, searching the available models, and reading MCP resources.",
        })
        draft.add({
          name: "rename",
          description:
            "Rename a session, or omit sessionID to rename the current session. Use a short, specific title that summarizes the work being done.",
          input: RenameInput,
          output: RenameOutput,
          options: { namespace: "opencode.session", codemode: true },
          execute: (input, context) => {
            const sessionID = input.sessionID ?? context.sessionID
            const title = input.title.trim()
            if (!title) return Effect.fail(new ToolFailure({ message: "Session title must not be empty" }))
            return ctx.session.update({ sessionID, title }).pipe(
              Effect.as({
                output: { sessionID, title },
                content: `Renamed session ${sessionID} to ${title}.`,
              }),
              Effect.mapError((error) => new ToolFailure({ message: `Unable to rename session ${sessionID}`, error })),
            )
          },
        })
        draft.add({
          name: "move",
          description:
            "Move a session to another directory, or omit sessionID to move the current session. The current session moves at the next safe boundary; do not run destination-dependent tools in the same execute call.",
          input: MoveInput,
          output: MoveOutput,
          options: { namespace: "opencode.session", codemode: { pinned: true } },
          execute: (input, context) =>
            Effect.gen(function* () {
              const sessionID = input.sessionID ?? context.sessionID
              const session = yield* ctx.session.get({ sessionID })
              const requested = AbsolutePath.make(
                FileAccess.resolvePath(session.location.directory, input.directory.trim()),
              )
              // ACF: the decision and the move both use the real folder the path reaches, so a link in the project
              // that leads out of it asks for that folder, and the move is given that folder.
              const directory = yield* destination(requested)
              // The destination becomes the session's internal directory, so leaving the project
              // needs the same approval as reaching outside it. The project's own worktrees don't.
              const target = yield* access.resolve({ path: directory, kind: "directory" })
              // ACF: upstream-early #62204. Unlike upstream, the ask is for writing: everything under the
              // destination counts as inside the project afterwards, so the shared OS temp root's read exemption
              // must not apply to it.
              if (target.externalDirectory && !(yield* inside(directory)) && !(yield* checkout(directory)))
                yield* access.authorizeExternal([target], context, undefined, { intent: "write" })
              // ACF: the path is resolved again just before the move and must still reach the folder decided on, so a
              // change while the ask was open refuses the move. A link swapped in after this re-check, before the move
              // takes effect, is a remaining gap.
              if ((yield* destination(requested)) !== directory)
                return yield* Effect.fail(
                  new Error(`${requested} no longer leads to ${directory}, so the session was not moved`),
                )
              yield* ctx.session.move({
                sessionID,
                directory,
                delivery: "steer",
              })
              return {
                output: { sessionID, directory },
                content: `Moved session ${sessionID} to ${directory}.`,
              }
            }).pipe(
              Effect.mapError(
                (error) => new ToolFailure({ message: `Unable to move session to ${input.directory}`, error }),
              ),
            ),
        })
        draft.add({
          name: "worktree_create",
          description: "Create a named worktree. Returns its directory.",
          input: WorktreeCreateInput,
          output: Worktree.Info,
          options: { namespace: "opencode", codemode: { pinned: true } },
          execute: (input) =>
            ctx.worktree.create({ projectID: ctx.location.project.id, name: input.name }).pipe(
              Effect.map((output) => ({ output, content: `Created worktree in ${output.directory}.` })),
              Effect.mapError(
                (error) => new ToolFailure({ message: `Unable to create worktree ${input.name}`, error }),
              ),
            ),
        })
        draft.add({
          name: "worktree_list",
          description: "List a repository's worktrees.",
          input: Schema.Struct({}),
          output: Schema.Struct({ worktrees: Worktree.List }),
          options: { namespace: "opencode", codemode: { pinned: true } },
          execute: () =>
            ctx.worktree.list({ projectID: ctx.location.project.id }).pipe(
              Effect.map((worktrees) => ({ output: { worktrees } })),
              Effect.mapError((error) => new ToolFailure({ message: "Unable to list worktrees", error })),
            ),
        })
        draft.add({
          name: "worktree_remove",
          description:
            "Remove a worktree. The repository location selects configuration; directory identifies the worktree to remove.",
          input: WorktreeRemoveInput,
          output: WorktreeRemoveOutput,
          options: { namespace: "opencode", codemode: { pinned: true }, permission: "edit" },
          execute: (input, context) =>
            Effect.gen(function* () {
              // Removing a worktree deletes files, so it requires the same approval as editing them.
              const target = yield* access.resolve({ path: input.directory, kind: "directory" })
              yield* permission.assert({
                action: "edit",
                resources: [target.resource],
                save: [FileAccess.always(target)],
                ...Permission.invocation(context),
              })
              yield* ctx.worktree
                .remove({
                  projectID: ctx.location.project.id,
                  directory: target.absolute,
                  force: input.force ?? false,
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: removeFailure(target.absolute, error) })))
              return {
                output: { directory: target.absolute, removed: true },
                content: `Removed worktree ${target.absolute}.`,
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to remove worktree ${input.directory}`))),
        })
        draft.add({
          name: "models",
          description:
            "Search the models available to use. Use this to turn a model name the user mentions into an exact reference for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not mean free.",
          input: ModelsInput,
          output: ModelsOutput,
          options: { namespace: "opencode", codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              const offset = input.offset ?? 0
              const limit = input.limit ?? 20
              const own = (yield* ctx.session.get({ sessionID: context.sessionID })).model?.providerID
              const terms = input.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? []
              const names = new Map((yield* ctx.provider.list()).data.map((provider) => [provider.id, provider.name]))
              const provider = input.provider?.toLowerCase()
              const matching = (yield* ctx.model.list({ types: [input.type ?? "chat"] })).data
                .filter(
                  (model) =>
                    provider === undefined ||
                    model.providerID.toLowerCase() === provider ||
                    names.get(model.providerID)?.toLowerCase() === provider,
                )
                .filter((model) => {
                  const text = `${model.providerID}/${model.id} ${model.name}`.toLowerCase()
                  return terms.every((term) => text.includes(term))
                })
                .toSorted(
                  (left, right) =>
                    Number(right.providerID === own) - Number(left.providerID === own) ||
                    left.providerID.localeCompare(right.providerID) ||
                    right.time.released - left.time.released,
                )
                // When browsing, hide older versions only: a family's same-day siblings, like free and paid offerings,
                // stay listed. A search lists every match, so a version the user names is never hidden.
                .filter((model, _, sorted) => {
                  if (input.all || terms.length > 0 || model.family === undefined) return true
                  const newest = sorted.find(
                    (other) => other.providerID === model.providerID && other.family === model.family,
                  )
                  return newest?.time.released === model.time.released
                })
              const page = matching.slice(offset, offset + limit)
              const providers = Array.from(new Set(page.map((model) => model.providerID))).map((id) => ({
                id,
                name: names.get(id) ?? id,
                models: page
                  .filter((model) => model.providerID === id)
                  .map((model) => ({
                    id: `${model.providerID}/${model.id}`,
                    name: model.name,
                    released: model.time.released,
                    variants: model.variants.map((variant) => variant.id),
                    cost: model.cost,
                    status: model.status,
                  })),
              }))
              return {
                output: {
                  providers,
                  total: matching.length,
                  next: offset + limit < matching.length ? offset + limit : null,
                },
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to list models", error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

// Worktree errors carry no model-facing message, and Git's own text suggests forcing removal.
function removeFailure(directory: string, error: unknown) {
  if (error instanceof Worktree.DirectoryUnavailableError)
    return `Unable to remove worktree ${directory}: the directory does not exist or is not a directory.`
  if (error instanceof Worktree.InvalidDirectoryError)
    return `Unable to remove ${directory}: it is not a worktree of this project. Use worktree_list to see the project's worktrees.`
  if (error instanceof Worktree.StrategyUnavailableError)
    return `Unable to remove worktree ${directory}: its worktree strategy ${error.strategy} is not available.`
  if ((error instanceof Git.WorktreeError || error instanceof Worktree.OperationError) && error.forceRequired)
    return `Unable to remove worktree ${directory}: it has modified or untracked files.`
  return `Unable to remove worktree ${directory}.`
}
