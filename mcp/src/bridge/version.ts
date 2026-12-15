import type { ToolWarning } from "../response.js"
import type { BridgeClient } from "./socket-client.js"

export type VersionMismatch =
  | { readonly kind: "mismatch"; readonly modVersion: string; readonly serverVersion: string }
  | { readonly kind: "unknown"; readonly serverVersion: string }

function versionWarning(mismatch: VersionMismatch): ToolWarning {
  const detail =
    mismatch.kind === "mismatch"
      ? `Balatro mod version \`${mismatch.modVersion}\` does not match balatro-mcp version \`${mismatch.serverVersion}\`.`
      : `The Balatro mod did not report a version and may not match balatro-mcp version \`${mismatch.serverVersion}\`.`
  return {
    code: "VERSION_MISMATCH",
    message: `${detail} Live state and actions may be incomplete or fail. Tell your human partner so they can update the mod and the MCP package to the same release.`,
    details: {
      ...(mismatch.kind === "mismatch" ? { mod_version: mismatch.modVersion } : {}),
      server_version: mismatch.serverVersion,
    },
  }
}

/** Warnings every result read through this instance's session must carry. */
export function sessionWarnings(bridge: BridgeClient, instanceId: string): ToolWarning[] {
  const mismatch = bridge.versionMismatch(instanceId)
  return mismatch === undefined ? [] : [versionWarning(mismatch)]
}

export function logVersionMismatch(instanceId: string, mismatch: VersionMismatch): void {
  const modVersion = mismatch.kind === "mismatch" ? mismatch.modVersion : "unknown"
  process.stderr.write(
    `[balatro-mcp] version mismatch for instance ${instanceId}: mod ${modVersion}, server ${mismatch.serverVersion}\n`,
  )
}
