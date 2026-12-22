import type { McpServer } from "@modelcontextprotocol/server"

import type { BridgeClient } from "../bridge/socket-client.js"
import { registerResourceDefinition, type ResourceDefinition } from "./catalog.js"
import { type DiscoverInstances, liveResources } from "./live.js"
import { postgameResources } from "./postgame.js"
import { referenceResources } from "./reference.js"
import { wikiResources } from "./wiki.js"

export { readResource } from "./catalog.js"
export { observeLiveInstances } from "./live.js"
export { registerResourceReadTool } from "./resource-tools.js"

/**
 * Builds the complete resource catalog. Without an observer the live resources
 * read the registry on demand, so a standalone reader needs no MCP server.
 */
export function createResources(
  bridge: BridgeClient,
  discover: DiscoverInstances = () => bridge.listInstances(),
): ResourceDefinition[] {
  return [
    ...referenceResources,
    ...liveResources(bridge, discover),
    ...wikiResources,
    ...postgameResources,
  ]
}

export function registerAllResources(
  server: McpServer,
  resources: readonly ResourceDefinition[],
): void {
  for (const definition of resources) {
    registerResourceDefinition(server, definition)
  }
}
