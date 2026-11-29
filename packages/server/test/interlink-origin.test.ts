// CP-ocp-104 §2.1, slice B1 (proof 20): the server records where HTTP input came from only where native Interlink is
// on for the session the input reaches: the managed service, and the switch on in that session's own Location. A
// request names its own Location (x-opencode-directory or the server's working directory), which need not be the
// session's, so every case here sends from the server's working directory, where Interlink is off, unless it says
// otherwise. A client-supplied `acf.origin` is discarded in every venue. Real HTTP server and database file.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { OpenCode } from "@opencode/client"
import { Effect, Exit, Scope } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

const managed = { onListen: () => Effect.succeed(Effect.void) }

type Client = (headers?: Record<string, string>) => ReturnType<typeof OpenCode.make>

/** Starts the server for the body, managed or standalone; the body makes clients that send the headers it names. */
const serve = <A>(
  root: string,
  mode: "managed" | "standalone",
  body: (client: Client, baseUrl: string) => Promise<A>,
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: path.join(root, "opencode.db") },
        config: { directory: path.join(root, "global"), project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      mode === "managed" ? managed : undefined,
    ).pipe(Scope.provide(scope))
    const baseUrl = HttpServer.formatAddress(server.address)
    const client: Client = (extra = {}) =>
      OpenCode.make({
        baseUrl,
        fetch: Object.assign(
          (input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
            headers.set("authorization", `Basic ${btoa("opencode:secret")}`)
            for (const [name, value] of Object.entries(extra)) headers.set(name, value)
            return fetch(input, { ...init, headers })
          },
          { preconnect: fetch.preconnect },
        ),
      })
    return yield* Effect.promise(() => body(client, baseUrl)).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
  })

type Stored = { session: string; text: string; metadata?: Record<string, unknown> }

/** Every stored input, waiting or in the transcript, as the database holds it. */
const stored = (root: string): Stored[] => {
  const db = new Native(path.join(root, "opencode.db"), { readonly: true })
  try {
    const rows = [
      ...db
        .query<{ session_id: string; body: string }, []>("SELECT session_id, payload AS body FROM session_inbox")
        .all(),
      ...db
        .query<
          { session_id: string; body: string },
          []
        >("SELECT session_id, data AS body FROM session_message WHERE type IN ('user', 'synthetic')")
        .all(),
    ]
    return rows.map((row) => {
      const body = JSON.parse(row.body) as { text?: string; metadata?: Record<string, unknown> }
      return { session: row.session_id, text: body.text ?? "", metadata: body.metadata }
    })
  } finally {
    db.close()
  }
}
const find = (root: string, text: string) => {
  const found = stored(root).filter((item) => item.text.includes(text))
  expect(found).toHaveLength(1)
  return found[0]!
}
const originOf = (item: Stored) => (item.metadata?.acf as { origin?: Record<string, unknown> } | undefined)?.origin

const setup = (root: string, projects: Record<string, unknown>) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(root, "global"), { recursive: true })
    for (const [name, config] of Object.entries(projects)) {
      await fs.mkdir(path.join(root, name), { recursive: true })
      await fs.writeFile(path.join(root, name, "opencode.json"), JSON.stringify(config))
    }
  })
const on = { experimental: { interlink: { enabled: true } } }
// Every non-origin key a client sends is kept, nested `acf` keys and model selection included.
const sent = {
  model: { providerID: "test", modelID: "kept" },
  acf: { other: "kept", origin: { kind: "user", channel: "tui", at: 1 } },
}
const kept = { model: { providerID: "test", modelID: "kept" }, acf: { other: "kept" } }

