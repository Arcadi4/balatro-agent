import type { CallToolResult } from "@modelcontextprotocol/server"
import { z } from "zod"

import { BridgeError, type BridgeClient } from "../bridge/socket-client.js"
import { sessionWarnings } from "../bridge/version.js"
import { autoContextEnabled } from "../flags.js"
import {
  GAME_PAUSED_WARNING,
  SUCCESSOR_UNAVAILABLE_WARNING,
  pauseLabel,
  pauseReasonOf,
} from "../pause.js"
import { renderSuccessor } from "../resources/live.js"
import {
  asRecord,
  asText,
  toolResult,
  toolWarningSchema,
  withBridgeErrors,
  type CommandResultOptions,
  type SuccessorSection,
  type ToolWarning,
} from "../response.js"

export interface SuccessorOptions extends CommandResultOptions {
  settleTimeoutMs?: number
  pollMs?: number
  /**
   * Set false to skip every successor read: no pre-command snapshot for
   * changed-card rules and no settle poll after the command. Callers that leave
   * it unset keep the --no-auto-context flag and settle behavior.
   */
  successor?: boolean
}

const STATE_TIMEOUT_MS = 1_500
const SETTLE_TIMEOUT_MS = 10_000
const SETTLE_POLL_MS = 250

// Lua reports a surface only after its native controls are ready.
const SURFACES = {
  turn: true,
  hand: true,
  shop: true,
  booster: true,
  ante: true,
} as const
type Section = keyof typeof SURFACES

function surfaceOf(payload: Record<string, unknown>): Section | undefined {
  const surface = payload.decision_surface
  return typeof surface === "string" && SURFACES[surface as Section] === true
    ? (surface as Section)
    : undefined
}

function changedCards(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  field: "hand" | "jokers",
): boolean {
  if (before === undefined) return true
  const beforeCards = Array.isArray(before[field]) ? before[field] : []
  const afterCards = Array.isArray(after[field]) ? after[field] : []
  if (beforeCards.length !== afterCards.length) return true
  return beforeCards.some((value, index) => {
    const beforeCard = asRecord(value)
    const afterCard = asRecord(afterCards[index])
    return asText(beforeCard?.card_id ?? "") !== asText(afterCard?.card_id ?? "")
  })
}

interface SuccessorRule {
  section?: (observed: Section) => string | undefined
  changedField?: "hand" | "jokers"
}

const FOLLOW_OBSERVED: SuccessorRule = {}

const resumedRun = (observed: Section): string => (observed === "booster" ? "booster" : "turn")

const ownedCardScreen = (observed: Section): string =>
  observed === "booster" || observed === "shop" ? observed : "turn"

const SUCCESSOR_RULES: Record<string, SuccessorRule> = {
  // The turn resource is the only one carrying the chip target, hands and
  // discards left, the blind's debuff text and the full legal-action list.
  select_blind: { section: (observed) => (observed === "hand" ? "turn" : observed) },
  skip_blind: FOLLOW_OBSERVED,
  reroll_boss: FOLLOW_OBSERVED,
  new_game: { section: resumedRun },
  restart: { section: resumedRun },
  continue_game: { section: resumedRun },
  sell_card: { section: ownedCardScreen },
  use_consumable: { section: ownedCardScreen },
  // Closing a pack returns to a screen the agent already read, so only a pack
  // that is still open is worth a successor.
  select_booster_card: { section: (observed) => (observed === "booster" ? "booster" : undefined) },
  // Reordering reports a successor only when it really changed the order.
  sort_hand: { changedField: "hand" },
  reorder_hand: { changedField: "hand" },
  reorder_jokers: {
    section: (observed) => (observed === "hand" || observed === "shop" ? "jokers" : observed),
    changedField: "jokers",
  },
  leave_shop: FOLLOW_OBSERVED,
  play_hand: FOLLOW_OBSERVED,
  discard_hand: FOLLOW_OBSERVED,
  buy_booster: FOLLOW_OBSERVED,
  buy_card: FOLLOW_OBSERVED,
  buy_consumable: FOLLOW_OBSERVED,
  buy_voucher: FOLLOW_OBSERVED,
  reroll_shop: FOLLOW_OBSERVED,
  cash_out: FOLLOW_OBSERVED,
}

type SettledState =
  | { payload: Record<string, unknown>; surface: Section }
  | { warning: ToolWarning }

const modWarningsSchema = z.array(toolWarningSchema)

function parseModWarnings(raw: unknown): ToolWarning[] {
  if (raw === undefined) return []
  const parsed = modWarningsSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  return [
    {
      code: "PROTOCOL_MISMATCH",
      message: "The action succeeded, but the mod returned malformed warnings.",
    },
  ]
}

