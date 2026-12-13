# Antigravity × Codex Bridge

[简体中文](README.md) | **English**

An independent global **MCP plugin for Google Antigravity** that connects to the local **OpenAI Codex App Server**, bringing Gemini and GPT together in one development workspace.

Antigravity owns product decisions, research, design and communication. Codex handles concrete engineering tasks, including implementation, refactoring, debugging and verification. The bridge provides persistent sessions, on-demand task delegation, live monitoring, interactive approvals and model configuration.

## Why this project exists

Antigravity and Codex have complementary strengths. Antigravity handles open-ended requirements, creative exploration, product and interface design, research, browser-based checks and communication with the user. Codex handles multi-file changes in large repositories, targeted debugging, terminal commands, builds, linting and tests.

Switching between two separate clients means repeatedly transferring project paths and context. This plugin keeps collaboration inside Antigravity without requiring a heavyweight multi-agent orchestration framework.

The project also deliberately separates engineering execution from open-ended reasoning and writing. Codex returns compact, factual reports with actual commands, file changes and errors. Antigravity interprets the evidence and communicates the final result in its own words. This helps prevent unnecessary hedging and abstract intermediate reports from shaping the final response.

### Architecture

```text
Google Antigravity (Gemini)
  Requirements · design · research · decisions · final communication
                   ↕ /codex on demand
AGY Codex Bridge (MCP plugin)
  Delegation · model settings · persistent sessions · monitoring · approvals
                   ↕ Local JSON-RPC
OpenAI Codex App Server
  Code analysis · file edits · terminal commands · sandbox controls
```

Unlike a one-shot Codex CLI command wrapper, the bridge communicates with Codex App Server via JSON-RPC to manage sessions and interactive engineering tasks. The locally installed Codex CLI is still required to launch the app server.

## Features

### Global installation and cross-project support

- Install once into `~/.gemini/config/plugins/agy-codex-bridge/` and use the plugin across local projects.
- Manage the plugin from Antigravity's **Customizations → Plugins**.
- Resolve the active workspace dynamically, including projects on different Windows drives. The bridge normalizes drive-letter casing and rejects direct writes to drive roots.
- Update in place on Windows to avoid directory locks caused by the running MCP process. Idle outdated daemons are replaced gracefully.

### On-demand collaboration and low idle overhead

- Enter `/codex` to enable collaboration for the current conversation. Enter `退出 /codex` to return to Antigravity-only mode.
- The plugin exposes nine lazy model-facing tools: `codex_delegate`, `codex_send`, `codex_wait`, `codex_result`, `codex_respond`, `codex_cancel`, `codex_recover`, `codex_list` and `codex_open`.
- Five console tools handle cross-project history, logs, models, diagnostics and preferences (`codex_console_list`, `codex_read`, `codex_models`, `codex_diagnose` and `codex_preferences`). The model uses `codex_list` with the current project directory.
- Windows checks registered desktop packages alongside the CLI. The idle bridge reconnects when sign-in metadata changes. Diagnostics and new turns probe ChatGPT access. A 401 before submission triggers one idle reconnect and credential refresh through Codex. A persistent 401 stops submission.
- The daemon and Codex App Server start only when a delegated task or console operation actually requires them.

### Structured delegation and factual reports

- A simple task needs just `brief.goal`. For a new thread, include essential background, agreed steps, scope, constraints and acceptance checks. Keep hypotheses separate.
- Use `codex_send` for changes, `mode: rework` for observed failures and retests, and `steer` for a running turn. A partial brief replaces the supplied fields, including whole lists. The console retains the merged brief.
- After a disconnect, inspect the original thread with `codex_recover`. For a replacement thread include a self-contained brief and `brief.handoff` describing confirmed progress, uncertain actions and remaining work.
- Each turn requests a structured summary, actual checks and concrete blockers. Compact reports include observed command and file evidence. Read the full record with `codex_result` when the response carries `unstructured: true`.

- Task types are scoped to implementation, bug fixes, verification and review. Antigravity remains responsible for design and decision-making.
- Delegation and compact waiting default to five minutes, with a maximum of nine minutes per call. Completion, questions and approval requests return immediately.
- Full results can be retrieved in pages through `codex_result`.
- Long-running tasks can be monitored with a local terminal wait command, avoiding repeated model polling:

```text
node <plugin-directory>/bin/bridge.mjs wait <conversation_id>
```

Optional flags include `--state-dir PATH` and `--timeout-sec N`. See the [Codex skill instructions](plugin/skills/codex/SKILL.md) for details.

### Live model configuration

- Discover the models available to the local Codex account through the native `model/list` endpoint.
- Choose supported reasoning effort levels dynamically.
- Enable Fast mode on supported models using the native `serviceTier: "priority"` field.
- Save default models, reasoning effort and permission policies in `${PLUGIN_DATA}/state/preferences.json`.
- Override the default model or reasoning effort for individual tasks or subsequent turns in the same session.

### Codex console and persistent sessions