it.live("managed, Interlink on in the session's own Location: the server records each route", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-interlink-origin-")).path
    yield* setup(root, { project: on })
    const before = Date.now()
    yield* serve(root, "managed", async (client) => {
      const plain = client()
      const session = await plain.session.create({ location: { directory: path.join(root, "project") } })
      const prompt = (headers: Record<string, string>, text: string) =>
        client(headers).session.prompt({
          sessionID: session.id,
          text,
          metadata: sent,
          resume: false,
          delivery: "queue",
        })
      await prompt({ "x-acf-client": "tui" }, "typed in the terminal")
      await prompt({}, "from a program")
      await prompt({ "x-acf-client": "something-else" }, "from an unknown client")
      // ACF: OpenCode's command line (`opencode run`, a start-up message) and an older Mini's unknown name.
      await prompt({ "x-acf-client": "command-line" }, "from the command line")
      await prompt({ "x-acf-client": "mini-old" }, "from an older mini")
      await prompt(
        { "x-acf-client": "interlink-cli", "x-acf-from": encodeURIComponent("partner-opus@opencode-pr:ses_é") },
        "script with a claim",
      )
      await prompt({ "x-acf-client": "interlink-cli", "x-acf-from": "someone-unresolved" }, "script unresolved")
      await prompt({ "x-acf-client": "interlink-cli", "x-acf-from": "agent%40other-host%3Ases_y" }, "script elsewhere")
      await prompt({ "x-acf-client": "interlink-cli" }, "script without a claim")
      await prompt({ "x-acf-client": "interlink-cli", "x-acf-from": "" }, "script empty claim")
      await prompt({ "x-acf-client": "interlink-cli", "x-acf-from": "%E0%A4%A" }, "script undecodable claim")
      await prompt({ "x-acf-client": "interlink-cli", "x-acf-from": "x".repeat(300) }, "script long claim")
      await client({ "x-acf-client": "tui" }).session.synthetic({
        sessionID: session.id,
        text: "editor context",
        metadata: sent,
        resume: false,
      })
      await plain.session.synthetic({
        sessionID: session.id,
        text: "a program's synthetic",
        metadata: sent,
        resume: false,
      })
    })
    const at = (item: Stored) => {
      const origin = originOf(item)!
      expect(origin.at as number).toBeGreaterThanOrEqual(before)
      return Object.fromEntries(Object.entries(origin).filter((entry) => entry[0] !== "at"))
    }
    const tui = find(root, "typed in the terminal")
    // The client's own origin is replaced by the server's; every other key is kept as sent.
    expect(at(tui)).toEqual({ kind: "user", channel: "tui" })
    expect(tui.metadata?.model).toEqual(kept.model)
    expect((tui.metadata?.acf as Record<string, unknown>).other).toBe("kept")
    // The terminal's own route, which Mini's typed input also sends, is exactly these keys: the maintainers' desk
    // accepts a user row's go only from this shape.
    expect(Object.keys(originOf(tui)!).sort()).toEqual(["at", "channel", "kind"])
    expect(at(find(root, "from a program"))).toEqual({ kind: "unknown", channel: "api" })
    expect(at(find(root, "from an unknown client"))).toEqual({ kind: "unknown", channel: "api" })
    // The client's own `user` origin is replaced on these too.
    expect(at(find(root, "from the command line"))).toEqual({ kind: "unknown", channel: "command-line" })
    expect(at(find(root, "from an older mini"))).toEqual({ kind: "unknown", channel: "api" })
    expect(at(find(root, "script with a claim"))).toEqual({
      kind: "agent",
      channel: "interlink-cli",
      claimedSender: "partner-opus@opencode-pr:ses_é",
    })
    expect(at(find(root, "script unresolved")).claimedSender).toBe("someone-unresolved")
    expect(at(find(root, "script elsewhere")).claimedSender).toBe("agent@other-host:ses_y")
    for (const text of ["script without a claim", "script empty claim", "script undecodable claim"])
      expect(at(find(root, text))).toEqual({ kind: "agent", channel: "interlink-cli" })
    expect(at(find(root, "script long claim")).claimedSender).toBe("x".repeat(256))
    // A claim is never a native sender.
    for (const item of stored(root)) expect(originOf(item)?.sender).toBeUndefined()
    expect(at(find(root, "editor context"))).toEqual({ kind: "system", channel: "tui" })
    expect(at(find(root, "a program's synthetic"))).toEqual({ kind: "unknown", channel: "api" })
  }),
)

