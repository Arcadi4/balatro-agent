import { expect, test } from "bun:test"

import { BridgeClient, BridgeError } from "../bridge/socket-client.js"
import { createResources } from "./index.js"
import { executeReadResource } from "./resource-tools.js"

function game(ids = ["alpha"], phase = "SELECTING_HAND") {
  const bridge = new BridgeClient("test")
  const requested: string[] = []
  bridge.listInstances = async () =>
    ids.map((instance_id) => ({ instance_id, endpoint: "local", updated_at: 0 }))
  bridge.connect = async () => {}
  bridge.getState = async (_timeout, id) => {
    requested.push(id)
    return { phase, ante: id === "beta" ? 9 : 1, hand: [], jokers: [], consumables: [] }
  }
  return { bridge, requested, resources: createResources(bridge) }
}

test("reads a single live resource URI", async () => {
  const result = await executeReadResource(game().resources, ["balatro://turn"])
  expect(result.structuredContent).toMatchObject({
    ok: true,
    data: { results: [{ uri: "balatro://turn", markdown: expect.stringContaining("# Turn") }] },
  })
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("# Turn") })
})

test("combines live and reference reads in request order", async () => {
  const result = await executeReadResource(game().resources, ["balatro://turn", "balatro://decks"])
  expect(result.structuredContent).toMatchObject({
    ok: true,
    data: { results: [{ uri: "balatro://turn" }, { uri: "balatro://decks" }] },
  })
  expect(result.content[0]).toMatchObject({
    text: expect.stringMatching(/# Turn.*---.*Balatro Decks Reference/s),
  })
})

test("reads card modifier subresources without a game", async () => {
  const result = await executeReadResource(game([]).resources, [
    "balatro://card_modifiers",
    "balatro://card_modifiers/enhancements",
  ])
  expect(result.structuredContent).toMatchObject({
    ok: true,
    data: {
      results: [
        { uri: "balatro://card_modifiers" },
        {
          uri: "balatro://card_modifiers/enhancements",
          markdown: expect.stringContaining("Enhancement"),
        },
      ],
    },
  })
})

test("reads the postgame listing without a game", async () => {
  const result = await executeReadResource(game([]).resources, ["postgame://"])
  expect(result.structuredContent).toMatchObject({
    ok: true,
    data: { results: [{ uri: "postgame://", markdown: expect.stringContaining("Post-Game") }] },
  })
})

test("rejects unsupported, unknown and invalid resource URIs", async () => {
  for (const uri of [
    "https://example.com",
    "balatro://not_a_resource",
    "postgame://not_an_index",
    "balatro://instances/alpha/turn",
  ]) {
    const result = await executeReadResource(game().resources, [uri])
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error_code: "INVALID_URI",
      details: { uri },
    })
  }
})

test("rejects live reads during MENU with UNAVAILABLE", async () => {
  const result = await executeReadResource(game(["alpha"], "MENU").resources, ["balatro://hand"])
  expect(result.structuredContent).toMatchObject({
    ok: false,
    error_code: "UNAVAILABLE",
    details: { phase: "MENU" },
  })
})

test("retains bridge diagnostics on a failed read", async () => {
  const { bridge, resources } = game()
  bridge.getState = async () => {
    throw new BridgeError("GAME_NOT_RUNNING", "Balatro is not running")
  }
  const result = await executeReadResource(resources, ["balatro://turn"])
  expect(result.isError).toBe(true)
  expect(result.structuredContent).toMatchObject({
    error_code: "GAME_NOT_RUNNING",
    message: "Balatro is not running",
  })
})

test("pins one discovery and one snapshot per game across interleaved reads", async () => {
  const ids = ["alpha", "beta"]
  const { resources, requested, bridge } = game(ids)
  const getState = bridge.getState.bind(bridge)
  bridge.getState = async (timeout, id) => {
    ids.reverse()
    return getState(timeout, id)
  }
  const result = await executeReadResource(resources, [
    "balatro://instances/0/turn",
    "balatro://instances/1/turn",
    "balatro://instances/0/hand",
  ])
  expect(result.structuredContent).toMatchObject({
    ok: true,
    data: {
      results: [
        { markdown: expect.stringContaining("**Ante:** 1") },
        { markdown: expect.stringContaining("**Ante:** 9") },
        { uri: "balatro://instances/0/hand" },
      ],
    },
  })
  expect(requested).toEqual(["alpha", "beta"])
  const ambiguous = await executeReadResource(resources, [
    "balatro://instances/0/turn",
    "balatro://hand",
  ])
  expect(ambiguous.structuredContent).toMatchObject({ error_code: "INSTANCE_SELECTION_REQUIRED" })
})

test("shares a snapshot across aliases only within one call", async () => {
  const { requested, resources } = game()
  const result = await executeReadResource(resources, [
    "balatro://turn",
    "balatro://hand",
    "balatro://instances/0/run",
  ])
  expect(result.isError).toBeUndefined()
  expect(requested).toEqual(["alpha"])
  await executeReadResource(resources, ["balatro://turn"])
  expect(requested).toEqual(["alpha", "alpha"])
})
