import type { CallToolResult } from "@modelcontextprotocol/server"
import { z } from "zod"

import { BridgeError } from "./bridge/socket-client.js"

export type MarkdownFormatter<T extends Record<string, unknown> = Record<string, unknown>> = (
  data: T,
) => string

export interface CommandResultOptions {
  instanceIndex?: number
  toMarkdown?: MarkdownFormatter
}

const detailsSchema = z.record(z.string(), z.unknown())

// Warnings ride on successes and failures alike: they report a condition the
// caller must know about without deciding the outcome of the call.
export const toolWarningSchema = z
  .object({ code: z.string(), message: z.string(), details: detailsSchema.optional() })
  .strict()
export type ToolWarning = z.output<typeof toolWarningSchema>

const warningsSchema = z.array(toolWarningSchema).min(1).optional()

const successorSchema = z.object({ uri: z.string(), phase: z.string() }).strict()

// Keep diagnostics nested so they cannot replace the error code or message.
export const toolErrorSchema = z
  .object({
    ok: z.literal(false),
    error_code: z.string(),
    message: z.string(),
    details: detailsSchema.optional(),
    warnings: warningsSchema,
  })
  .strict()

/** Every tool answers with this envelope; only the shape of `data` differs. */
export function toolOutputSchema<D extends z.ZodType>(data: D) {
  return z.union([
    z
      .object({
        ok: z.literal(true),
        data,
        next: successorSchema.optional(),
        warnings: warningsSchema,
      })
      .strict(),
    toolErrorSchema,
  ])
}

export interface SuccessorSection {
  uri: string
  phase: string
  markdown: string
}

export interface ResultExtras {
  next?: SuccessorSection
  warnings?: readonly ToolWarning[]
}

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

/** The one Markdown rendering of warnings, shared by tool results and live resources. */
export function withWarningsMarkdown(
  markdown: string,
  warnings: readonly ToolWarning[] | undefined,
): string {
  if (warnings === undefined || warnings.length === 0) return markdown
  const notices = warnings.map(({ message }) => `> **Warning:** ${message}`)
  return [...notices, "", markdown].join("\n")
}

function warningsField(warnings: readonly ToolWarning[] | undefined): {
  warnings?: ToolWarning[]
} {
  return warnings === undefined || warnings.length === 0 ? {} : { warnings: [...warnings] }
}

export function toolResult<T extends Record<string, unknown>>(
  data: T,
  toMarkdown: MarkdownFormatter<T> = defaultMarkdown,
  { next, warnings }: ResultExtras = {},
): CallToolResult {
  const sections = [toMarkdown(data)]
  if (next !== undefined) sections.push("", "---", "", `## Next: ${next.uri}`, "", next.markdown)
  return {
    content: [{ type: "text", text: withWarningsMarkdown(sections.join("\n"), warnings) }],
    structuredContent: {
      ok: true,
      data,
      ...(next === undefined ? {} : { next: { uri: next.uri, phase: next.phase } }),
      ...warningsField(warnings),
    },
  }
}

export function toolError(
  errorCode: string,
  message: string,
  details: Record<string, unknown> = {},
  warnings?: readonly ToolWarning[],
): CallToolResult {
  return {
    content: [
      { type: "text", text: withWarningsMarkdown(`Error [${errorCode}]: ${message}`, warnings) },
    ],
    structuredContent: {
      ok: false,
      error_code: errorCode,
      message,
      ...(Object.keys(details).length > 0 ? { details } : {}),
      ...warningsField(warnings),
    },
    isError: true,
  }
}

/**
 * Runs a bridge operation and renders its outcome. The operation records
 * warnings as it learns them, so a failure after that point still carries them.
 */
export async function withBridgeErrors<T>(
  operation: (warnings: ToolWarning[]) => Promise<T>,
  render: (value: T, warnings: readonly ToolWarning[]) => CallToolResult,
): Promise<CallToolResult> {
  const warnings: ToolWarning[] = []
  try {
    return render(await operation(warnings), warnings)
  } catch (error) {
    if (error instanceof BridgeError)
      return toolError(error.code, error.message, error.details, warnings)
    throw error
  }
}
