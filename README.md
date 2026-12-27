# Hostlet Plugins

[简体中文](./README.zh-CN.md) · [Hostlet Main Repo](https://github.com/mindfn/hostlet) · [Website (hostlet.dev)](https://hostlet.dev) · [Official Catalog JSON](https://hostlet.dev/plugins.json)

Official external plugins for [Hostlet](https://github.com/mindfn/hostlet), plus a starter template, contract guide, and AI authoring Skill for building your own. Hostlet keeps its microkernel small—topics, members, messages, and plugin runtime—and pushes domain workflows into hot-reloadable external packages. Each plugin directory is a standalone package.

## Official Plugins

The following plugins are published on npm and listed in the official catalog ([`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)):

| Plugin | npm Package | Capabilities | Prerequisites |
|---|---|---|---|
| [Remote Access](remote-access/) `remote-access` | `@hostlet-plugins/remote-access` | Connect phones and remote devices as a Home Screen PWA over a Cloudflare tunnel, trusted LAN, or your own HTTPS server | None for LAN; `cloudflared` for Cloudflare; SSH host for public server |
| [Browser](browser/) `browser` | `@hostlet-plugins/browser` | Shared persistent headless browser (Playwright MCP) with per-topic tab isolation and preserved sign-ins | Google Chrome or Playwright Chromium |
| [GitHub](github/) `github` | `@hostlet-plugins/github` | Repository board tracking PRs & Issues and routing updates into topics | Signed-in `gh` CLI or GitHub access token |
| [Software Dev](software-dev/) `software-dev` | `@hostlet-plugins/software-dev` | Cross-model code review signatures and local Git fast-forward merge gate | Git (with `merge-tree --write-tree`) |
| [Travel](travel/) `travel` | `@hostlet-plugins/travel` | Structured itinerary planning with AMap / Google Maps / Open-Meteo, 5-lane schedule board, and mobile map export | AMap or Google Maps API key (weather needs none) |
| [Voice](voice/) `voice` | `@hostlet-plugins/voice` | Composer dictation with glossary calibration, read-aloud TTS, and member transcription tools | macOS Apple Speech (built-in), or local Python/`uv` / cloud speech API key |
| [Memory Atlas](memory-atlas/) `memory-atlas` | `@hostlet-plugins/memory-atlas` | Optional cognitive graph memory engine using notes as the single source of truth, with entity aliases, read-only people views, and local semantic & hybrid search (formerly `memory-embed`) | None; local embedding models need `uv` or Python (MLX supported on Apple Silicon) |
| [Feishu / Lark](feishu/) `feishu` | `@hostlet-plugins/feishu` | Bridge Feishu or Lark chats into Hostlet topics for two-way text, image, and file exchange | Feishu / Lark account (app created by QR scan) |
| [WeChat](weixin/) `weixin` | `@hostlet-plugins/weixin` | QR-code bridge connecting personal WeChat DMs to a Hostlet topic | WeChat account |
| [Devin Adapter](adapter-devin/) `adapter-devin` | `@hostlet-plugins/adapter-devin` | Connect Devin CLI via `devin acp` with mid-turn append, session import, isolated accounts, and quota probing | Local `devin` CLI |
| [Echo Adapter](adapter-echo/) `adapter-echo` | `@hostlet-plugins/adapter-echo` | Zero-model, zero-token test member supporting `!say`, `!tool`, `!ask`, and `!fail` directives | None |
| [Computer Use](computer-use/) `computer-use` | `@hostlet-plugins/computer-use` | Optional **macOS-only** desktop inspection and owner-approved keyboard/mouse automation | macOS 14+ and Xcode Command Line Tools |

> Migrating from the legacy built-in remote gateway? Install `@hostlet-plugins/remote-access` locally before upgrading Hostlet to keep existing channels and paired devices.

These plugins are not on npm yet; install them from their directory:

| Plugin | Capabilities | Prerequisites | Install |
|---|---|---|---|
| [DeepSeek Adapter](adapter-deepseek/) `adapter-deepseek` | Connect the official DeepSeek Harness via `dsh --profile acp` with managed accounts, API keys, topic session resume, and context usage | Local `dsh` CLI; host supports ACP `session/resume` and `ClientAccount.methods` | From directory |
| [Pi Adapter](adapter-pi/) `adapter-pi` | In-process Agent Loop adapter built on `pi-agent-core` / `pi-ai` / `pi-mcp`; works with an API key and only the host MCP | API key in Hostlet Secrets (four protocols) | Run `npm ci && npm pack` in the plugin folder and upload the archive |

See each plugin directory's `README.md` for configuration fields, member operations, and bundled Skills.

## Installation

Requires **Node.js 24 or newer** and a running [Hostlet](https://github.com/mindfn/hostlet) host.

### Option 1: One-Click from the Official Catalog or npm (Recommended)

1. Open the Hostlet web console (`http://127.0.0.1:4170`) and go to **Settings → Extensions** (`设置 → 扩展能力`).
2. Pick any plugin directly from the **Official Catalog** (powered by [`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)), or enter its npm package name such as `@hostlet-plugins/voice` or `@hostlet-plugins/adapter-echo`.
3. Configure any required keys in the plugin's settings panel—secrets are managed by Hostlet under `~/.hostlet/secrets/` and never written into plugin folders.

### Option 2: Ask Your AI CLI to Install It

Ask any member inside a Hostlet topic to install a plugin (for example: *"Install `@hostlet-plugins/voice`"*). The member calls `host.plugin_install`, which surfaces a structured approval card for your confirmation.

### Option 3: Local Directory or Tarball (For Plugin Development)

When developing or modifying a plugin locally:

1. Clone this repository and install dependencies in the target plugin folder if it contains a `package-lock.json` (`npm ci --omit=dev --no-bin-links` for `browser/`, or `npm ci`).
2. In **Settings → Extensions**, choose **Install from directory** (after editing local source files, click **Update** on the plugin page to re-copy and hot-reload without restarting the host) or upload an `npm pack` `.tgz` archive.

## Build Your Own Plugin

- [`templates/plugin-starter`](templates/plugin-starter/): minimal runnable starter with `plugin.yaml`, `start(ctx)`, config form, member operations, declarative PDL topic view, bundled Skill, and an isolated `testHost()` test suite.
- `node scripts/new-plugin.mjs <plugin-id> "Display Name"`: scaffold and rename a new plugin from the template.
- [Plugin Development Guide](docs/plugin-development.md): full contract for manifests, lifecycle, operations & approval tiers, PDL views, and testing.
- [AI Skill: `hostlet-plugin-author`](skills/hostlet-plugin-author/SKILL.md): hand this Skill to Claude Code, Codex, Gemini, or any coding agent to scaffold a contract-compliant plugin in minutes.

## Local Development

For standalone external plugins, add `hostlet` as a devDependency (`npm install -D hostlet`) and import types/helpers from `hostlet/sdk` or `hostlet/adapter-kit`.

When developing plugins inside this monorepo against a local checkout of [`hostlet`](https://github.com/mindfn/hostlet), place both repositories under the same parent directory:

```sh
git clone https://github.com/mindfn/hostlet.git
git clone https://github.com/mindfn/Hostlet-plugins.git hostlet-plugins
cd hostlet && npm ci && npm run build      # generates SDK types for plugin typechecking
cd ../hostlet-plugins/<plugin-dir>
npm ci                                     # only for plugins with a package-lock.json
npm run typecheck && npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

## License

[MIT](LICENSE). Parts of message handling in `feishu/` and `weixin/` reference the MIT-licensed Clowder AI connectors; see each directory's `LICENSE` for attribution.
