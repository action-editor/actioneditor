# Action Editor agent bridge

Lets an AI client on your computer (Claude Desktop, Claude Code, Cursor) drive the Action Editor video editor open in your browser. No account is needed. The work runs in your browser tab; nothing passes through Action Editor's servers.

```
AI client  <- MCP over stdio ->  this program  <- 127.0.0.1 ->  the editor tab
```

## Use

Add the program to your AI client as a local MCP server. It is a command, not a web address.

**Claude Desktop:** Settings, Developer, Edit Config. Put this in `claude_desktop_config.json` (merge it into `mcpServers` if you have others), save, then quit and reopen Claude. Do not use "Add custom connector": that box only takes `https://` addresses.

```json
{
  "mcpServers": {
    "action-editor": { "command": "npx", "args": ["-y", "action-editor-mcp"] }
  }
}
```

**Cursor:** the same block in `~/.cursor/mcp.json`.

**Claude Code:**

```
claude mcp add action-editor -- npx -y action-editor-mcp
```

Then ask the AI to connect to the editor. It opens the editor with a one-time code; press **Allow** there. If the browser asks whether the site may connect to devices on your local network, allow that too: it is this program.

Options:

| Option | What it does |
|---|---|
| `--all` | Lists every tool the editor offers. Without it the client sees a short list; the rest are reachable through `editor_call`. |
| `--port <n>` | The port the editor tab connects to. Default 47631, or any free port when that is taken. |
| `--origin <url>` | The editor's address. Default `https://www.actioneditor.com`. For another Action Editor site, its https address (`https://video.example.com`); `http://localhost:3000` for a dev server. |
| `--no-open` | Shows the pairing link instead of opening it. |
| `--app <address>` | Passes everything to the Action Editor desktop app at the address it shows under Settings → Connect AI apps. For an AI client that can only start a command. No browser tab is involved. |

## What it can and cannot do

- It runs the editor's own tools: read the project, add and edit clips, text, captions and sound, search your local files, render a preview, export.
- A tool that needs Action Editor's servers (cloud renders, cloud transcription, cloned voices) answers that it needs a free account.
- When a step needs an AI model that is not on your computer, you are asked before anything downloads: in the AI client's own window where it can ask, otherwise by the AI in the conversation.
- Adding RSS feeds and websites is off for an agent until you switch it on in the editor under "Connect an AI agent".

## Safety

The program listens on 127.0.0.1 only. It answers a request only when it comes from a page of the one site it opens (`--origin`), names 127.0.0.1 itself, and carries the random code of this run. The code is in the link's fragment, which a browser never sends to a server.

## Build

From the repository root: `node bridge/build.mjs` writes `bridge/dist/action-editor-bridge.mjs`, one file with nothing to install beside it.
