import { describe, expect, test } from "bun:test"
import { realpathSync } from "fs"
import fs from "fs/promises"
import path from "path"
import type { Media } from "@opencode/ai/effect"
import { BlobStore } from "@opencode/core/blob-store"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Generate } from "@opencode/core/generate"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { ImageGenerateTool } from "@opencode/core/tool/plugin/image-generate"
import { VideoGenerateTool } from "@opencode/core/tool/plugin/video-generate"
import { VideoGeneration } from "@opencode/core/video-generation"
import { Document, Event, Info } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Effect, Layer, Schedule, Stream } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { advance } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const MP4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])

const fixture = {
  starts: [] as Generate.VideoInput[],
  reads: [] as { model: Model.Ref; id: string }[],
  assertions: [] as Permission.AssertInput[],
  /** ACF: deny-rule checks, and the resources a Deny covers. */
  checks: [] as Permission.AssertInput[],
  denied: [] as string[],
  /** How many videos a finished job returns. */
  videos: 1,
}

const permissions = permissionLayer({
  assertNotDenied: (input) =>
    Effect.suspend(() => {
      fixture.checks.push(input)
      return input.resources.some((resource) => fixture.denied.includes(resource))
        ? Effect.fail(new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }))
        : Effect.void
    }),
  assert: (input) => Effect.sync(() => void fixture.assertions.push(input)),
})

const generator = Layer.succeed(
  Generate.Service,
  Generate.Service.of({
    text: () => Effect.succeed(""),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    video: {
      start: (input) =>
        Effect.suspend(() => {
          fixture.starts.push(input)
          return Effect.succeed({ id: "req_1" })
        }),
      status: (model, id) =>
        Effect.sync(() => {
          fixture.reads.push({ model, id })
          return { status: "completed" } as const
        }),
      result: () =>
        Effect.sync(() =>
          Array.from({ length: fixture.videos }, (_, index) => ({
            mime: "video/mp4",
            stream: Stream.make(MP4, Uint8Array.of(index)),
          })),
        ),
      cancel: () => Effect.die("unused"),
    },
  }),
)

const it = testEffect(makePluginTestLayer(permissions, generator))
// ACF: CP-ocp-112. An OS temp folder apart from the Location, so a work folder beside the project can resolve.
const workIt = testEffect(
  makePluginTestLayer(permissions, [Generate.node.replace(generator), Global.node.replace(tempGlobalLayer)]),
)

const videoModel = (providerID: string, id: string) =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    yield* catalog.transform((editor) =>
      editor.models.update(Provider.ID.make(providerID), Model.ID.make(id), (model) => {
        model.type = "video"
      }),
    )
  })

