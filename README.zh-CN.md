# Hostlet 官方插件

[English](./README.md) · [Hostlet 主仓](https://github.com/mindfn/hostlet) · [官网 (hostlet.dev)](https://hostlet.dev/?lang=zh) · [官方插件目录 JSON](https://hostlet.dev/plugins.json)

[Hostlet](https://github.com/mindfn/hostlet) 的官方外部插件，以及写插件用的起始模板、契约指南和 AI 插件开发 Skill。Hostlet 的核心只负责主题、成员、消息和插件运行时，具体场景的能力全部外置为可热插拔插件。每个插件目录都可以独立安装。

## 官方插件清单

以下插件已上架 npm 并收录进官方目录（[`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)）：

| 插件 | npm 包名 | 能力 | 前置依赖 |
|---|---|---|---|
| [远程接入](remote-access/) `remote-access` | `@hostlet-plugins/remote-access` | 为手机和远程设备提供本机 Hostlet 接入与主屏 PWA，支持 Cloudflare 隧道、可信局域网或自备公网服务器 | 局域网无额外依赖；Cloudflare 需 `cloudflared`；公网服务器需可 SSH 主机 |
| [共享浏览器](browser/) `browser` | `@hostlet-plugins/browser` | 给成员一个常驻的无头浏览器（Playwright MCP），标签页按主题隔离，登录状态持久化 | Google Chrome，或 Playwright 安装的 Chromium |
| [GitHub 协作](github/) `github` | `@hostlet-plugins/github` | 仓库看板，按条目跟踪 PR / Issue，把更新通知送到对应主题 | 本机已执行 `gh auth login`，或填写访问令牌 |
| [协作开发](software-dev/) `software-dev` | `@hostlet-plugins/software-dev` | 由不同模型系列的成员交叉复核并签名，配合本地 Git 快进合入门禁 | Git（需支持 `merge-tree --write-tree`） |
| [旅行与地图规划](travel/) `travel` | `@hostlet-plugins/travel` | 接入高德、Google Maps 和 Open-Meteo，提供交互地图、行程总表、5 泳道日程和手机地图导出 | 高德或 Google Maps API Key（天气不需要） |
| [语音输入与朗读](voice/) `voice` | `@hostlet-plugins/voice` | 在输入框旁录音转文字（带术语表校准）、朗读消息；成员也可调用转写和朗读 | macOS 系统语音（内置）；本地模型需 `uv` 或 Python；云端服务需 API 密钥 |
| [认知图谱记忆](memory-atlas/) `memory-atlas` | `@hostlet-plugins/memory-atlas` | 可选认知图谱记忆引擎，以笔记为唯一事实源，提供实体别名、人物只读视图与本地语义 / 混合检索（原 `memory-embed` 已并入） | 无；本地嵌入模型需 `uv` 或 Python（Apple Silicon 可用 MLX） |
| [飞书 / Lark](feishu/) `feishu` | `@hostlet-plugins/feishu` | 把飞书或 Lark 会话接到 Hostlet 主题，双向收发文本、图片和文件 | 飞书或 Lark 账号（扫码创建应用） |
| [微信个人号](weixin/) `weixin` | `@hostlet-plugins/weixin` | 扫码连接微信私聊，在当前主题双向收发文本、图片和文件 | 微信账号 |
| [Devin 适配器](adapter-devin/) `adapter-devin` | `@hostlet-plugins/adapter-devin` | 通过 `devin acp` 接入 Devin CLI，支持运行中追加、外部会话导入、托管账号隔离与额度查询 | 本机已安装 `devin` CLI |
| [回声测试适配器](adapter-echo/) `adapter-echo` | `@hostlet-plugins/adapter-echo` | 无需外部 CLI、不消耗模型 token 的测试成员，支持 `!say` / `!tool` / `!ask` / `!fail` 等指令 | 无 |
| [桌面控制](computer-use/) `computer-use` | `@hostlet-plugins/computer-use` | 可选（**仅限 macOS**）：查看机主当前前台窗口，并在机主逐批批准后操作键盘鼠标 | macOS 14+ 及 Xcode 命令行工具 |

> 若正在使用旧版内置远程网关，请先在本机控制台安装覆盖 `@hostlet-plugins/remote-access` 并验证原设备，再升级宿主，以保留原通道与配对记录。

以下插件尚未上架 npm，从目录安装：

| 插件 | 能力 | 前置依赖 | 安装方式 |
|---|---|---|---|
| [DeepSeek 适配器](adapter-deepseek/) `adapter-deepseek` | 通过 `dsh --profile acp` 接入官方 DeepSeek Harness，支持托管账号、API 密钥、主题会话续接与上下文占用 | 本机已安装 `dsh` CLI，宿主支持 ACP `session/resume` 和 `ClientAccount.methods` | 目录安装 |
| [Pi 内置适配器](adapter-pi/) `adapter-pi` | 基于 `pi-agent-core` / `pi-ai` / `pi-mcp` 的进程内 Agent Loop 适配器，持 API Key 即用，只接宿主 MCP | Hostlet 密钥页 API Key（四协议） | 在插件目录执行 `npm ci && npm pack`，上传离线包 |

各插件的配置项、成员可调用的操作和随包 Skill，见各自目录里的 README。

## 安装

所有插件都需要 **Node.js 24 或更新版本**，以及一个正在运行的 [Hostlet](https://github.com/mindfn/hostlet)。

### 方式 1：在控制台官方目录或按 npm 包名一键安装（推荐）

1. 打开 Hostlet 控制台（`http://127.0.0.1:4170`），进入「**设置 → 扩展能力**」。
2. 直接在**官方插件目录**（[`hostlet.dev/plugins.json`](https://hostlet.dev/plugins.json)）选择插件一键安装，或直接输入 npm 包名（例如 `@hostlet-plugins/voice`、`@hostlet-plugins/adapter-echo`）。
3. 在插件详情页填写所需配置；密钥由宿主统一保管在 `~/.hostlet/secrets/`，不写入插件目录。

### 方式 2：让你的 AI 成员帮你装

在 Hostlet 主题里直接告诉成员（例如「帮我安装 `@hostlet-plugins/voice`」），成员会调用 `host.plugin_install` 并弹出审批卡，你点批准即自动安装并热加载。

### 方式 3：本地目录或离线包（适合开发调试）

修改或本地开发插件时：

1. 克隆本仓库，如目标插件含 `package-lock.json`，先进入目录安装依赖（`browser/` 执行 `npm ci --omit=dev --no-bin-links`，其余按需 `npm ci`）。
2. 在「**设置 → 扩展能力**」选择：
   - **从目录安装**：选中插件目录；之后改了代码点更新即可从原目录热重载，不用重启宿主；
   - **上传离线包**：上传 `npm pack` 生成的 `.tgz`。

## 写自己的插件

- [`templates/plugin-starter`](templates/plugin-starter/)：最小但完整的起始模板，包含 `plugin.yaml`、`start(ctx)`、配置表单、成员可调用的操作、PDL 主题视图、随包 Skill，以及把插件装进临时宿主运行的测试。
- `node scripts/new-plugin.mjs <plugin-id> "显示名"`：复制模板并完成改名。
- [插件开发指南](docs/plugin-development.md)：清单、生命周期、操作与权限、PDL 界面和测试契约。
- [AI Skill：hostlet-plugin-author](skills/hostlet-plugin-author/SKILL.md)：交给 Claude Code、Codex、Gemini 等 Coding Agent，让它们按契约生成插件。

## 本地开发

独立编写外部插件时，可直接 `npm install -D hostlet`，从 `hostlet/sdk` 或 `hostlet/adapter-kit` 导入类型与辅助接口。

若在本仓库内与 [`hostlet`](https://github.com/mindfn/hostlet) 源码联动调试，请把两个仓库放在同一个父目录下：

```sh
git clone https://github.com/mindfn/hostlet.git
git clone https://github.com/mindfn/Hostlet-plugins.git hostlet-plugins
cd hostlet && npm ci && npm run build      # 生成插件类型检查需要的 SDK 类型
cd ../hostlet-plugins/<插件目录>
npm ci                                     # 只有带 package-lock.json 的插件需要
npm run typecheck && npm test
```

贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可

[MIT](LICENSE)。`feishu/` 和 `weixin/` 的部分消息处理参照了 MIT 许可的 Clowder AI 连接器，署名见各自目录下的 `LICENSE`。
