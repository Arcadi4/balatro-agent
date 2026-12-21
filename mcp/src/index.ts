#!/usr/bin/env bun

import { McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"

import packageJson from "../package.json"
import { BridgeClient } from "./bridge/socket-client.js"
import { parseServerOptions, type ServerOptions } from "./flags.js"
import { startHttpServer } from "./http.js"
import { registerHandbookPrompt } from "./prompts/handbook.js"
import type { ResourceDefinition } from "./resources/catalog.js"
import {
  createResources,
  observeLiveInstances,
  registerAllResources,
  registerResourceReadTool,
} from "./resources/index.js"
import { registerAllTools } from "./tools/index.js"

const LIST_CACHE_HINT = { ttlMs: 60_000, cacheScope: "public" } as const
const LIVE_LIST_CACHE_HINT = { ttlMs: 1_000, cacheScope: "public" } as const

const AUTO_CONTEXT_GUIDANCE =
  "After an action the response carries a '## Next' snapshot of the next decision surface, so prefer it over re-reading."
const NO_AUTO_CONTEXT_GUIDANCE =
  "After an action, re-read the target instance's turn resource for the next decision surface: no snapshot follows the response."

const INSTANCE_TARGETING_GUIDANCE =
  "Read balatro://instances for live instances numbered oldest-first from 0. Indices are recomputed on discovery " +
  "and can shift when instances appear or exit. Pass instance_index on tools and use balatro://instances/<index>/<section> " +
  "for resources. Actions and resources open IPC connections on demand; connect is optional and does not select a default. " +
  "Omit instance_index or use an unscoped live resource only when exactly one live instance exists. With multiple instances, " +
  "bare requests fail before acting with INSTANCE_SELECTION_REQUIRED and the current numbered list; retry with an index. " +
  "With no live instances, requests return GAME_NOT_RUNNING. Read the target's turn resource before the first action " +
  "for its phase, round, legal actions, hand, jokers, and consumables. "

function createServer(
  bridge: BridgeClient,
  resources: readonly ResourceDefinition[],
  { autoContext, resourceTools }: ServerOptions,
): McpServer {
  const server = new McpServer(
    {
      name: packageJson.name,
      version: packageJson.version,
      description: packageJson.description,
    },
    {
      instructions:
        INSTANCE_TARGETING_GUIDANCE +
        (resourceTools
          ? "Use balatro_read_resource if your client cannot read resources directly. "
          : "") +
        (autoContext
          ? `${AUTO_CONTEXT_GUIDANCE} The snapshot's URIs already carry the instance_index it was read from, so follow them as written. `
          : `${NO_AUTO_CONTEXT_GUIDANCE} `) +
        "The standalone balatro CLI runs the same actions and resource reads from a shell; its full command reference is balatro://cli. " +
        "Use the balatro_play_handbook prompt for live-play strategy and balatro_wiki_search to verify rules. " +
        "When a run ends, ask the user before recording an analysis with new_postgame; stored analyses are listed at postgame://.",
      cacheHints: {
        "server/discover": LIST_CACHE_HINT,
        "tools/list": LIST_CACHE_HINT,
        "prompts/list": LIST_CACHE_HINT,
        "resources/templates/list": LIST_CACHE_HINT,
        "resources/list": LIVE_LIST_CACHE_HINT,
      },
    },
  )

  registerAllTools(server, bridge, autoContext)
  registerAllResources(server, resources)
  if (resourceTools) registerResourceReadTool(server, resources)
  registerHandbookPrompt(server)
  return server
}

function reportError(error: Error): void {
  process.stderr.write(`[balatro-mcp] ${error.message}\n`)
}

async function main(): Promise<void> {
  const options = parseServerOptions()
  const bridge = new BridgeClient(packageJson.version)
  let notify: (() => void) | undefined
  const observer = observeLiveInstances(bridge, () => notify?.(), reportError)
  const resources = createResources(bridge, observer.discover)
  const factory = () => createServer(bridge, resources, options)
  const shutdown = Promise.withResolvers<void>()
  try {
    let handle: { close(): Promise<void> }
    if (options.transport === "http") {
      const http = startHttpServer(factory, options, reportError)
      notify = http.resourcesChanged
      handle = http
      process.stderr.write(`[balatro-mcp] Listening at ${http.url.href} (Ctrl+C to stop)\n`)
    } else {
      handle = serveStdio(
        () => {
          const server = factory()
          notify = () => server.sendResourceListChanged()
          return server
        },
        { onerror: reportError },
      )
      process.stdin.once("end", shutdown.resolve)
    }
    process.once("SIGINT", () => shutdown.resolve())
    process.once("SIGTERM", () => shutdown.resolve())
    await shutdown.promise
    await handle.close()
  } finally {
    observer.close()
    await bridge.dispose()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[balatro-mcp] fatal: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
