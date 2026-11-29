import { expect, test } from "bun:test"
import { compile } from "@opencode/httpapi-codegen"
import {
  ClientApi,
  clientAlias,
  clientNamespace,
  effectOmitEndpoints,
  groupNames,
  promiseOmitEndpoints,
} from "@opencode/protocol/client"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { OpenCode as EffectOpenCode } from "../src/effect/index"
import { OpenCode as PromiseOpenCode } from "../src/promise/index"

// The pre-experimental paths stay until the next minor.
const aliases = (omitEndpoints: ReadonlySet<string>) =>
  compile(ClientApi, { groupNames, omitEndpoints, namespace: clientNamespace, aliases: true }).aliases?.filter(
    clientAlias,
  ) ?? []

const at = (root: unknown, path: ReadonlyArray<string>) =>
  path.reduce<unknown>((parent, key) => (parent as Record<string, unknown> | undefined)?.[key], root)

const expectSameFunctions = (client: unknown, list: ReturnType<typeof aliases>) => {
  expect(list.length).toBeGreaterThan(20)
  for (const alias of list) {
    expect(alias.to[0]).toBe("experimental")
    const target = at(client, alias.to)
    expect(target).toBeFunction()
    expect(at(client, alias.from)).toBe(target)
  }
}

test("every Promise client alias is the same function as its client.experimental path", () => {
  expectSameFunctions(PromiseOpenCode.make({ baseUrl: "http://localhost:3000" }), aliases(promiseOmitEndpoints))
})

test("the new Interlink reads have experimental paths, not invented pre-namespace aliases", async () => {
  const promise = PromiseOpenCode.make({ baseUrl: "http://localhost:3000" })
  const effect = await EffectOpenCode.make({ baseUrl: "http://localhost:3000" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unused")),
    ),
    Effect.runPromise,
  )
  for (const client of [promise, effect]) {
    expect(client.experimental.interlink.view).toBeFunction()
    expect(client.experimental.interlink.contacts).toBeFunction()
    expect(client.experimental.interlink.userTasks).toBeFunction()
    expect(client.experimental.interlink.userTaskAnswer).toBeFunction()
    expect("userTaskFollow" in client.experimental.interlink).toBe(false)
    expect("headers" in client.experimental.interlink).toBe(false)
    expect("interlink" in client).toBe(false)
  }
  for (const omit of [promiseOmitEndpoints, effectOmitEndpoints])
    expect(aliases(omit).filter((alias) => alias.from[0] === "interlink")).toEqual([])
})

test("Interlink contacts return display metadata in one read, with no second header request", async () => {
  const requests: string[] = []
  const response = {
    root: "ses_root",
    contacts: [
      { sessionID: "ses_peer", projectID: "proj_peer", title: "Review", agent: "principal", created: 1, updated: 2 },
    ],
  }
  const client = PromiseOpenCode.make({
    baseUrl: "http://localhost:3000",
    fetch: Object.assign(
      async (input: string | URL | Request) => {
        requests.push(input instanceof Request ? input.url : String(input))
        return Response.json(response)
      },
      { preconnect: fetch.preconnect },
    ),
  })
  expect(await client.experimental.interlink.contacts({ sessionID: "ses_child" })).toEqual(response)
  expect(requests).toHaveLength(1)
  const contacts = new URL(requests[0]!)
  expect(contacts.pathname).toBe("/api/experimental/interlink/session/ses_child/contacts")
  expect(contacts.search).toBe("")
})

test("every Effect client alias is the same function as its client.experimental path", async () => {
  const client = await EffectOpenCode.make({ baseUrl: "http://localhost:3000" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unused")),
    ),
    Effect.runPromise,
  )
  expectSameFunctions(client, aliases(effectOmitEndpoints))
})
