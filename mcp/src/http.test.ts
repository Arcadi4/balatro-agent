import { afterAll, expect, test } from "bun:test"

import { McpServer } from "@modelcontextprotocol/server"

import { startHttpServer } from "./http.js"

const factory = () => new McpServer({ name: "test", version: "1.0.0" })
const allowOrigin = ["https://chatgpt.com", "http://localhost:8000"]
const http = startHttpServer(factory, { port: 0, allowOrigin }, () => {})
afterAll(() => http.close())

test("rejects non-loopback hosts before dispatch", async () => {
  const response = await fetch(http.url, { headers: { Host: "attacker.example" } })
  expect(response.status).toBe(403)
})

test("returns SDK errors only to allowed browser origins", async () => {
  for (const origin of [
    ...allowOrigin,
    "null",
    "https://chatgpt.com:444",
    "http://chatgpt.com",
    "https://attacker.example",
  ]) {
    const response = await fetch(http.url, {
      method: "POST",
      headers: {
        Origin: origin,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: "not json",
    })
    const allowed = allowOrigin.includes(origin)
    expect(response.status).toBe(allowed ? 400 : 403)
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(allowed ? origin : null)
  }
})

test("accepts browser private-network preflights for a trusted origin", async () => {
  const response = await fetch(http.url, {
    method: "OPTIONS",
    headers: { Origin: "https://chatgpt.com", "Access-Control-Request-Private-Network": "true" },
  })
  expect(response.status).toBe(204)
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://chatgpt.com")
  expect(response.headers.get("Access-Control-Allow-Private-Network")).toBe("true")
})

test("rejects preflights with an untrusted host or origin", async () => {
  for (const headers of [
    { Host: "attacker.example", Origin: "https://chatgpt.com" },
    { Host: http.url.host, Origin: "https://attacker.example" },
  ]) {
    const response = await fetch(http.url, { method: "OPTIONS", headers })
    expect(response.status).toBe(403)
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false)
  }
})

test("does not expose routes other than the MCP endpoint", async () => {
  const response = await fetch(new URL("/", http.url))
  expect(response.status).toBe(404)
})

test("fails before creating an MCP server when the port is occupied", () => {
  let created = false
  expect(() =>
    startHttpServer(
      () => {
        created = true
        return factory()
      },
      { port: Number(http.url.port), allowOrigin },
      () => {},
    ),
  ).toThrow()
  expect(created).toBe(false)
})