it.live(
  "the session's own Location decides, not the request's; off, metadata passes as sent minus a client origin",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("opencode-interlink-origin-")).path
      yield* setup(root, { onproject: on, offproject: {} })
      yield* serve(root, "managed", async (client) => {
        const plain = client()
        const off = await plain.session.create({ location: { directory: path.join(root, "offproject") } })
        const onSession = await plain.session.create({ location: { directory: path.join(root, "onproject") } })
        // The request names the on Location; the session it reaches is in the off one.
        await client({
          "x-acf-client": "tui",
          "x-opencode-directory": encodeURIComponent(path.join(root, "onproject")),
        }).session.prompt({
          sessionID: off.id,
          text: "to the off session",
          metadata: sent,
          resume: false,
          delivery: "queue",
        })
        await client({ "x-acf-client": "tui" }).session.prompt({
          sessionID: off.id,
          text: "no client origin at all",
          metadata: kept,
          resume: false,
          delivery: "queue",
        })
        // And the reverse: requested from the off Location, reaching the on session.
        await client({
          "x-acf-client": "tui",
          "x-opencode-directory": encodeURIComponent(path.join(root, "offproject")),
        }).session.prompt({ sessionID: onSession.id, text: "to the on session", resume: false, delivery: "queue" })
        await client({ "x-acf-client": "tui" }).session.synthetic({
          sessionID: off.id,
          text: "off synthetic",
          resume: false,
        })
      })
      const offPrompt = find(root, "to the off session")
      expect(offPrompt.metadata).toEqual(kept)
      expect(find(root, "no client origin at all").metadata).toEqual(kept)
      expect(find(root, "off synthetic").metadata).toBeUndefined()
      expect(originOf(find(root, "to the on session"))).toMatchObject({ kind: "user", channel: "tui" })
    }),
)

it.live("a standalone server records no origin even where the switch is on, and still discards a client's", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-interlink-origin-")).path
    yield* setup(root, { project: on })
    yield* serve(root, "standalone", async (client) => {
      const session = await client().session.create({ location: { directory: path.join(root, "project") } })
      await client({ "x-acf-client": "tui" }).session.prompt({
        sessionID: session.id,
        text: "standalone terminal",
        metadata: sent,
        resume: false,
        delivery: "queue",
      })
      await client({ "x-acf-client": "tui" }).session.prompt({
        sessionID: session.id,
        text: "standalone without metadata",
        resume: false,
        delivery: "queue",
      })
    })
    expect(find(root, "standalone terminal").metadata).toEqual(kept)
    expect(find(root, "standalone without metadata").metadata).toBeUndefined()
  }),
)

// The configured-command callbacks are proved in core (test/acf/interlink/origin.test.ts): their prompts wake the
// session, which would run a model here. Plugin commands queue without waking, so the HTTP command route is proved here.
it.live("a command's invocation carries its origin with the command named, through both plugin APIs", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-interlink-origin-")).path
    const fixture = (name: string) => path.join(import.meta.dir, "fixture", "origin-plugins", name)
    yield* setup(root, { project: { ...on, plugins: [fixture("effect"), fixture("promise")] } })
    yield* serve(root, "managed", async (client) => {
      const session = await client().session.create({ location: { directory: path.join(root, "project") } })
      const tui = client({ "x-acf-client": "tui" })
      // ACF CP-ocp-104 2.1: a start-up command the terminal or Mini sends by itself names OpenCode's command line.
      const line = client({ "x-acf-client": "command-line" })
      for (const api of ["effect", "promise"]) {
        await tui.session.command({ sessionID: session.id, name: `${api}-forward`, text: "from the terminal" })
        await client().session.command({ sessionID: session.id, name: `${api}-forward`, text: "from a program" })
        await line.session.command({ sessionID: session.id, name: `${api}-forward`, text: "from the command line" })
        await tui.session.command({ sessionID: session.id, name: `${api}-drop`, text: "from the terminal" })
      }
    })
    for (const api of ["effect", "promise"]) {
      expect(originOf(find(root, `${api} forwarded from the terminal`))).toMatchObject({
        kind: "user",
        channel: "tui",
        via: `${api}-forward`,
      })
      expect(originOf(find(root, `${api} forwarded from a program`))).toMatchObject({
        kind: "unknown",
        channel: "api",
        via: `${api}-forward`,
      })
      const commandLine = originOf(find(root, `${api} forwarded from the command line`))
      expect(commandLine).toMatchObject({ kind: "unknown", channel: "command-line", via: `${api}-forward` })
      expect(Object.keys(commandLine ?? {}).sort()).toEqual(["at", "channel", "kind", "via"])
      // A plugin command that does not forward it admits with no origin: plugin input is never stamped (§2.1).
      expect(find(root, `${api} dropped from the terminal`).metadata).toBeUndefined()
    }
  }),
)

