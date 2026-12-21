import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  type McpServer,
} from "@modelcontextprotocol/server"

import type { ServerOptions } from "./flags.js"

const hosts = localhostAllowedHostnames()

export function startHttpServer(
  factory: () => McpServer,
  { port, allowOrigin }: Pick<ServerOptions, "port" | "allowOrigin">,
  onerror: (error: Error) => void,
) {
  const handler = createMcpHandler(factory, { onerror })
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    development: false,
    port,
    // The SDK sends idle subscription heartbeats every 15 seconds.
    idleTimeout: 60,
    async fetch(request) {
      const rejected = hostHeaderValidationResponse(request, hosts)
      if (rejected) return rejected
      if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 })

      // The SDK's origin helper matches hostnames only. Trust the scheme and port too.
      const origin = request.headers.get("Origin")
      if (origin === null) return handler.fetch(request)
      if (!allowOrigin.includes(origin)) return new Response("Forbidden origin", { status: 403 })

      const preflight = request.method === "OPTIONS"
      const response = preflight
        ? new Response(null, { status: 204 })
        : await handler.fetch(request)
      const headers = response.headers
      headers.append("Vary", "Origin")
      headers.set("Access-Control-Allow-Origin", origin)
      if (preflight) {
        headers.set("Access-Control-Allow-Methods", "POST")
        headers.set(
          "Access-Control-Allow-Headers",
          "Accept, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name, MCP-Session-Id, Last-Event-ID",
        )
        if (request.headers.get("Access-Control-Request-Private-Network") === "true") {
          headers.set("Access-Control-Allow-Private-Network", "true")
        }
      }
      return response
    },
  })
  return {
    url: new URL("/mcp", listener.url),
    resourcesChanged: () => handler.notify.resourcesChanged(),
    async close() {
      await Promise.all([listener.stop(true), handler.close()])
    },
  }
}
