import { expect, test } from "bun:test"
import { rejects } from "node:assert/strict"

import { BridgeClient } from "../bridge/socket-client.js"
import { createResources, readResource } from "./index.js"

function resources(phase: string) {
  const bridge = new BridgeClient("test")
  bridge.listInstances = async () => [{ instance_id: "game", endpoint: "local", updated_at: 0 }]
  bridge.connect = async () => {}
  bridge.getState = async () => ({ phase, ante: 1, hand: [], jokers: [], consumables: [] })
  return createResources(bridge)
}

test("reads live resources by scoped and unscoped URI when in a run", async () => {
  const catalog = resources("SELECTING_HAND")
  for (const uri of ["balatro://turn", "balatro://instances/0/turn"]) {
    const result = await readResource(catalog, uri)
    expect(result.contents[0]).toMatchObject({ uri, text: expect.stringContaining("**Ante:** 1") })
  }
})

test("fails with UNAVAILABLE when reading live resources during the menu phase", async () => {
  await rejects(readResource(resources("MENU"), "balatro://turn"), {
    data: { error_code: "UNAVAILABLE", phase: "MENU", uri: "balatro://turn" },
  })
})