it.live("CP124 an HTTP stored-notice write cannot claim the local plugin's writer identity", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("oc-notice-http-")).path
    const plugin = path.join(import.meta.dir, "fixture", "origin-plugins", "promise")
    yield* setup(root, { project: { plugins: [plugin] } })
    yield* serve(root, "standalone", async (client, baseUrl) => {
      const api = client()
      const session = await api.session.create({ location: { directory: path.join(root, "project") } })
      const source = process.platform === "win32" ? plugin.toLowerCase() : plugin
      const response = await fetch(`${baseUrl}/api/session/${session.id}/synthetic`, {
        method: "POST",
        headers: { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" },
        body: JSON.stringify({
          text: "HTTP notice stays waiting",
          metadata: { stored_notice: { producer: "origin-promise", key: "from-http", kind: "event" } },
          writer: { pluginID: "origin-promise", source },
        }),
      })
      expect(response.status).toBe(200)
      const result = (await response.json()) as { data: { id: string } }
      expect(result.data.id).toMatch(/^msg_/)
      await api.session.command({ sessionID: session.id, name: "promise-withdraw-notice", text: result.data.id })
    })
    expect(find(root, "HTTP notice stays waiting").metadata?.stored_notice).toMatchObject({ key: "from-http" })
    expect(find(root, "plugin withdrawal: ").text).toBe("plugin withdrawal: not-owner; own: withdrawn")
    expect(stored(root).some((row) => row.text === "local plugin owns this notice")).toBe(false)
  }),
)

// CP-ocp-104 slice B2 (2.2): the user marker over HTTP. The admission notice rides in the waiting input (CP-ocp-060),
// so the stored row shows it before the model is ever asked. The user name comes from the configuration's username,
// written by the partial PATCH, and applies once the Location's configuration reloads.
const labels = (item: Stored) =>
  ((item.metadata?.admission_notices as Array<{ text: string }> | undefined) ?? []).map((notice) => notice.text)
const at = /\d\d:\d\d/.source

