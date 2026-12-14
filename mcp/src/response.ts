import type { CallToolResult } from "@modelcontextprotocol/server"
import { z } from "zod"

import { BridgeError } from "./bridge/socket-client.js"
import {
  detailedVersionWarning,
  shortVersionWarning,
  type VersionMismatch,
} from "./bridge/version.js"

export type MarkdownFormatter<T extends Record<string, unknown> = Record<string, unknown>> = (
  data: T,
) => string

export interface CommandResultOptions {
  instanceIndex?: number
  toMarkdown?: MarkdownFormatter
}

// Keep diagnostics nested so they cannot replace the error code or message.
export const toolErrorSchema = z
  .object({
    error_code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export function defaultMarkdown(data: Record<string, unknown>): string {
  return JSON.stringify(data)
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

// Live payloads are Lua tables: mostly scalars, occasionally nested tables the
// mod happened to include. Rendering must never emit "[object Object]".
export function asText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value) ?? ""
}

export function toolResult<T extends Record<string, unknown>>(
  data: T,
  toMarkdown: MarkdownFormatter<T> = defaultMarkdown,
): CallToolResult {
  return {
    content: [{ type: "text", text: toMarkdown(data) }],
    structuredContent: data,
  }
}

export function toolError(
  errorCode: string,
  message: string,
  details: Record<string, unknown> = {},
): CallToolResult {
  const structuredContent = {
    error_code: errorCode,
    message,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  }
  return {
    content: [{ type: "text", text: `Error [${errorCode}]: ${message}` }],
    structuredContent,
    isError: true,
  }
}

export async function withBridgeErrors<T>(
  operation: () => Promise<T>,
  render: (value: T) => CallToolResult,
): Promise<CallToolResult> {
  try {
    return render(await operation())
  } catch (error) {
    if (error instanceof BridgeError) return toolError(error.code, error.message, error.details)
    throw error
  }
}

export function withVersionWarning(
  result: CallToolResult,
  warning: VersionMismatch | undefined,
  detailed = false,
): CallToolResult {
  if (warning === undefined) return result
  const prefix = detailed ? detailedVersionWarning(warning) : shortVersionWarning(warning)
  const [first, ...rest] = result.content
  if (first?.type === "text") {
    return { ...result, content: [{ ...first, text: `${prefix}\n\n${first.text}` }, ...rest] }
  }
  return { ...result, content: [{ type: "text", text: prefix }, ...result.content] }
}
