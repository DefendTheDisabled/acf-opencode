import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FileAccess } from "@opencode/core/file-access"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Permission } from "../src/permission"
import { V1Permission } from "../src/database/v1-permission"
import { cases, scopedControls } from "./fixture/v1-permission.cases"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

type Rule = Permission.Rule
const rules = (rows: ReadonlyArray<readonly [string, string, Rule["effect"]]>): Permission.Ruleset =>
  rows.map(([action, resource, effect]) => ({ action, resource, effect }))
const allow = rules([["*", "*", "allow"]])
const ask = rules([["*", "*", "ask"]])
const slash = (value: string) => value.replaceAll("\\", "/")

// Production decision: assert's composition (agent, then session) through scoped() for folder queries.
const decide = (
  request: {
    readonly action: string
    readonly resource: string
    readonly query?: boolean
    readonly metadata?: Record<string, unknown>
  },
  agent: Permission.Ruleset,
  session: Permission.Ruleset,
) =>
  request.query
    ? Permission.scoped({ action: request.action, metadata: request.metadata })(
        request.resource,
        Permission.merge(agent, session),
      ).effect
    : Permission.evaluate(request.action, request.resource, agent, session).effect

describe("V1Permission.translate", () => {
  for (const item of cases) {
    test(item.name, () => {
      const result = V1Permission.translate(item.raw)
      expect(Schema.is(V1Permission.Result)(result)).toBe(true)
      for (const secret of item.secrets ?? []) expect(JSON.stringify(result)).not.toContain(secret)
      if (item.expect.type === "refused") {
        expect(result).toEqual({ type: "refused", source: result.source, refusals: item.expect.refusals })
        return
      }
      if (result.type !== "translated") throw new Error(`expected a translation, got ${JSON.stringify(result)}`)
      expect(result.permissions).toEqual(item.expect.permissions)
      expect({
        source: result.source,
        expanded: result.expanded,
        unverified: result.unverified,
        omitted: result.omitted,
      }).toEqual({
        source: item.expect.source,
        expanded: item.expect.expanded,
        unverified: item.expect.unverified,
        omitted: item.expect.omitted ?? 0,
      })
      expect(result.narrowed).toEqual(item.expect.narrowed ?? [])
      expect(result.emitted).toBe(
        result.source - result.narrowed.filter((item) => item.operation === "dropped").length + result.expanded,
      )
      for (const check of item.checks ?? [])
        expect([check.action, check.resource, decide(check, item.agent ?? [], result.permissions ?? [])]).toEqual([
          check.action,
          check.resource,
          check.effect,
        ])
    })
  }
})

describe("V1Permission discriminating controls", () => {
  for (const item of cases)
    for (const negative of item.negatives ?? [])
      test(`${item.name}: ${negative.label}`, () => {
        expect(negative.effect).not.toBe(negative.faithful)
        expect(decide(negative, item.agent ?? [], negative.permissions)).toBe(negative.effect)
        const result = V1Permission.translate(item.raw)
        if (result.type === "translated") {
          const actual = decide(negative, item.agent ?? [], result.permissions ?? [])
          if (!result.narrowed.length) expect(actual).toBe(negative.faithful)
          if (result.narrowed.length)
            expect(["allow", "ask", "deny"].indexOf(actual)).toBeGreaterThanOrEqual(
              ["allow", "ask", "deny"].indexOf(negative.faithful),
            )
        }
      })
})

test("V1Permission refusals never degrade to NULL", () => {
  for (const item of cases.filter((entry) => entry.expect.type === "refused")) {
    const result = V1Permission.translate(item.raw)
    expect(result.type).toBe("refused")
    expect("permissions" in result).toBe(false)
    if (result.type === "refused") expect(result.refusals.length).toBeGreaterThan(0)
  }
})

describe("V1Permission folder-query controls (production scoped)", () => {
  for (const control of scopedControls)
    test(control.name, () => {
      const merged = Permission.merge(rules(control.agent), rules(control.rules))
      expect(
        Permission.scoped({ action: control.action, metadata: control.metadata })(control.resource, merged).effect,
      ).toBe(control.scoped)
      expect(Permission.evaluate(control.action, control.resource, merged).effect).toBe(control.plain)
    })
})

