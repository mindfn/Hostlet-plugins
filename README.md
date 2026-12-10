# Hostlet 插件

[Hostlet](https://github.com/mindfn/hostlet) 的官方外部插件，以及写插件用的模板和指南。Hostlet 的核心只负责主题、成员、消息和插件运行时，具体场景的能力都放在插件里。这个仓库的每个目录都是一个可以单独安装的插件包。

[English summary](#english)

## 插件清单

| 插件 | 能力 | 前置依赖 | 安装方式 |
|---|---|---|---|
| [共享浏览器](browser/) `browser` | 给成员一个常驻的无头浏览器（Playwright MCP）。标签页按主题隔离，登录状态会保留 | Google Chrome，或用 Playwright 装的 Chromium | 目录安装，先在插件目录执行 `npm ci --omit=dev --no-bin-links` |
| [GitHub 协作](github/) `github` | 仓库看板，按条目跟踪 PR / Issue，把更新通知送到对应主题 | 本机已执行 `gh auth login`，或填写访问令牌 | 目录安装 |
| [协作开发](software-dev/) `software-dev` | 由不同模型系列的成员交叉复核并签名，配合本地 Git 合入门禁 | Git（需支持 `merge-tree --write-tree`） | 目录安装，再按 README 安装 Git 钩子 |
| [旅行与地图规划](travel/) `travel` | 接入高德、Google Maps 和 Open-Meteo，提供交互地图、行程总表、5 泳道日程和手机地图同步 | 高德或 Google Maps 的 API Key（天气数据不需要） | 目录安装 |
| [语音输入与朗读](voice/) `voice` | 在输入框旁录音转文字，按术语表校准；朗读消息；成员也能调用转写和朗读 | macOS 上可直接用系统语音；本地模型需要 uv 或 Python；云端服务需要 API 密钥 | 目录安装，或用 `npm pack` 生成离线包 |
| [认知图谱记忆](memory-atlas/) `memory-atlas` | 可选的记忆引擎：从出处整理人物画像、实体别名、事件时间线和知识图谱 | 无 | 目录安装，然后在「记忆」里选用 |
| [本地语义检索](memory-embed/) `memory-embed` | 可选的记忆引擎：在本机运行嵌入模型，支持语义检索和混合检索 | uv 或 Python；Apple Silicon 可用 MLX | 目录安装，然后在「记忆」里选用并安装模型 |
| [飞书 / Lark](feishu/) `feishu` | 把飞书或 Lark 会话接到 Hostlet 主题，双向收发文本、图片和文件 | 飞书或 Lark 账号（扫码创建应用） | 在插件目录执行 `npm ci && npm pack`，上传离线包 |
| [微信个人号](weixin/) `weixin` | 扫码连接微信私聊，在当前主题双向收发文本、图片和文件 | 微信账号 | 在插件目录执行 `npm ci && npm pack`，上传离线包 |
| [Devin 适配器](adapter-devin/) `adapter-devin` | 通过 `devin acp` 接入 Devin CLI，支持运行中追加、外部会话导入、托管账号隔离与额度查询 | 本机已安装 `devin` CLI | 目录安装 |
| [DeepSeek 适配器](adapter-deepseek/) `adapter-deepseek` | 通过 `dsh --profile acp` 接入官方 DeepSeek Harness，支持托管账号、API 密钥、主题会话续接与上下文占用 | 本机已安装 `dsh` CLI，宿主支持 ACP `session/resume` 和 `ClientAccount.methods` | 目录安装 |
| [回声测试适配器](adapter-echo/) `adapter-echo` | 无需外部 CLI、不消耗模型 token 的测试成员，支持 `!say` / `!tool` / `!ask` / `!fail` 等指令 | 无 | 目录安装 |
| [Pi 内置适配器](adapter-pi/) `adapter-pi` | 基于 `pi-agent-core` / `pi-ai` / `pi-mcp` 的进程内 Agent Loop 适配器，持 API Key 即用，只接宿主 MCP | Hostlet 密钥页 API Key（四协议） | 在插件目录执行 `npm ci && npm pack`，上传离线包 |

另有一个仅限 macOS 的可选插件：[桌面控制](computer-use/) `computer-use`。它可以查看机主当前的窗口，并在机主逐批批准后操作键盘鼠标。需要 macOS 14 或更新版本，以及 Xcode 命令行工具（用于编译原生程序）。

各插件的配置项、成员可调用的操作和随包 Skill，见各自目录里的 README。

## 安装

所有插件都需要 Node.js 24 或更新版本，以及一个正在运行的 Hostlet。

1. 克隆本仓库，进入要安装的插件目录，按上表准备好依赖。
2. 打开 Hostlet 控制台的「能力扩展」：
   - **从目录安装**：选中插件目录。之后改了代码，在插件页更新这个插件，宿主会从原目录重新同步并热重载它，不用重启宿主；
   - **上传离线包**：上传 `npm pack` 生成的 `.tgz`。
3. 在插件详情里填写配置。密钥由宿主统一保管，不写进插件目录。

也可以让你的 AI CLI 来装：把本仓库地址交给它，让它读完对应插件的 README，再调用 Hostlet 的 `host.plugin_install`。这个操作需要你在审批卡上批准。

支持 npm 插件来源的宿主可以在「能力扩展」输入 `@hostlet-plugins/<id>`，也可以从插件目录选包。目录只收录已发布到 npm 的包。发版时由 **Build the official plugin catalog** 工作流生成 `plugins.json` 并附在 Release 上。如果先发 GitHub Release，再发 npm 包，可在 npm 发布完成后手动重跑该工作流，填入对应标签。

## 写自己的插件

- [`templates/plugin-starter`](templates/plugin-starter/)：最小但完整的起始模板。包含 `plugin.yaml`、`start(ctx)`、配置表单、成员可调用的操作、PDL 主题视图、随包 Skill，还有会把插件装进临时宿主再跑的测试。
- `node scripts/new-plugin.mjs <plugin-id> "显示名"`：复制模板并完成改名。
- [插件开发指南](docs/plugin-development.md)：清单、生命周期、操作与权限、PDL 界面和测试的契约。
- [AI Skill：hostlet-plugin-author](skills/hostlet-plugin-author/SKILL.md)：把它交给 Claude Code、Codex 等 Coding Agent，让它们按契约生成插件。

## 开发

本仓库和 [`hostlet`](https://github.com/mindfn/hostlet) 源码要放在同一个父目录下：

```sh
git clone https://github.com/mindfn/hostlet.git
git clone https://github.com/mindfn/hostlet-plugins.git
cd hostlet && npm ci && npm run build      # 生成插件类型检查需要的 SDK 类型
cd ../hostlet-plugins/<插件目录>
npm ci                                      # 只有带 package-lock.json 的插件需要
npm run typecheck && npm test
```

贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可

[MIT](LICENSE)。`feishu/` 和 `weixin/` 的部分消息处理参照了 MIT 许可的 Clowder AI 连接器，署名见各自目录下的 `LICENSE`。

---

## English

Official external plugins for [Hostlet](https://github.com/mindfn/hostlet), plus a starter template and a guide for writing your own. Each top-level directory is a standalone plugin package: `browser` (shared headless browser for agents), `github` (PR/issue board and tracking), `software-dev` (cross-model review sign-off and a local Git merge gate), `travel` (maps, itineraries and weather), `voice` (dictation and read-aloud), `memory-atlas` and `memory-embed` (optional memory engines), `feishu` and `weixin` (IM bridges), `adapter-devin` (Devin ACP adapter), `adapter-deepseek` (DeepSeek Harness ACP adapter), `adapter-echo` (zero-model Echo test adapter), `adapter-pi` (in-process pi Agent Loop adapter for API keys), and the macOS-only `computer-use`.

Install a plugin from the Hostlet console with **Install from directory** (or upload an `npm pack` archive). Node.js 24+ is required. To write a plugin, run `node scripts/new-plugin.mjs <id>` and read [docs/plugin-development.md](docs/plugin-development.md). You can also hand [skills/hostlet-plugin-author](skills/hostlet-plugin-author/SKILL.md) to your coding agent so it builds a plugin that follows the contract.
