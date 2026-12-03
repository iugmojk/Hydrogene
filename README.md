# Hydrogène

[![GitHub release](https://img.shields.io/github/v/release/iugmojk/Hydrogene?include_prereleases)](https://github.com/iugmojk/Hydrogene/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Follow local Codex and Claude Code agents and check subscription quotas before delegating more work.

Hydrogène is an early preview for Windows with PowerShell. It reads local CLI data, so changes in Codex or Claude Code may affect tracking or quota readings. The live panel requires an MCP Apps-compatible host. The panel and some CLI output are in French.

![Hydrogène panel with synthetic agent activity and quotas](docs/assets/synthetic-panel.png)

## What you can do

| | |
| --- | --- |
| **Follow agents** | See Codex and Claude Code agent trees, progress, and completion in one view. |
| **Check quotas** | Read the short and weekly subscription windows. Hydrogène reports stale or missing readings and advises against delegating when the remaining quota is too low. |
| **Review token usage** | Break down local token usage by day, model, and project. API-equivalent estimates are informational. |
| **Replay a run** | Feed a synthetic Claude Code event stream into the relay to test it without calling a model. |

## Quick start

Use **Node.js 24+** and install the Codex and Claude Code CLIs. Sign in to both through their own CLI. Hydrogène uses the existing CLI sessions and requires no API key or npm install. The commands below use PowerShell on Windows.

Download the source from [GitHub Releases](https://github.com/iugmojk/Hydrogene/releases) and extract it, or clone the repository.

```powershell
git clone https://github.com/iugmojk/Hydrogene.git
cd Hydrogene
```

### 1. Register the local MCP server

From the repository root, run:

```powershell
codex mcp add hydrogene -- node (Resolve-Path .\outils\hydrogene-mcp.mjs).Path
```

Restart Codex after registration. In a Codex session, ask it to call `hydrogene_suivi` for the agent tree and quotas, or `hydrogene_delegation` for the quota-based delegation recommendation. The text view is available through MCP. The optional live panel requires a host with MCP Apps support.

### 2. Run a Claude Code task

From your target workspace, point to the relay in your Hydrogène clone:

```powershell
node "PATH_TO_HYDROGENE/outils/claude-suivi.mjs" --events auto claude-opus-5-5 medium "Summarize the test coverage in this project."
```

Choose a model and effort available to your Claude Code account. The task runs in the current directory and follows the CLI's configured permissions. When Codex provides a session ID through `CODEX_THREAD_ID`, Hydrogène uses it to attach the Claude run to the corresponding Codex thread.

### 3. Inspect token usage

From the Hydrogène repository root:

```powershell
node outils/jetons.mjs
node outils/jetons.mjs --json
```

Set `HYDROGENE_RACINE` to the directory containing your projects to group local usage by project. The tool can also report Codex account-wide totals in a separate section. Set `HYDROGENE_CODEX_COMPTE=off` to skip that lookup.

## Data handling

The MCP server runs locally over standard input and output. It reads local session metadata and asks the installed CLIs for subscription usage. The optional relay log stores agent and tool metadata and session identifiers. It omits prompts, assistant replies, tool arguments, and workspace paths. The relay itself displays Claude Code output in the terminal.

The repository uses synthetic test data. Run the tests without making model calls:

```powershell
node --test outils/*.test.mjs
```

## Try the synthetic demo

Run the following command from the repository root with Python 3 installed.

```powershell
python -m http.server 8780 --bind 127.0.0.1
```

Open [the demo panel](http://127.0.0.1:8780/outils/essai/hote-synthetique.html). The page uses synthetic agent trees and quotas, without reading CLI sessions or calling a model. Stop the local server with Ctrl+C.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to run tests or submit changes. Use [GitHub Issues](https://github.com/iugmojk/Hydrogene/issues) for bugs and feature requests, and follow the [security policy](SECURITY.md) for private reporting.

## License

Hydrogène is distributed under the [Apache License 2.0](LICENSE).
