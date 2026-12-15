export const GAME_PAUSED_WARNING = "GAME_PAUSED"
export const SUCCESSOR_UNAVAILABLE_WARNING = "SUCCESSOR_UNAVAILABLE"

// The mod exposes the game flag holding the pause in get_state (`pause_reason`).
export function pauseReasonOf(payload: Record<string, unknown>): string | undefined {
  const reason = payload.pause_reason
  return typeof reason === "string" && reason.length > 0 ? reason : undefined
}

export function pauseLabel(reason: string): string {
  return reason === "TUTORIAL"
    ? "the tutorial"
    : "an overlay menu such as options, an unlock, or the win screen"
}
