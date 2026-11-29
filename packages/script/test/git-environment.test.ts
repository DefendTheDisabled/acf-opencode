import { $ } from "bun"
import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { git } from "../src/git"
import { gitEnvironment } from "../src/git-environment"

const redirects = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]

describe("script Git child environment", () => {
  test.each(redirects)(
    "removes inherited %s and its Windows case variant without dropping auth or ordinary values",
    (name) => {
      const preserved = {
        PATH: "inert-path",
        HOME: "inert-home",
        TEMP: "inert-temp",
        GIT_ASKPASS: "inert-askpass",
        CONTROL: "retained",
      }
      const mixed = name.toLowerCase().replace("git", "GiT")
      expect(gitEnvironment({ ...preserved, [name]: "foreign", UNDEFINED: undefined })).toEqual(preserved)
      expect(gitEnvironment({ ...preserved, [mixed]: "foreign" })).toEqual(
        process.platform === "win32" ? preserved : { ...preserved, [mixed]: "foreign" },
      )
    },
  )

  test("raw branch query sees the foreign repository; Script.channel sees the intended branch", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sg-"))
    const intended = path.join(root, "p")
    const foreign = path.join(root, "f")
    await fs.mkdir(intended)
    await fs.mkdir(foreign)
    try {
      await git`git init -q -b safe02-intended`.cwd(intended)
      await git`git init -q -b safe02-foreign`.cwd(foreign)
      const environment = {
        ...gitEnvironment(process.env),
        GIT_DIR: path.join(foreign, ".git"),
        GIT_WORK_TREE: foreign,
        OPENCODE_CHANNEL: "",
        OPENCODE_BUMP: "",
        OPENCODE_VERSION: "",
      }
      expect((await $`git branch --show-current`.cwd(intended).env(environment).text()).trim()).toBe("safe02-foreign")
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", path.join(import.meta.dir, "fixture", "channel.ts")],
        {
          cwd: intended,
          env: environment,
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(exit, stderr).toBe(0)
      expect(stdout).toContain("SAFE02_CHANNEL=safe02-intended")
      expect(stdout).not.toContain("SAFE02_CHANNEL=safe02-foreign")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("the updater's --exec-path identity query does not consume any of the six redirect channels", async () => {
    const expected = await git`git --exec-path`.text()
    const contaminated = await $`git --exec-path`
      .env({
        ...gitEnvironment(process.env),
        ...Object.fromEntries(redirects.map((name) => [name, "inert-invalid-path"])),
      })
      .text()
    expect(contaminated).toBe(expected)
  })

  test("pure environment export runs in Node without importing Bun", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sn-"))
    try {
      const node = Bun.which("node")
      if (!node) throw new Error("The approved Node executable is unavailable")
      const source = await Bun.file(path.join(import.meta.dir, "../src/git-environment.ts")).text()
      const compiled = new Bun.Transpiler({ loader: "ts", target: "node" }).transformSync(source)
      const module = path.join(root, "environment.mjs")
      await Bun.write(module, compiled)
      const child = Bun.spawn(
        [
          node,
          "--input-type=module",
          "--eval",
          `import { gitEnvironment } from ${JSON.stringify(pathToFileURL(module).href)}; console.log(JSON.stringify(gitEnvironment({ GIT_DIR: "foreign", CONTROL: "retained" })))`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(exit, stderr).toBe(0)
      expect(JSON.parse(stdout)).toEqual({ CONTROL: "retained" })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("census guard discriminates raw calls from per-command construction, not unrelated env occurrences", () => {
    expect(unsafe('Bun.spawnSync(["git", "status"], { env: gitEnvironment(process.env) })')).toEqual([])
    expect(unsafe('Bun.spawnSync(["git", "status"]); const unrelated = gitEnvironment(process.env)')).toHaveLength(1)
    expect(unsafe('execFileSync("git", ["show"], { env: gitEnvironment(process.env) })')).toEqual([])
    expect(unsafe('execFileSync("git", ["show"], { env: process.env })')).toHaveLength(1)
    expect(unsafe("$`git status`.cwd(root).env(gitEnvironment(env)).text()")).toEqual([])
    expect(unsafe("$`git status`.cwd(root).env(env).text()")).toHaveLength(1)
    expect(
      unsafe(
        "ChildProcess.make(gitExecutable, args, { env: GitEnvironment.gitEnvironment(process.env), extendEnv: false })",
      ),
    ).toEqual([])
    expect(
      unsafe(
        "ChildProcess.make(gitExecutable, args, { env: GitEnvironment.gitEnvironment(process.env), extendEnv: true })",
      ),
    ).toHaveLength(1)
    expect(unsafe('exec(["git", "--exec-path"])')).toEqual([])
    expect(unsafe('exec(["git", "status"])')).toHaveLength(1)
    expect(unsafe('const value = <number>1; Bun.spawnSync(["git", "status"]);', "sample.ts")).toHaveLength(1)
    expect(unsafe('ChildProcess.make(gitExecutable(), ["status"], { env: process.env })')).toHaveLength(1)
    expect(
      unsafe(
        'ChildProcess.make(gitExecutable(), ["status"], { env: GitEnvironment.gitEnvironment(process.env), extendEnv: false })',
      ),
    ).toEqual([])
    expect(
      unsafe(
        'const value = <number>1; Bun.spawnSync(["git", "status"], { env: gitEnvironment(process.env) });',
        "sample.ts",
      ),
    ).toEqual([])
  })

  // It parses every Git-mentioning source file in packages/: about 1.3 s with a warm file cache, over 5 s cold.
  test("package operational Git launch sites use constructed environments", async () => {
    const root = path.resolve(import.meta.dir, "../../..")
    const files = (await git`git ls-files -z --cached --others --exclude-standard -- packages`.cwd(root).text())
      .split("\0")
      .filter(
        (file) =>
          /\.[cm]?[jt]sx?$/.test(file) &&
          !/(^|\/)(test|tests|test-browser)(\/|$)/.test(file) &&
          !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file),
      )
    const offenders: string[] = []
    for (const file of files) {
      const source = await Bun.file(path.join(root, file)).text()
      if (!source.includes("git") && !source.includes("Git")) continue
      offenders.push(...unsafe(source, file).map((line) => `${file}:${line}`))
    }
    expect(offenders).toEqual([])
  }, 30_000)
})

// Bounded to literal Git tags/Bun/Node launches and the resolved Core executable.
// Dynamic command arrays and shell command strings still need source review.
function unsafe(source: string, filename = "census.ts") {
  const kind = filename.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : filename.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(filename)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, kind)
  const failures: number[] = []
  const constructed = (node: ts.Node | undefined) =>
    node && ts.isCallExpression(node) && /(?:^|\.)gitEnvironment$/.test(node.expression.getText(file))
  const options = (node: ts.Node | undefined, effect: boolean) => {
    if (!node || !ts.isObjectLiteralExpression(node)) return false
    const env = node.properties.find((property) => property.name?.getText(file) === "env")
    const extend = node.properties.find((property) => property.name?.getText(file) === "extendEnv")
    return !!(
      env &&
      ts.isPropertyAssignment(env) &&
      constructed(env.initializer) &&
      (!effect || (extend && ts.isPropertyAssignment(extend) && extend.initializer.kind === ts.SyntaxKind.FalseKeyword))
    )
  }
  const shell = (node: ts.Node): boolean => {
    const property = node.parent
    if (!property || !ts.isPropertyAccessExpression(property) || property.expression !== node) return false
    const call = property.parent
    if (!ts.isCallExpression(call) || call.expression !== property) return false
    if (property.name.text === "env") return !!constructed(call.arguments[0])
    return shell(call)
  }
  const walk = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node) && ["$", "Bun.$"].includes(node.tag.getText(file))) {
      const text = ts.isNoSubstitutionTemplateLiteral(node.template) ? node.template.text : node.template.head.text
      if (/^git(?:\s|$)/.test(text) && !shell(node))
        failures.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    }
    if (ts.isCallExpression(node)) {
      const first = node.arguments[0]
      const command = first && ts.isArrayLiteralExpression(first) ? first.elements[0] : first
      const literal = command && ts.isStringLiteral(command) && command.text === "git"
      const resolved =
        command &&
        ((ts.isIdentifier(command) && command.text === "gitExecutable") ||
          (ts.isCallExpression(command) &&
            ts.isIdentifier(command.expression) &&
            command.expression.text === "gitExecutable" &&
            command.arguments.length === 0))
      const name = node.expression.getText(file)
      const effect = name === "ChildProcess.make"
      // The CLI updater only locates Git Bash; this exact query never opens a repository/index/object store.
      const identity =
        name === "exec" &&
        first &&
        ts.isArrayLiteralExpression(first) &&
        first.elements.length === 2 &&
        ts.isStringLiteral(first.elements[1]!) &&
        first.elements[1].text === "--exec-path"
      if ((literal || resolved) && (effect || /(?:^|\.)(?:spawn|spawnSync|execFile|execFileSync|exec)$/.test(name))) {
        const configured = node.arguments[effect ? 2 : first && ts.isArrayLiteralExpression(first) ? 1 : 2]
        if (!identity && !options(configured, effect))
          failures.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(file)
  return failures
}
