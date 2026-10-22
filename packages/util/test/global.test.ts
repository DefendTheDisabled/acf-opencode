import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Context, Effect, Layer } from "effect"
import { Global } from "../src/global.js"
import { GlobalTemp } from "../src/global-temp.js"

describe("global", () => {
  test("CP062 validates the nested temp handoff across fresh processes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-handoff-"))
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global-temp.ts")).href
    const cases = [
      { marker: root, current: path.join(root, "opencode"), system: root, scratch: path.join(root, "opencode") },
      {
        marker: undefined,
        current: path.join(root, "opencode"),
        system: path.join(root, "opencode"),
        scratch: path.join(root, "opencode", "opencode"),
      },
      {
        marker: "relative",
        current: path.join(root, "opencode"),
        system: path.join(root, "opencode"),
        scratch: path.join(root, "opencode", "opencode"),
      },
      {
        marker: path.join(root, "other"),
        current: path.join(root, "opencode"),
        system: path.join(root, "opencode"),
        scratch: path.join(root, "opencode", "opencode"),
      },
      ...(process.platform === "win32"
        ? [
            {
              marker: root.toUpperCase(),
              current: path.join(root, "opencode"),
              system: root,
              scratch: path.join(root, "opencode"),
            },
          ]
        : []),
    ]
    for (const item of cases) {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "--eval",
          `const { GlobalTemp } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(GlobalTemp.paths("opencode")))`,
        ],
        env: {
          ...process.env,
          TEMP: item.current,
          TMP: item.current,
          TMPDIR: item.current,
          [GlobalTemp.SYSTEM_TMP_ENV]: item.marker,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      expect(JSON.parse(child.stdout.toString())).toEqual({ systemTmp: item.system, tmp: item.scratch })
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("CP062 canonical system temp and scratch agree through a linked root and a second launch", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-linked-"))
    const real = path.join(root, "real")
    const link = path.join(root, "alias")
    fs.mkdirSync(real)
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir")
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const probe = (current: string, marker?: string) => {
      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "--eval",
          `
          import { Context, Effect, Layer } from "effect"
          const { Global } = await import(${JSON.stringify(module)})
          const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith({}))))
          const value = Context.get(context, Global.Service)
          console.log(JSON.stringify({ tmp: value.tmp, systemTmp: value.systemTmp }))
        `,
        ],
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
          TEMP: current,
          TMP: current,
          TMPDIR: current,
          [Global.SYSTEM_TMP_ENV]: marker,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      return JSON.parse(child.stdout.toString()) as { tmp: string; systemTmp: string }
    }
    const parent = probe(link)
    expect(parent).toEqual({
      tmp: fs.realpathSync.native(path.join(real, "opencode")),
      systemTmp: fs.realpathSync.native(real),
    })
    expect(probe(parent.tmp, parent.systemTmp)).toEqual(parent)
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("CP062 leaves workerd's single storage root outside local-OS temp policy", async () => {
    const { roots } = await import("../src/global-roots.workerd.js")
    const result = roots("opencode")
    expect(result.systemTmp).toBeUndefined()
    expect(path.dirname(result.tmp)).toBe(path.dirname(result.state))
  })
  test("importing the module does not create directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-import-"))
    const directories = ["data", "cache", "config", "state", "tmp"].map((directory) => path.join(root, directory))
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", `const { Global } = await import(${JSON.stringify(module)}); void Global.Path.tmp`],
      env: {
        ...process.env,
        XDG_DATA_HOME: directories[0],
        XDG_CACHE_HOME: directories[1],
        XDG_CONFIG_HOME: directories[2],
        XDG_STATE_HOME: directories[3],
        // os.tmpdir() reads TMPDIR on POSIX and TEMP on Windows.
        TMPDIR: directories[4],
        TEMP: directories[4],
      },
      stderr: "pipe",
    })

    expect(result.exitCode, result.stderr.toString()).toBe(0)
    directories.forEach((directory) => expect(fs.existsSync(path.join(directory, "opencode"))).toBe(false))
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("building layerWith creates service directories and preserves an explicit tmp", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-layer-"))
    const directories = {
      data: path.join(root, "data"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      log: path.join(root, "log"),
      bin: path.join(root, "bin"),
      repos: path.join(root, "repos"),
      tmp: path.join(root, "nested", "..", "tmp"),
    }

    const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith(directories))))

    Object.values(directories).forEach((directory) => expect(fs.statSync(directory).isDirectory()).toBe(true))
    expect(Context.get(context, Global.Service).tmp).toBe(directories.tmp)
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("building a layer with default tmp creates and canonicalizes it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-layer-"))
    const directories = ["data", "cache", "config", "state", "tmp"].map((directory) => path.join(root, directory))
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `
          import { Context, Effect, Layer } from "effect"
          const { Global } = await import(${JSON.stringify(module)})
          const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith({}))))
          process.stdout.write(Context.get(context, Global.Service).tmp)
        `,
      ],
      cwd: path.join(import.meta.dir, ".."),
      env: {
        ...process.env,
        XDG_DATA_HOME: directories[0],
        XDG_CACHE_HOME: directories[1],
        XDG_CONFIG_HOME: directories[2],
        XDG_STATE_HOME: directories[3],
        // os.tmpdir() reads TMPDIR on POSIX and TEMP on Windows.
        TMPDIR: directories[4],
        TEMP: directories[4],
      },
      stdout: "pipe",
      stderr: "pipe",
    })

    expect(result.exitCode, result.stderr.toString()).toBe(0)
    // The layer canonicalizes through the native realpath, which on Windows also expands 8.3 short
    // names such as RUNNER~1 that the JavaScript realpathSync leaves in place.
    expect(result.stdout.toString()).toBe(fs.realpathSync.native(path.join(directories[4], "opencode")))
    const created = [
      path.join(directories[0], "opencode"),
      path.join(directories[1], "opencode", "bin"),
      path.join(directories[2], "opencode"),
      path.join(directories[3], "opencode"),
      path.join(directories[0], "opencode", "log"),
      path.join(directories[0], "opencode", "repos"),
      path.join(directories[4], "opencode"),
    ]
    created.forEach((directory) => expect(fs.statSync(directory).isDirectory()).toBe(true))
    fs.rmSync(root, { recursive: true, force: true })
  })
})