// Best-effort state polling: a read failure ends successor discovery without
// failing the command that already succeeded. A paused game cannot expose a
// decision surface, so return as soon as the pause is observed.
async function settleState(
  bridge: BridgeClient,
  timeoutMs: number,
  pollMs: number,
  instanceId: string,
): Promise<SettledState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let payload: Record<string, unknown>
    try {
      payload = await bridge.getState(STATE_TIMEOUT_MS, instanceId)
    } catch (error) {
      return {
        warning: {
          code: SUCCESSOR_UNAVAILABLE_WARNING,
          message:
            "The action succeeded, but reading the next game state failed. Read balatro://turn before continuing.",
          details: {
            reason: "READ_FAILED",
            ...(error instanceof BridgeError ? { error_code: error.code } : {}),
          },
        },
      }
    }
    const surface = surfaceOf(payload)
    if (surface !== undefined) return { payload, surface }
    const pauseReason = pauseReasonOf(payload)
    if (pauseReason !== undefined) {
      return {
        warning: {
          code: GAME_PAUSED_WARNING,
          message: `The game is paused by ${pauseLabel(pauseReason)} (${pauseReason}), so no next decision surface arrived; a human must dismiss it before play continues.`,
          details: { pause_reason: pauseReason },
        },
      }
    }
    if (Date.now() >= deadline) {
      return {
        warning: {
          code: SUCCESSOR_UNAVAILABLE_WARNING,
          message:
            "The action succeeded, but no next decision surface arrived before the settle timeout; read the state again before continuing.",
          details: { reason: "TIMEOUT" },
        },
      }
    }
    await Bun.sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())))
  }
}

// An action with nothing to report still confirms that it ran.
function commandMarkdown(data: Record<string, unknown>): string {
  return Object.keys(data).length === 0 ? "Done." : JSON.stringify(data)
}

/**
 * Command errors propagate without a successor read; successful commands attach
 * the next surface the mod reports as ready, and nothing when none arrives in
 * time. Launching with --no-auto-context drops that read entirely: the command
 * runs with no state read before it, no settle poll after it, and no next field.
 * Passing successor: false does the same for one call regardless of the flag.
 *
 * The target is resolved once, before anything is sent, and its private
 * identity then carries every read and write in the call: an instance starting
 * or stopping mid-command cannot redirect the command or the settle poll. The
 * successor URI names the public index resolved at call time, so a remap during
 * the call can make that URI address a different instance.
 */
export async function commandWithSuccessor(
  bridge: BridgeClient,
  kind: string,
  args?: Record<string, unknown>,
  options: SuccessorOptions = {},
): Promise<CallToolResult> {
  return withBridgeErrors(
    async (warnings): Promise<{ data: Record<string, unknown>; next?: SuccessorSection }> => {
      const rule =
        options.successor === false
          ? undefined
          : autoContextEnabled()
            ? SUCCESSOR_RULES[kind]
            : undefined
      const target = await bridge.resolveInstance(options.instanceIndex)
      await bridge.connect(target.instance)
      const instanceId = target.instance.instance_id
      warnings.push(...sessionWarnings(bridge, instanceId))
      let before: Record<string, unknown> | undefined
      if (rule?.changedField !== undefined) {
        try {
          before = await bridge.getState(STATE_TIMEOUT_MS, instanceId)
        } catch {
          before = undefined
        }
      }
      const response = await bridge.command(kind, args, instanceId)
      const data = asRecord(response.data) ?? {}
      warnings.push(...parseModWarnings(response.warnings))
      if (rule === undefined) return { data }
      const outcome = await settleState(
        bridge,
        options.settleTimeoutMs ?? SETTLE_TIMEOUT_MS,
        options.pollMs ?? SETTLE_POLL_MS,
        instanceId,
      )
      if ("warning" in outcome) {
        if (!warnings.some((warning) => warning.code === outcome.warning.code))
          warnings.push(outcome.warning)
        return { data }
      }
      const section = rule.section === undefined ? outcome.surface : rule.section(outcome.surface)
      if (section === undefined) return { data }
      if (
        rule.changedField !== undefined &&
        !changedCards(before, outcome.payload, rule.changedField)
      ) {
        return { data }
      }
      // The caller-addressable form names the index it resolved, never the
      // private identity behind it.
      const rendered = renderSuccessor(
        `balatro://instances/${target.instance_index}/${section}`,
        outcome.payload,
      )
      return {
        data,
        next: {
          uri: rendered.uri,
          phase: typeof outcome.payload.phase === "string" ? outcome.payload.phase : "UNKNOWN",
          markdown: rendered.markdown,
        },
      }
    },
    ({ data, next }, warnings) =>
      toolResult(data, options.toMarkdown ?? commandMarkdown, { next, warnings }),
  )
}