it.live("managed, Interlink and its marker on: labels by route; the user name follows a PATCH after the reload", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-interlink-marker-")).path
    const fixture = (name: string) => path.join(import.meta.dir, "fixture", "origin-plugins", name)
    const marker = { experimental: { interlink: { enabled: true, marker: true } } }
    // ACF: CP-ocp-117. An unset marker follows `enabled`, so the quiet project turns it off explicitly.
    const silent = { experimental: { interlink: { enabled: true, marker: false } } }
    yield* setup(root, { project: { ...marker, plugins: [fixture("effect")] }, quiet: silent })
    const global = path.join(root, "global", "opencode.jsonc")
    const result = yield* serve(root, "managed", async (client) => {
      const project = path.join(root, "project")
      const session = await client().session.create({ location: { directory: project } })
      const quiet = await client().session.create({ location: { directory: path.join(root, "quiet") } })
      const tui = client({ "x-acf-client": "tui" })
      const send = (headers: Record<string, string>, text: string, sessionID = session.id) =>
        client(headers).session.prompt({ sessionID, text, resume: false, delivery: "queue" })
      await send({ "x-acf-client": "tui" }, "typed before any name")
      await send({}, "from a program")
      await send({ "x-acf-client": "interlink-cli", "x-acf-from": "partner%40x%3Ases_2" }, "from a script with a claim")
      await send({ "x-acf-client": "interlink-cli" }, "script, no claim")
      await send({ "x-acf-client": "tui" }, "typed where the marker is off", quiet.id)
      await tui.session.command({ sessionID: session.id, name: "effect-forward", text: "via a command" })
      // ACF CP-ocp-104 2.1: what OpenCode's command line sends by itself, as a prompt and as a command.
      await send({ "x-acf-client": "command-line" }, "a start-up message")
      await client({ "x-acf-client": "command-line" }).session.command({
        sessionID: session.id,
        name: "effect-forward",
        text: "a start-up command",
      })
      // The partial PATCH: an empty one writes nothing; a blank name is refused; a name is written.
      const configured = client({ "x-opencode-directory": encodeURIComponent(project) })
      await configured.experimental.config.update({})
      const afterEmpty = await fs.readFile(global, "utf8").catch(() => undefined)
      const blank = await configured.experimental.config
        .update({ username: "   " })
        .then(() => "accepted")
        .catch(() => "refused")
      await configured.experimental.config.update({ username: "Alex" })
      // Until the configuration reloads, input keeps the previous name; the first after it carries the new one.
      const named: string[][] = []
      for (let attempt = 0; attempt < 100; attempt++) {
        await send({ "x-acf-client": "tui" }, `typed after the patch #${attempt}.`)
        named.push(labels(find(root, `typed after the patch #${attempt}.`)))
        if (named.at(-1)?.[0]?.startsWith("[From Alex ")) break
        await Bun.sleep(50)
      }
      return { afterEmpty, blank, named, file: await fs.readFile(global, "utf8") }
    })
    expect(labels(find(root, "typed before any name"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[From user · terminal · ${at}\\]$`)),
    ])
    expect(labels(find(root, "from a program"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[From an unidentified local program · ${at}\\]$`)),
    ])
    expect(labels(find(root, "from a script with a claim"))).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[Interlink message via script, claimed sender "partner@x:ses_2" · ${at}\\]$`),
      ),
    ])
    expect(labels(find(root, "script, no claim"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[Interlink message via script, sender not given · ${at}\\]$`)),
    ])
    expect(labels(find(root, "a start-up message"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[From OpenCode's command line, sender not identified · ${at}\\]$`)),
    ])
    expect(labels(find(root, "effect forwarded a start-up command"))).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[From OpenCode's command line, sender not identified · ${at} · /effect-forward\\]$`),
      ),
    ])
    expect(labels(find(root, "typed where the marker is off"))).toEqual([])
    expect(labels(find(root, "effect forwarded via a command"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[From user · terminal · ${at} · /effect-forward\\]$`)),
    ])
    // The input text itself is never changed.
    expect(find(root, "typed before any name").text).toBe("typed before any name")
    expect(result.afterEmpty).toBeUndefined()
    expect(result.blank).toBe("refused")
    expect(JSON.parse(result.file)).toEqual({ username: "Alex" })
    expect(result.named.at(-1)?.[0]).toMatch(new RegExp(`^\\[From Alex · terminal · ${at}\\]$`))
    expect(result.named.slice(0, -1).every((label) => label[0]?.startsWith("[From user "))).toBe(true)
  }),
)

// B12-01: "Set user name" writes the global default. Native configuration precedence is kept, so a project that sets
// its own username still labels with it after the global change has reloaded (the dialog says so). The test above is
// the control: with no project username, the same PATCH changes the label.
it.live("a project's own username still labels after the global default changes", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-interlink-name-")).path
    const project = path.join(root, "project")
    yield* setup(root, {
      project: { username: "Project Name", experimental: { interlink: { enabled: true, marker: true } } },
    })
    yield* serve(root, "managed", async (client) => {
      const here = client({ "x-acf-client": "tui", "x-opencode-directory": encodeURIComponent(project) })
      const session = await here.session.create({ location: { directory: project } })
      await here.experimental.config.update({ username: "Alex" })
      // Wait until the project's own configuration shows the reloaded global document.
      const deadline = Date.now() + 10_000
      for (;;) {
        const entries = await here.config.get()
        if (entries.some((entry) => entry.type === "document" && entry.info.username === "Alex")) break
        if (Date.now() > deadline) throw new Error("the global reload was not observed")
        await Bun.sleep(20)
      }
      await here.session.prompt({
        sessionID: session.id,
        text: "after the observed reload",
        resume: false,
        delivery: "queue",
      })
    })
    expect(labels(find(root, "after the observed reload"))).toEqual([
      expect.stringMatching(new RegExp(`^\\[From Project Name · terminal · ${at}\\]$`)),
    ])
  }),
)