// The actual native FileAccess.resolve spells the resources native file tools ask about. The V1 spellings
// are computed as V1's tools computed them (named sources); V1 modules are not imported here.
function provide(directory: string, worktree: string) {
  return Effect.provide(
    LayerNode.compile(FileAccess.node, {
      replacements: [
        Permission.node.replace(permissionLayer()),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(
              location({ directory: AbsolutePath.make(directory) }, { projectDirectory: AbsolutePath.make(worktree) }),
            ),
          ),
        ),
      ],
    }),
  )
}

const translated = (rule: { readonly permission: string; readonly pattern: string; readonly action: string }) =>
  V1Permission.translate(JSON.stringify([rule]))

describe("V1Permission native path vocabulary", () => {
  it.live("a subdirectory session spells an internal file relative to the session", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const worktree = path.join(root, "repo")
        const file = path.join(worktree, "pkg", "src", "a.ts")
        yield* Effect.promise(() => fs.mkdir(path.dirname(file), { recursive: true }))
        const target = yield* (yield* FileAccess.Service).resolve({ path: file })
        // V1 asked `edit` with path.relative(instance.worktree, filePath) (V1 tool/edit.ts:104).
        const spelled = slash(path.relative(worktree, file))
        expect([target.resource, spelled]).toEqual(["src/a.ts", "pkg/src/a.ts"])
        const copy = rules([["edit", "pkg/src/*", "deny"]])
        expect(Permission.evaluate("edit", spelled, allow, copy).effect).toBe("deny")
        expect(Permission.evaluate("edit", target.resource, allow, copy).effect).toBe("allow")
        expect(translated({ permission: "edit", pattern: "pkg/src/*", action: "deny" })).toMatchObject({
          type: "translated",
          permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        })
        const star = translated({ permission: "edit", pattern: "*", action: "deny" })
        if (star.type !== "translated") throw new Error("edit * must translate")
        expect(Permission.evaluate("edit", target.resource, allow, star.permissions ?? []).effect).toBe("deny")
      }).pipe(provide(path.join(root, "repo", "pkg"), path.join(root, "repo"))),
    ),
  )

  it.live("a file outside the worktree is spelled absolute natively", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const worktree = path.join(root, "repo")
        const file = path.join(root, "other", "a.ts")
        yield* Effect.promise(() => fs.mkdir(worktree, { recursive: true }))
        const target = yield* (yield* FileAccess.Service).resolve({ path: file, kind: "file" })
        const spelled = slash(path.relative(worktree, file))
        expect([target.resource, spelled]).toEqual([slash(file), "../other/a.ts"])
        expect(target.externalDirectory?.resource).toBe(slash(path.join(root, "other", "*")))
        const copy = rules([["edit", "../other/*", "deny"]])
        expect(Permission.evaluate("edit", spelled, allow, copy).effect).toBe("deny")
        expect(Permission.evaluate("edit", target.resource, allow, copy).effect).toBe("allow")
        expect(translated({ permission: "edit", pattern: "../other/*", action: "deny" })).toMatchObject({
          type: "translated",
          permissions: [{ action: "edit", resource: "*", effect: "deny" }],
        })
      }).pipe(provide(path.join(root, "repo"), path.join(root, "repo"))),
    ),
  )

  it.live("native external_directory asks for the lexical directory through a link", () =>
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const real = path.join(root, "real")
        const link = path.join(root, "link")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(root, "repo"), { recursive: true })
          await fs.mkdir(real)
          await fs.symlink(real, link, "junction")
        })
        const target = yield* (yield* FileAccess.Service).resolve({ path: path.join(link, "a.ts"), kind: "file" })
        const lexical = slash(path.join(link, "*"))
        expect(target.externalDirectory?.resource).toBe(lexical)
        // V1 on Windows asked for the real directory (FSUtil.normalizePathPattern, V1 core/src/fs-util.ts:221-228);
        // the calibration evidence runs that actual function on a junction.
        const copy = rules([["external_directory", lexical, "allow"]])
        const scoped = Permission.scoped({ action: "external_directory" })
        expect(scoped(lexical, Permission.merge(ask, copy)).effect).toBe("allow")
        expect(scoped(slash(path.join(real, "*")), Permission.merge(ask, copy)).effect).toBe("ask")
        expect(translated({ permission: "external_directory", pattern: lexical, action: "allow" })).toMatchObject({
          type: "translated",
          permissions: [],
        })
      }).pipe(provide(path.join(root, "repo"), path.join(root, "repo"))),
    ),
  )
})
