export type VersionMismatch =
  | { readonly kind: "mismatch"; readonly modVersion: string; readonly serverVersion: string }
  | { readonly kind: "unknown"; readonly serverVersion: string }

export function shortVersionWarning(warning: VersionMismatch): string {
  const detail =
    warning.kind === "mismatch"
      ? `Balatro mod ${warning.modVersion} does not match balatro-mcp ${warning.serverVersion}.`
      : `The Balatro mod did not report a version and may not match balatro-mcp ${warning.serverVersion}.`
  return `Warning: ${detail} Tell your human partner about this mismatch so they can update both to the same release.`
}

export function detailedVersionWarning(warning: VersionMismatch): string {
  const detail =
    warning.kind === "mismatch"
      ? `Balatro mod version \`${warning.modVersion}\` does not match balatro-mcp version \`${warning.serverVersion}\`.`
      : `The Balatro mod did not report a version and may not match balatro-mcp version \`${warning.serverVersion}\`.`
  return `> **Warning:** ${detail} Live state and actions may be incomplete or fail. Tell your human partner about this mismatch so they can update the mod and MCP package to the same release.`
}

export function logVersionMismatch(instanceId: string, warning: VersionMismatch): void {
  const modVersion = warning.kind === "mismatch" ? warning.modVersion : "unknown"
  process.stderr.write(
    `[balatro-mcp] version mismatch for instance ${instanceId}: mod ${modVersion}, server ${warning.serverVersion}\n`,
  )
}
