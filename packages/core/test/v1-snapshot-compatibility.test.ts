import { $ } from "bun"
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Snapshot } from "../src/snapshot"
import { Location } from "../src/location"
import { Project } from "../src/project"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { Bus } from "../src/bus"
import { Database } from "../src/database/database"
import { V1Migration } from "../src/database/v1-migration"
import { AbsolutePath, RelativePath } from "../src/schema"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { V1History } from "./fixture/v1-history"
import { V1Database } from "./fixture/v1-database"
import { tmpdir } from "./fixture/tmpdir"

async function repository(root: string) {
  const main = path.join(root, "main")
  const linked = path.join(root, "linked")
  await fs.mkdir(main)
  await Bun.write(path.join(main, "a.txt"), "MAIN")
  await $`git init -q ${main}`.quiet()
  await $`git -c core.fsmonitor=false add .`.cwd(main).quiet()
  await $`git -c user.name=Fixture -c user.email=fixture@opencode.test commit --no-gpg-sign -qm initial`
    .cwd(main)
    .quiet()
  const projectID = (await $`git rev-list --max-parents=0 HEAD`.cwd(main).text()).trim()
  await $`git worktree add --detach ${linked} HEAD`.cwd(main).quiet()
  return { main, linked: await fs.realpath(linked), projectID }
}

/** V1's isolated Git index and literal data/snapshot/project/sha1(normalized-worktree) layout. */
async function v1store(data: string, projectID: string, directory: string, spelling = path.normalize(directory)) {
  const store = path.join(data, "snapshot", projectID, Hash.fast(spelling))
  await fs.mkdir(path.dirname(store), { recursive: true })
  await $`git init --bare -q ${store}`.quiet()
  const env = { ...process.env, GIT_DIR: store, GIT_WORK_TREE: directory, GIT_INDEX_FILE: path.join(store, "index") }
  await Bun.write(path.join(directory, "a.txt"), "BEFORE")
  await $`git -c core.fsmonitor=false add --all`.env(env).cwd(directory).quiet()
  const before = (await $`git write-tree`.env(env).cwd(directory).text()).trim()
  await Bun.write(path.join(directory, "a.txt"), "AFTER")
  await $`git -c core.fsmonitor=false add --all`.env(env).cwd(directory).quiet()
  const after = (await $`git write-tree`.env(env).cwd(directory).text()).trim()
  const blob = (await $`git rev-parse ${after + ":a.txt"}`.env(env).cwd(directory).text()).trim()
  const diff = (await $`git diff --no-ext-diff ${before} ${after} -- .`.env(env).cwd(directory).text()).trim()
  return { store, before: Snapshot.ID.make(before), after: Snapshot.ID.make(after), blob, diff }
}
function read<A, E>(data: string, directory: string, body: Effect.Effect<A, E, Snapshot.Service>) {
  return Effect.runPromise(
    Effect.scoped(
      body.pipe(
        Effect.provide(
          AppNodeBuilder.build(Snapshot.node, [
            Global.node.replace(Global.layerWith({ data, config: path.join(data, "config") })),
            Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
          ]),
        ),
      ),
    ),
  )
}