const setup = (providerID = "test") =>
  Effect.gen(function* () {
    fixture.starts.length = 0
    fixture.reads.length = 0
    fixture.assertions.length = 0
    fixture.checks.length = 0
    fixture.denied.length = 0
    fixture.videos = 1
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const host = yield* PluginHost.make(plugins, "test")
    yield* VideoGenerateTool.Plugin.effect(host)
    yield* OpenCodeTools.Plugin.effect(host)
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      model: Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make("chat") }),
    })
    const registry = yield* Tool.Service
    const run = (input: Record<string, unknown>) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${JSON.stringify(input)}`, name: VideoGenerateTool.name, input },
      })
    const notices: { text: string; metadata?: Record<string, unknown> }[] = []
    const bus = yield* Bus.Service
    yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.data.sessionID === session.id && event.data.item.type === "synthetic")
            notices.push(event.data.item.payload)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    // VideoGeneration polls its jobs every 5 seconds on the test clock, so the wait advances it.
    const notice = Effect.fnUntraced(function* (result: { readonly metadata?: Record<string, unknown> }) {
      const find = () => notices.find((item) => item.metadata?.jobID === result.metadata?.jobID)
      yield* advance(() => find() !== undefined)
      return find()?.text
    })
    return { session, run, notice, directory: location.directory }
  })

const configure = (video_generate: ConfigExperimental.Info["video_generate"]) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([
      new Document({
        type: "document",
        info: new Info({ experimental: new ConfigExperimental.Info({ video_generate }) }),
      }),
    ])
    const bus = yield* Bus.Service
    yield* bus.publish(Event.Updated, {})
  })

const registered = Tool.Service.use((registry) => registry.list()).pipe(
  Effect.map((tools) => tools.some((tool) => tool.name === VideoGenerateTool.name && tool.options?.codemode === true)),
)
// Catalog and config changes reach the tool through events, so wait for them instead of a fixed delay.
const until = (expected: boolean) =>
  registered.pipe(
    Effect.repeat({ until: (value) => value === expected, schedule: Schedule.spaced("5 millis") }),
    Effect.timeout("10 seconds"),
  )

const kinds = (assets: ReadonlyArray<Media.Asset> | undefined) => assets?.map((asset) => asset.mediaType)

describe("generate_video", () => {
  it.live("is on by default while a video model is available, and off with experimental.video_generate: false", () =>
    Effect.gen(function* () {
      yield* setup()
      expect(yield* registered).toBe(false)
      yield* videoModel("test", "director")
      expect(yield* until(true)).toBe(true)
      yield* configure(false)
      expect(yield* until(false)).toBe(false)
      yield* configure({})
      expect(yield* until(true)).toBe(true)
    }),
  )

  // ACF: CP-ocp-112, as generate_image. Without a path the video goes to the work folder when one resolves, and the
  // job keeps that path for delivery.
  workIt.effect("defaults to the work folder when one resolves; the job keeps that path", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, session, directory } = yield* setup()
      const work = path.join(directory, "work")
      const config = yield* Config.Test
      yield* config.setEntries([new Document({ type: "document", info: new Info({ work_dir: work }) })])
      const result = yield* run({ prompt: "the kite takes off" })
      const id = String(result.metadata?.jobID)
      const file = path.join(realpathSync(work), "videos", session.id, `${id}.mp4`)
      expect(result.metadata).toEqual({ jobID: id, path: file, model: "test/director" })
      expect(yield* notice(result)).toContain(`Saved video: ${file}`)
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(file)))).toEqual(Uint8Array.of(...MP4, 0))
    }),
  )

  it.effect("starts the job, saves every video it returns and lists them all in the notice", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, directory, session } = yield* setup()
      fixture.videos = 2
      yield* Effect.promise(() => fs.writeFile(path.join(directory, "first.png"), Buffer.from(PNG, "base64")))

      const result = yield* run({
        prompt: "the kite takes off",
        start: "first.png",
        end: "https://example.test/last.png",
        references: ["https://example.test/voice.mp3?sig=1", "https://example.test/motion.mp4"],
        duration: 6,
        aspect: "16:9",
        resolution: "720p",
        sound: true,
        path: "kite.mp4",
      })
      const file = path.join(directory, "kite.mp4")
      const second = path.join(directory, "kite-1.mp4")
      const id = String(result.metadata?.jobID)
      expect(id).toStartWith("video_")
      expect(result.metadata).toEqual({ jobID: id, path: file, model: "test/director" })
      expect(result.output).toBe(
        [
          `Video job ${id} started in the background with test/director. It will be saved to ${file}; if the model returns more than one video, the others are saved next to it with -1, -2, … added to the name.`,
          "You will be notified automatically when it finishes or fails. Videos usually take a few minutes.",
          "DO NOT sleep, poll, check whether the file exists, or request the same video again while it runs.",
          "Work on other tasks, or briefly tell the user what you started and end your response.",
        ].join("\n"),
      )
      expect(yield* notice(result)).toBe(
        `<background-result kind="video" id="${id}" state="completed">\nVideo request finished. Saved 2 videos: ${file}, ${second}.\n</background-result>`,
      )
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(file)))).toEqual(Uint8Array.of(...MP4, 0))
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(second)))).toEqual(Uint8Array.of(...MP4, 1))

      const start = fixture.starts[0]
      expect(start).toMatchObject({
        model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
        prompt: "the kite takes off",
        duration: 6,
        aspect: "16:9",
        resolution: "720p",
        sound: true,
      })
      expect(start?.start?.source).toMatchObject({ type: "bytes", mediaType: "image/png" })
      expect(start?.end?.source).toEqual({ type: "url", url: "https://example.test/last.png" })
      expect(kinds(start?.references)).toEqual(["audio/mpeg", "video/mp4"])
      // The server polls the provider's job ID that start returned.
      expect(fixture.reads).toEqual([
        {
          model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
          id: "req_1",
        },
      ])
      expect(fixture.assertions.map((item) => [item.action, item.resources])).toEqual([
        ["generate_video", ["test/director"]],
        ["edit", ["kite.mp4"]],
        ["read", ["first.png"]],
        ["webfetch", ["https://example.test/last.png"]],
        ["webfetch", ["https://example.test/voice.mp3?sig=1"]],
        ["webfetch", ["https://example.test/motion.mp4"]],
      ])
      // ACF: the second video's new file passes the deny rules for its own path.
      expect(fixture.checks.filter((item) => item.action === "edit").map((item) => item.resources)).toEqual([
        ["kite-1.mp4"],
      ])
      expect(fixture.assertions[0]?.sessionID).toBe(session.id)
    }),
  )

  // ACF: Ask-floor matrix row 16. A path outside the project is checked as a write before the job starts. This fixture's
  // folders sit under the system temp folder, so CP-ocp-112 first refuses the write with guidance, and the identical
  // repeat then asks for the folder as the rules say. A path inside the project asks for no folder (the opposed control).
  it.effect("a path outside the project asks for its folder before the job starts; one inside does not", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, directory } = yield* setup()
      const outside = path.join(path.dirname(directory), `${path.basename(directory)}-outside`)
      yield* Effect.promise(() => fs.mkdir(outside, { recursive: true }))
      const external = () =>
        fixture.assertions.filter((item) => item.action === "external_directory").map((item) => item.resources)
      const input = { prompt: "the kite takes off", path: path.join(outside, "kite.mp4") }

      const refused = yield* run(input)
      expect(refused).toMatchObject({ status: "error", error: { message: expect.stringContaining("Refusing to write") } })
      expect(external()).toEqual([])
      expect(fixture.starts).toHaveLength(0)

      expect((yield* run(input)).status).toBe("completed")
      expect(external()).toEqual([[path.join(outside, "*").replaceAll("\\", "/")]])
      expect(fixture.starts).toHaveLength(1)

      fixture.assertions.length = 0
      yield* run({ prompt: "the kite takes off", path: "kite.mp4" })
      expect(external()).toEqual([])
      yield* Effect.promise(() => fs.rm(outside, { recursive: true, force: true }))
    }),
  )

  // ACF: the call's edit approval covered the first video's path only.
  it.effect("checks each further video's own path: replacing a file asks, a denied one is never written", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, directory } = yield* setup()
      fixture.videos = 3
      const second = path.join(directory, "kite-1.mp4")
      const third = path.join(directory, "kite-2.mp4")
      yield* Effect.promise(() => fs.writeFile(second, "older"))
      fixture.denied.push("kite-2.mp4")

      const result = yield* run({ prompt: "the kite takes off", path: "kite.mp4" })
      expect(yield* notice(result)).toContain(`Video request failed for ${path.join(directory, "kite.mp4")}`)
      // The existing file needed its own approval (granted here); the new denied one was checked and not written.
      expect(
        fixture.assertions.filter((item) => item.action === "edit").map((item) => [item.resources, item.save]),
      ).toEqual([
        [["kite.mp4"], ["*"]],
        [["kite-1.mp4"], ["*"]],
      ])
      expect(fixture.checks.filter((item) => item.action === "edit").map((item) => item.resources)).toEqual([
        ["kite-2.mp4"],
      ])
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(second)))).toEqual(Uint8Array.of(...MP4, 1))
      expect(yield* Effect.promise(() => fs.stat(third).then(() => true, () => false))).toBe(false)
    }),
  )

  // ACF: restart recovery restores the job without the call's permission context, so it cannot check a further path.
  it.effect("without a path check, as in restart recovery, only the first video is saved", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { session, notice, directory } = yield* setup()
      fixture.videos = 2
      const videos = yield* VideoGeneration.Service
      const started = yield* videos.start(
        {
          model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
          prompt: "the kite takes off",
        },
        { location: session.location },
      )
      const file = path.join(directory, "kite.mp4")
      yield* VideoGenerateTool.track({
        jobs: yield* Job.Service,
        sessions: yield* Session.Service,
        videos,
        blobs: yield* BlobStore.Service,
        fs: yield* FSUtil.Service,
        files: (yield* Environment.Service).files,
        scope: yield* Effect.scope,
        notificationID: SessionMessage.ID.create(),
        sessionID: session.id,
        videoID: started.id,
        path: file,
      })
      expect(yield* notice({ metadata: { jobID: started.id } })).toContain(
        `Saved video: ${file}. 1 more video was not saved: after a restart, their paths could not be checked.`,
      )
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(file)))).toEqual(Uint8Array.of(...MP4, 0))
      const second = path.join(directory, "kite-1.mp4")
      expect(yield* Effect.promise(() => fs.stat(second).then(() => true, () => false))).toBe(false)
    }),
  )

  // ACF: the recovery record keeps the environment the path was checked in, so a restart writes only through it.
  it.effect("the recovery record keeps the environment the path was checked in", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { session, directory } = yield* setup()
      const videos = yield* VideoGeneration.Service
      const jobs = yield* Job.Service
      const recorded: Array<Job.Recovery | undefined> = []
      const spy: Job.Interface = { ...jobs, start: (input) => (recorded.push(input.recovery), jobs.start(input)) }
      const environment = yield* Environment.Service
      for (const kept of [environment.id, undefined]) {
        const started = yield* videos.start(
          {
            model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
            prompt: "the kite takes off",
          },
          { location: session.location },
        )
        yield* VideoGenerateTool.track({
          jobs: spy,
          sessions: yield* Session.Service,
          videos,
          blobs: yield* BlobStore.Service,
          fs: yield* FSUtil.Service,
          files: environment.files,
          scope: yield* Effect.scope,
          notificationID: SessionMessage.ID.create(),
          sessionID: session.id,
          videoID: started.id,
          path: path.join(directory, `kite-${kept ?? "older"}.mp4`),
          environment: kept,
        })
      }
      expect(recorded.map((recovery) => (recovery?.kind === "video" ? recovery.environment : "missing"))).toEqual([
        environment.id,
        undefined,
      ])
    }),
  )
})

// ACF: a derived media name (a further video's, or an image saved with its real format's extension) follows the path
// rules of the environment the file is in. The reviewer's case: a Windows target whose parent has a dot and whose leaf
// has no extension. Under POSIX rules its "extension" is `.dir\clip`, so the derived name leaves the approved folder.
describe("ACF: derived media names follow the target environment's path rules", () => {
  const windows = "C:\\out.dir\\clip"
  const posix = "/srv/out.dir/clip"

  test("a further video stays beside the first, under either path syntax", () => {
    expect(VideoGenerateTool.videoPath(windows, 1, path.win32)).toBe("C:\\out.dir\\clip-1")
    expect(path.win32.dirname(VideoGenerateTool.videoPath(windows, 2, path.win32))).toBe("C:\\out.dir")
    expect(VideoGenerateTool.videoPath(posix, 1, path.posix)).toBe("/srv/out.dir/clip-1")
    expect(VideoGenerateTool.videoPath("C:\\out.dir\\clip.mp4", 1, path.win32)).toBe("C:\\out.dir\\clip-1.mp4")
    // Opposed: the wrong syntax's rules move the Windows name into another folder.
    expect(path.win32.dirname(VideoGenerateTool.videoPath(windows, 1, path.posix))).not.toBe("C:\\out.dir")
  })

  test("an image's stem stays in the requested folder, under either path syntax", () => {
    expect(ImageGenerateTool.imageStem(windows, path.win32)).toBe(windows)
    expect(ImageGenerateTool.imageStem("C:\\out.dir\\clip.jpg", path.win32)).toBe(windows)
    expect(ImageGenerateTool.imageStem(posix, path.posix)).toBe(posix)
    expect(ImageGenerateTool.imageStem("/srv/out.dir/clip.png", path.posix)).toBe(posix)
    // Opposed: the wrong syntax's rules cut the Windows path back to `C:\out`, outside `C:\out.dir`.
    expect(ImageGenerateTool.imageStem(windows, path.posix)).toBe("C:\\out")
  })
})