- Open the native MCP App from the right-side auxiliary panel or the global view. The interface adapts to Antigravity's light and dark themes.
- Enable or exit collaboration, configure model defaults and run diagnostics.
- View running tasks, pending approvals and saved conversations. Answer Codex questions and approve requests directly in the console.
- Inspect live commands and file changes, the delegated task and structured report, or the complete conversation record.
- Stop or steer a running task.
- Search and filter persistent sessions by keyword, project or status. Session data is stored under `${PLUGIN_DATA}/state/sessions.json`.
- Refresh the console every 1.5 seconds while tasks are active, every 10 seconds when idle, and pause polling when the panel is in the background.

## Installation

### Standalone MCP server (stdio)

Run from the repository root with Node.js 22 or later. The server uses only built-in Node.js modules.

```sh
node .
```

`npm start` and `node plugin/bin/bridge.mjs` use the same entry point. The process waits for newline-delimited JSON-RPC on stdin, reserves stdout for protocol responses and exits on EOF. The project-level `.npmrc` sets npm logging to `silent` to keep startup banners out of the protocol stream.

For other MCP clients, replace the repository and project paths with absolute paths on your machine.

```json
{
  "mcpServers": {
    "agy-codex-bridge": {
      "command": "node",
      "args": ["/path/to/agy-codex-bridge", "--allow-root", "/path/to/project"]
    }
  }
}
```

The default allowed root is the process working directory. Repeat `--allow-root` for additional projects and use separate `--state-dir` directories for distinct configurations. Initialization and discovery require only Node.js. Run `node --test tests/stdio.test.mjs` to check initialization, discovery of all 14 tools, ping and shutdown. Delegated work uses a locally authenticated Codex CLI.

### Antigravity plugin requirements

- Windows with Node.js 22 or later
- Google Antigravity desktop app 2.34 or later
- OpenAI Codex CLI installed and signed in locally (check with `codex login status`)

### Install, update or uninstall

```powershell
git clone https://github.com/ZLY123-123/agy-codex-bridge.git
cd agy-codex-bridge

# Install or update the global plugin
node scripts/install.mjs

# Uninstall
node scripts/install.mjs --uninstall
```

You can also ask Antigravity to clone this repository and run `node scripts/install.mjs` to install it as a global plugin.

After installation, manage **Codex Bridge** (`agy-codex-bridge`) under **Customizations → Plugins** in Antigravity.

## Usage

1. Enter `/codex` in an Antigravity conversation, or open the Codex console using the right-side panel's **+** menu and enable collaboration.
2. Open the model configuration section, choose a model, reasoning effort and Fast setting, and save your defaults.
3. Discuss the requirements and design with Antigravity. When implementation, debugging or testing is needed, Antigravity delegates the engineering task with the current workspace path. Follow progress and approvals in the console.
4. Enter `退出 /codex` to switch back to Antigravity-only mode.

## Tests

Run `node --test tests/*.test.mjs` from the repository root. The suite uses isolated directories and simulated Codex servers. It exercises all 14 tools over JSON-RPC and checks the explicit boolean values of `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` for each tool. Windows also runs the desktop discovery and timeout fallback test.

## Repository structure

| Path | Purpose |
| --- | --- |
| [scripts/install.mjs](scripts/install.mjs) | Global installation, updates and uninstall |
| [plugin/plugin.json](plugin/plugin.json) | Plugin manifest |
| [plugin/mcp_config.json](plugin/mcp_config.json) | Global MCP configuration |
| [plugin/skills/codex/SKILL.md](plugin/skills/codex/SKILL.md) | Collaboration triggers and delegation protocol |
| [plugin/bin/bridge.mjs](plugin/bin/bridge.mjs) | CLI and stdio MCP entry point |
| [plugin/src/mcp.mjs](plugin/src/mcp.mjs) | MCP protocol and app resources |
| [plugin/src/tools.mjs](plugin/src/tools.mjs) | Model-facing and console tools |
| [plugin/src/manager.mjs](plugin/src/manager.mjs) | Sessions, model discovery and preferences |
| [plugin/src/orchestration.mjs](plugin/src/orchestration.mjs) | Task specification and factual reports |
| [plugin/src/results.mjs](plugin/src/results.mjs) | Layered reports and evidence extraction |
| [plugin/src/tasks.mjs](plugin/src/tasks.mjs) | Task revision state |
| [plugin/src/codex.mjs](plugin/src/codex.mjs) | Codex App Server JSON-RPC client |
| [plugin/src/daemon.mjs](plugin/src/daemon.mjs) | Local loopback daemon |
| [plugin/src/runtime.mjs](plugin/src/runtime.mjs) | Lazy startup and graceful replacement |
| [plugin/src/config.mjs](plugin/src/config.mjs) | Path normalization and workspace validation |
| [plugin/ui/conversation.html](plugin/ui/conversation.html) | Single-file MCP App console |

## Credits

- [AdmiralNagumo/antigravity-codex-mcp](https://github.com/AdmiralNagumo/antigravity-codex-mcp/tree/3c548dfcd46da38e34d68dc1c7ad877e9b404a4d) (MIT): the underlying bridge implementation, including Codex App Server JSON-RPC communication, the local daemon, MCP stdio integration, basic session management and event streaming.
- [agy-codex/antigravity-codex](https://github.com/agy-codex/antigravity-codex) (MIT): inspiration for on-demand collaboration triggers, model and reasoning configuration, Fast mode and layered structured reports.

## License

[MIT License](LICENSE).

This is an independent community project, not an official Google or OpenAI plugin.