describe("CP080 v1 snapshot store compatibility", () => {
  test("v1 root ID and SHA1 mapping serve a real preview; missing blob and wrong mapping fail, never empty-success", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const data = path.join(tmp.path, "data")
    const stored = await v1store(data, repo.projectID, repo.linked)
    const preview = V1History.transform(
      [],
      [],
      V1History.session({ revert: { messageID: SessionMessage.ID.make("msg_prompt"), diff: stored.diff } }),
    )
    expect(preview.session.revert?.files).toMatchObject([{ file: "a.txt", additions: 1, deletions: 1 }])
    expect(Hash.fast("abc")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d")
    await read(
      data,
      repo.linked,
      Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const diff = yield* snapshot.diff({ from: stored.before, to: stored.after })
        expect(diff).toHaveLength(1)
        expect(diff[0]).toMatchObject({ file: "a.txt", additions: 1, deletions: 1 })
      }),
    )
    await fs.rm(path.join(stored.store, "objects", stored.blob.slice(0, 2), stored.blob.slice(2)))
    const missing = await read(
      data,
      repo.linked,
      Effect.gen(function* () {
        return yield* (yield* Snapshot.Service).diff({ from: stored.before, to: stored.after }).pipe(Effect.exit)
      }),
    )
    expect(missing._tag).toBe("Failure")
    // Wrong project IDs and textual worktree spellings are selectors, not new authority for old hashes.
    const wrong = path.join(tmp.path, "wrong")
    const mismatched = await v1store(wrong, "different-project", repo.linked)
    const failed = await read(
      wrong,
      repo.linked,
      Effect.gen(function* () {
        return yield* (yield* Snapshot.Service)
          .diff({ from: mismatched.before, to: mismatched.after })
          .pipe(Effect.exit)
      }),
    )
    expect(failed._tag).toBe("Failure")
    // Native behavior creates the correctly addressed store when HEAD is absent; record that side effect.
    expect(await Bun.file(path.join(wrong, "snapshot", repo.projectID, Hash.fast(repo.linked), "HEAD")).exists()).toBe(
      true,
    )
    if (process.platform === "win32") {
      const alias = path.join(tmp.path, "case-spelling")
      const changed = await v1store(alias, repo.projectID, repo.linked, path.normalize(repo.linked).toUpperCase())
      expect(
        await read(
          alias,
          repo.linked,
          Effect.gen(function* () {
            return yield* (yield* Snapshot.Service).diff({ from: changed.before, to: changed.after }).pipe(Effect.exit)
          }),
        ),
      ).toMatchObject({ _tag: "Failure" })
    }
  }, 30_000)

  test("imported exact Redo stays sandbox-only; a new prompt confirms imported undo without restoring files", async () => {
    await using tmp = await tmpdir()
    const repo = await repository(tmp.path)
    const data = path.join(tmp.path, "data")
    const stored = await v1store(data, repo.projectID, repo.linked)
    await Bun.write(path.join(repo.linked, "a.txt"), "BEFORE")
    const original = path.join(tmp.path, "v1.sqlite")
    const copied = path.join(tmp.path, "copy.sqlite")
    const session = V1History.session({
      project_id: Project.ID.make(repo.projectID),
      revert: {
        messageID: SessionMessage.ID.make("msg_prompt"),
        snapshot: stored.after,
        restoreFiles: [RelativePath.make(path.join(repo.linked, "a.txt").replaceAll("\\", "/"))],
      },
    })
    await V1Database.build(
      original,
      repo.linked,
      [
        {
          session,
          messages: [V1History.user("msg_prompt", 1), V1History.assistant("msg_step", 2)],
          parts: [
            V1History.part("p_text", "msg_prompt", { type: "text", text: "Edit" }),
            V1History.part("p_start", "msg_step", { type: "step-start", snapshot: stored.before }),
            V1History.part("p_end", "msg_step", {
              type: "step-finish",
              snapshot: stored.after,
              reason: "stop",
              cost: 1,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
          ],
        },
      ],
      { worktree: repo.main, sandboxes: [repo.linked], vcs: "git" },
    )
    await fs.copyFile(original, copied)
    const main = await Bun.file(path.join(repo.main, "a.txt")).text()
    await V1Database.run(
      copied,
      data,
      Effect.gen(function* () {
        yield* V1Migration.run()
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const imported = yield* sessions.get(session.id)
        expect(imported.projectID).toBe(Project.ID.make(repo.projectID))
        expect(imported.location.directory).toBe(AbsolutePath.make(repo.linked))
        expect(imported.revert?.restoreFiles).toEqual([RelativePath.make("a.txt")])
        const undo = yield* sessions.revert
          .stage({ sessionID: session.id, messageID: SessionMessage.ID.make("msg_prompt") })
          .pipe(Effect.flip)
        expect(undo).toMatchObject({ _tag: "Snapshot.Error", refusal: { reason: "imported_history_files" } })
        yield* sessions.revert.clear(session.id)
        expect((yield* sessions.get(session.id)).revert).toBeUndefined()
        expect(yield* Effect.promise(() => Bun.file(path.join(repo.linked, "a.txt")).text())).toBe("AFTER")
        yield* Effect.promise(() => Bun.write(path.join(repo.linked, "a.txt"), "CURRENT AFTER REDO"))
        yield* bus.publish(SessionEvent.RevertEvent.Staged, {
          sessionID: session.id,
          revert: imported.revert!,
        })
        const admitted = yield* sessions.prompt({ sessionID: session.id, text: "Confirm pending undo", resume: false })
        expect(admitted.payload.text).toBe("Confirm pending undo")
        expect((yield* sessions.get(session.id)).revert).toBeUndefined()
        expect(yield* sessions.messages({ sessionID: session.id })).toEqual([])
        const db = (yield* Database.Service).db
        expect(yield* db.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      }),
      true,
    )
    expect(await Bun.file(path.join(repo.linked, "a.txt")).text()).toBe("CURRENT AFTER REDO")
    expect(await Bun.file(path.join(repo.main, "a.txt")).text()).toBe(main)
  }, 30_000)
})
