import os from "node:os"
import path from "node:path"

// Each isolated home gets its own XDG_CACHE_HOME, where Bun would otherwise keep its transpiler cache,
// so every spawned CLI process would transpile the source from scratch. Share one cache instead.
export const transpilerCache = path.join(os.tmpdir(), "opencode-test-transpiler-cache")

export function isolatedEnv(root: string, overrides: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    HOME: root,
    OPENCODE_CLI_CONFIG_CONTENT: undefined,
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_CONFIG_DIR: path.join(root, "config"),
    OPENCODE_DB: path.join(root, "opencode.db"),
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_TEST_HOME: root,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    ...overrides,
  }
}

// ACF: CP-ocp-115. Use as the entire process environment, not as the real client's merge overrides.
export function managedFixtureEnv(
  root: string,
  config: string,
  database = path.join(root, "opencode.db"),
): Record<string, string> & { readonly SystemRoot?: string; readonly TEMP: string } {
  const system = process.platform === "win32" ? process.env.SystemRoot : undefined
  if (process.platform === "win32" && !system) throw new Error("Windows fixture requires SystemRoot")
  const tmp = path.join(root, "tmp")
  return {
    ...(system
      ? { SystemRoot: system, WINDIR: system, PATH: path.join(system, "System32") }
      : { PATH: "/usr/bin:/bin" }),
    HOME: root,
    USERPROFILE: root,
    APPDATA: config,
    LOCALAPPDATA: path.join(root, "local"),
    ProgramData: path.join(root, "system"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_RUNTIME_DIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    OPENCODE_SYSTEM_TMPDIR: tmp,
    OPENCODE_WORK_DIR: path.join(root, "work"),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_TEST_HOME: root,
    OPENCODE_DB: database,
    // Owned by the outer test process, not another checkout, and never used as XDG data/config.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
  }
}
