import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  type CallToolResult,
  type McpServer,
} from "@modelcontextprotocol/server"
import { z } from "zod"

import { asRecord, toolError, toolOutputSchema, toolResult } from "../response.js"
import description from "../tools/descriptions/read-resource.txt" with { type: "text" }
import { readResource, type ResourceBatch, type ResourceDefinition } from "./catalog.js"

const inputSchema = z.strictObject({ uris: z.array(z.string().trim().min(1)).min(1) })
const resource = z.strictObject({ uri: z.string(), markdown: z.string() })
const outputSchema = toolOutputSchema(z.strictObject({ results: z.array(resource) }))

export async function executeReadResource(
  resources: readonly ResourceDefinition[],
  uris: string[],
): Promise<CallToolResult> {
  const batch: ResourceBatch = { states: new Map(), warnings: new Map() }
  const results: z.output<typeof resource>[] = []
  for (const uri of uris) {
    try {
      const normalized = uri.startsWith("balatro://") ? uri.replace(/\/+$/, "") : uri
      const result = await readResource(
        resources,
        normalized === "balatro://wiki" ? "balatro://wiki/index" : normalized,
        batch,
      )
      for (const item of result.contents) {
        if (!("text" in item)) throw new Error(`Expected text at ${uri}`)
        results.push({ uri: item.uri, markdown: item.text })
      }
    } catch (error) {
      const warnings = [...batch.warnings.values()]
      if (error instanceof ResourceNotFoundError) {
        return toolError(
          "INVALID_URI",
          `${error.message} Try balatro://instances, balatro://turn or postgame://.`,
          { uri },
          warnings,
        )
      }
      if (error instanceof ProtocolError) {
        const { error_code, ...details } = asRecord(error.data) ?? {}
        const code =
          typeof error_code === "string"
            ? error_code
            : error.code === ProtocolErrorCode.InvalidParams
              ? "INVALID_URI"
              : "UNAVAILABLE"
        return toolError(code, error.message, { uri, ...details }, warnings)
      }
      if (error instanceof Error) return toolError("UNAVAILABLE", error.message, { uri }, warnings)
      throw error
    }
  }
  return toolResult(
    { results },
    ({ results }) => results.map(({ markdown }) => markdown).join("\n\n---\n\n"),
    { warnings: [...batch.warnings.values()] },
  )
}

export function registerResourceReadTool(
  server: McpServer,
  resources: readonly ResourceDefinition[],
): void {
  server.registerTool(
    "balatro_read_resource",
    {
      title: "Read Balatro Resources",
      description,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ uris }) => executeReadResource(resources, uris),
  )
}
