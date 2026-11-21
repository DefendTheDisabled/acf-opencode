// ACF: CP-int-017. An event-stream subscription ID is output only: no endpoint accepts one as input.
import { expect, test } from "bun:test"
import { Exit, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { ClientApi } from "../src/client.js"
import { OpenCodeEvent } from "../src/groups/event.js"

const methods = ["get", "put", "post", "delete", "patch", "head", "options", "trace"] as const
const target = "ServerEvent.SubscriptionID"

type Spec = ReturnType<typeof OpenApi.fromApi>
const isTarget = (ref: string) => decodeURIComponent(ref.split("/").pop() ?? "") === target

/** Every component a JSON fragment reaches through `$ref`, followed transitively through the spec's components. */
function reaches(spec: Spec, fragment: unknown): Set<string> {
  const seen = new Set<string>()
  const schemas = (spec.components?.schemas ?? {}) as Record<string, unknown>
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (typeof node !== "object" || node === null) return
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        const name = decodeURIComponent(value.split("/").pop() ?? "")
        if (seen.has(name)) continue
        seen.add(name)
        walk(schemas[name])
        continue
      }
      walk(value)
    }
  }
  walk(fragment)
  return seen
}

test("no endpoint takes a subscription ID in its path, query, headers or body; server info and the event stream return one", () => {
  const spec = OpenApi.fromApi(ClientApi)
  expect(Object.keys(spec.components?.schemas ?? {})).toContain(target)
  const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
    methods.flatMap((method) => {
      const operation = item[method]
      return operation ? [{ path, method, operation }] : []
    }),
  )
  expect(operations.length).toBeGreaterThan(100)

  const accepting = operations
    .filter(({ operation }) =>
      [...reaches(spec, operation.parameters ?? []), ...reaches(spec, operation.requestBody ?? {})].some((name) =>
        isTarget(name),
      ),
    )
    .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
  expect(accepting).toEqual([])

  // The positive control: the same walk finds the ID where it is returned, so an empty list above is not blindness.
  // The event stream's frames are an opaque JSON string in this document, so its ID shows only in server info here;
  // the stream's frame schema is checked below.
  const returning = operations
    .filter(({ operation }) => [...reaches(spec, operation.responses ?? {})].some((name) => isTarget(name)))
    .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
  expect(returning).toEqual(["GET /api/info"])

  // An untyped input could still carry an ID, so no input parameter or body field may be named for one either.
  const idName = /subscription|eventstream/i
  const named = (fragment: unknown): string[] => {
    const found: string[] = []
    const schemas = (spec.components?.schemas ?? {}) as Record<string, unknown>
    const seen = new Set<unknown>()
    const walk = (node: unknown) => {
      if (typeof node !== "object" || node === null || seen.has(node)) return
      seen.add(node)
      if (Array.isArray(node)) return node.forEach(walk)
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") walk(schemas[decodeURIComponent(value.split("/").pop() ?? "")])
        else if ((key === "properties" || key === "patternProperties") && typeof value === "object" && value !== null)
          for (const property of Object.keys(value)) if (idName.test(property)) found.push(property)
        if (key === "name" && typeof value === "string" && idName.test(value)) found.push(value)
        walk(value)
      }
    }
    walk(fragment)
    return found
  }
  const namedInputs = operations
    .filter(({ operation }) => named(operation.parameters ?? []).length + named(operation.requestBody ?? {}).length > 0)
    .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
  expect(namedInputs).toEqual([])
  // Its own positive control: the name scan finds the field where server info returns it.
  expect(named(spec.paths["/api/info"]?.get?.responses ?? {}).length).toBeGreaterThan(0)
})

test("the event stream's server.connected frame declares the subscription ID's format", () => {
  const decode = Schema.decodeUnknownExit(OpenCodeEvent)
  const frame = (subscription: unknown) => ({
    id: "evt_test",
    created: 0,
    type: "server.connected",
    data: { experimental: { subscription } },
  })
  expect(Exit.isSuccess(decode(frame(`evs_${"0".repeat(32)}`)))).toBe(true)
  expect(Exit.isSuccess(decode(frame("ses_not_a_subscription")))).toBe(false)
  expect(Exit.isSuccess(decode({ id: "evt_test", created: 0, type: "server.connected", data: {} }))).toBe(true)
})
