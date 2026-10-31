import { expect, test } from "bun:test"
import path from "node:path"

// Exercise only the library with inert Git/render functions, never a publisher or real remote.
test("release helpers scrub inherited redirects without dropping ordinary or authentication variables", async () => {
  const bash = Bun.which("bash")
  if (!bash) throw new Error("Git Bash must be first on PATH")
  const library = path.resolve(import.meta.dir, "../../../.github/release/lib.sh").replaceAll("\\", "/")
  const script = `
check() {
  for name in GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES; do
    if [ "\${!name+x}" = x ]; then echo "redirect:$name" >&2; return 90; fi
  done
  [ "$GIT_ASKPASS" = inert-askpass ] && [ "$CONTROL" = retained ]
}
git() {
  check || return
  printf 'git:%s\\n' "$*"
  case "$*" in *'diff --cached --quiet'*) return 1 ;; esac
}
render() { check && echo render; }
# Calibrate the check against a confusable dirty environment before the real helper.
if check 2>/dev/null; then exit 91; fi
source "$1"
check
push_git inert-remote inert-message render
for name in GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES; do
  [ "\${!name+x}" != x ] || exit 92
done
echo release-environment-clean
`
  const redirects = Object.fromEntries(
    ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"].map(
      (name) => [name, "foreign"],
    ),
  )
  const child = Bun.spawn([bash, "--noprofile", "--norc", "-c", script, "release-git-test", library], {
    env: { ...process.env, ...redirects, GIT_ASKPASS: "inert-askpass", CONTROL: "retained", OPENCODE_DRY_RUN: "false" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(exit, stderr).toBe(0)
  expect(stderr).toBe("")
  expect(stdout.match(/^git:/gm)).toHaveLength(5)
  expect(stdout).toContain("render\n")
  expect(stdout).toContain("release-environment-clean\n")
})
