import { Command, InvalidArgumentError, Option } from "commander"

import packageJson from "../package.json"

export interface ServerOptions {
  transport: "stdio" | "http"
  port: number
  allowOrigin: string[]
  autoContext: boolean
  resourceTools: boolean
}

function parsePort(value: string): number {
  const port = Number(value)
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw new InvalidArgumentError("Expected a port from 1 to 65535.")
  }
  return port
}

function addOrigin(value: string, origins: string[]): string[] {
  const url = URL.parse(value)
  if (!url || !/^https?:\/\/[^/?#@*\\\s]+\/?$/i.test(value)) {
    throw new InvalidArgumentError("Use an exact HTTP(S) origin, e.g. https://example.com:8443.")
  }
  return [...origins, url.origin]
}

export function parseServerOptions(): ServerOptions {
  const program = new Command()
    .name(packageJson.name)
    .description(packageJson.description)
    .version(`${packageJson.name} ${packageJson.version}`)
    .addOption(new Option("--transport <type>").choices(["stdio", "http"]).default("stdio"))
    .option("--port <number>", "HTTP port on 127.0.0.1", parsePort, 52745)
    .option(
      "--allow-origin <origin>",
      "also trust this browser origin (HTTP only, repeatable)",
      addOrigin,
      ["https://chatgpt.com"],
    )
    .option("--resource-tools", "expose resources via balatro_read_resource", false)
    .option("--no-auto-context", "omit the next snapshot after actions")
    .parse(process.argv.slice(2), { from: "user" })
  const options = program.opts<ServerOptions>()
  if (
    options.transport === "stdio" &&
    (program.getOptionValueSource("port") === "cli" ||
      program.getOptionValueSource("allowOrigin") === "cli")
  ) {
    program.error("--port and --allow-origin require --transport http")
  }
  return options
}
