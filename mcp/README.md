<div align="center">

# balatro-mcp

[![npm version](https://img.shields.io/npm/v/balatro-mcp?style=flat-square)](https://www.npmjs.com/package/balatro-mcp) [![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-3c873a?style=flat-square)](https://nodejs.org) [![MCP](https://img.shields.io/badge/MCP-2026--07--28-111827?style=flat-square)](https://modelcontextprotocol.io) [![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

Use this MCP server with the [game mod](https://www.nexusmods.com/games/balatro/mods/927) to allow AI agents to play Balatro.

[GitHub](https://github.com/Arcadi4/balatro-agent)

Run `npx -y balatro-mcp`. The npm package installs native executables for macOS (arm64/x64), Linux (glibc, arm64/x64), or Windows (x64). Bun is embedded in the executables; users do not need to install it. Keep npm optional dependencies enabled. The native archives on [GitHub Releases](https://github.com/Arcadi4/balatro-agent/releases) keep their existing names and contain both `balatro-mcp` and `balatro`, so they can run directly without Node or Bun: use the appropriate executable path as your MCP client's command, or run the CLI. `balatro-mcp --version` prints its version without starting the server.

By default every mutating action is followed by a settled-state read, and the result carries a `## Next: <uri>` snapshot of the next decision surface so the agent never has to read it again. Pass `--no-auto-context` to turn that feed off: action results then report only what they changed, and the client reads `balatro://turn` itself. Prefer the flag with code-mode clients (OpenCode's MCP code mode, Codex, and similar): they chain action calls and resource reads inside one program, so each snapshot spends context on state they can read at the moment they need it.

```sh
npx -y balatro-mcp --no-auto-context
```

## Local Streamable HTTP

The default transport is stdio. For a client that takes a URL, start one foreground server on the game computer:

```sh
npx -y balatro-mcp --transport http
```

Use `http://127.0.0.1:52745/mcp`. The server prints its URL on startup, discovers games as they start and stop, and exits on Ctrl+C. Set `--port 52746` to use a different port. No mod setting or game restart is required.

HTTP listens on IPv4 loopback only, without authentication. Local programs and pages from `https://chatgpt.com` can use all tools and read saved analyses. Use `--allow-origin https://example.com:8443` once per additional trusted browser origin. The scheme, hostname and port must match. Browser permission does not give remote cloud connectors access to localhost. Do not expose this endpoint through a public tunnel or proxy.

On either transport, `--resource-tools` adds `balatro_read_resource` for clients without native resource support. Pass `{"uris":["balatro://instances"]}` to discover games. A batch such as `{"uris":["balatro://instances/0/turn","balatro://instances/0/hand"]}` uses one snapshot per game and returns `data.results` in input order. An unreadable URI fails the batch.

## CLI

The package also installs `balatro`, a command-line client for the same server. It reads every MCP resource and runs the same validated game actions, wiki search, and post-game writes without an MCP client.

```sh
npm install -g balatro-mcp
balatro --help
balatro read balatro://instances
```

Without a global install, run it through npm:

```sh
npm exec --package=balatro-mcp -- balatro read balatro://instances
```

The npm name `balatro` belongs to an unrelated package, so plain `npx balatro` does not run this CLI. The full command reference is `balatro read balatro://cli`, which is also the `balatro://cli` MCP resource.

## Live instances

Read `balatro://instances` for live games numbered from `0`, oldest-first by launch time. Discovery recomputes the indices, so an index can name a different game after another instance appears or exits.

With one live game, omit `instance_index` on tools and read unscoped resources such as `balatro://turn`. With multiple games, pass `instance_index` and read `balatro://instances/<index>/turn` or another scoped resource. Bare requests fail before acting with `INSTANCE_SELECTION_REQUIRED` and the current numbered list; retry with an index. With no live games, requests return `GAME_NOT_RUNNING`.

Actions and live reads open IPC connections on demand. `connect` is optional and selects no default. Each request keeps its resolved game through the command and its successor reads, even if discovery changes while it runs.

## Tool results

Every tool handler answers with one `structuredContent` envelope: `{ "ok": true, "data": { ... }, "next": { ... }, "warnings": [ ... ] }` on success, or `{ "ok": false, "error_code": "...", "message": "...", "details": { ... }, "warnings": [ ... ] }` with `isError` set on failure. `next` appears only on action results that carry a successor snapshot; `details` and `warnings` are optional. Arguments that fail the input schema never reach a handler: the MCP SDK rejects them with an `isError` text result and no `structuredContent`.

`warnings` reports conditions the caller must know about without changing the outcome; each entry is `{ "code": "...", "message": "...", "details": { ... } }`, and the text content leads with the same messages. When the mod reports a different release or omits its version during the bridge handshake, every tool result and live resource read through that connection carries a `VERSION_MISMATCH` warning, except `disconnect`, which releases the connection asking the agent to have its human partner update the mod and this package to the same release. Live resources lead their Markdown with it; a failed live read carries it in the error message and in `data.warnings`. Results that never open a connection, such as wiki search, postgame tools, and failures before an instance is resolved (`INSTANCE_SELECTION_REQUIRED`, `GAME_NOT_RUNNING`), carry no version warning. The warning is also written to stderr each time a connection to the mod is established.

When an overlay or tutorial pauses an applied action, `GAME_PAUSED` means a human must dismiss it before play continues. The same warning explains a missing `next` when successor discovery detects a pause. For `SUCCESSOR_UNAVAILABLE`, `details.reason` distinguishes a failed state read (`READ_FAILED`, with `error_code` when available) from a wait that expired (`TIMEOUT`). Neither means the action failed.

## Wiki resources

Missing wiki articles return `-32602` with the requested URI; HTTP and network failures remain internal errors.

## Development

Install the [Bun](https://bun.com) version specified by `packageManager` in the root `package.json`. Run these commands from the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run format
bun run dev
bun run build
```

The build produces `mcp/dist/balatro-mcp` and `mcp/dist/balatro` (`.exe` on Windows) and requires no Node runtime.

## Releases

`bun run build:release` creates five platform packages and the `balatro-mcp` launcher under `dist/npm/`, downloading Bun's cross-compilation runtimes on first use. Each platform package carries both binaries, and the launcher exposes the `balatro-mcp` and `balatro` commands. The source package is private; only generated packages are published, and each launcher dependency is pinned to the exact release version.

For each release, bump the mod and MCP versions together with `bun run bump` (or `bun run bump minor` / `bun run bump major`) from the repo root, then push the matching `v<version>` tag. The workflow:

1. Validates Lua and TypeScript, builds binaries, and checks each on a matching runner.
2. Publishes `@balatro-mcp/{os}-{cpu}` automatically with provenance; already published versions are skipped on retries.
3. Stages only `balatro-mcp` for your usual npm approval, after all binaries exist.
4. Uploads the mod and native archives to GitHub Releases.

You manage one version and approve one launcher package per release. No individual binary package approvals or expiring publish tokens are required.
