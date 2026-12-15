export const GAME_PAUSED_WARNING = "GAME_PAUSED"
export const SUCCESSOR_UNAVAILABLE_WARNING = "SUCCESSOR_UNAVAILABLE"

// The mod exposes the game flag holding the pause in get_state (`pause_reason`).
export function pauseReasonOf(payload: Record<string, unknown>): string | undefined {
  const reason = payload.pause_reason
  return typeof reason === "string" && reason.length > 0 ? reason : undefined
}

export function pauseLabel(reason: string): string {
  if (reason === "OVERLAY_MENU") return "a pause or options overlay menu"
  if (reason === "TUTORIAL") return "the tutorial"
  return "the game's pause flag"
}
