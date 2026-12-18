# @hostlet-plugins/adapter-pi

基于 `@earendil-works/pi-{agent-core,ai,mcp}`（精确锁定 `1.9.0`）的 Hostlet 进程内 Agent Loop 适配器。用户只要在 Hostlet 密钥页配置一条 API Key 即可创建成员运行，无需安装外部 CLI。

## 特性与边界（v1）

- **四协议 API Key 接入**：支持 `openai`（Chat Completions）、`openai-responses`（Responses API）、`anthropic`（Messages API，默认开启提示缓存）、`gemini`（Generative AI），密钥仅通过 `StartInput.key` 内存注入，不读取环境变量、不写盘，天然兼容 `credentialSelector`。
- **只接宿主 MCP 工具面**：v1 不内置本地文件读写或 shell 命令工具（等待独立本地工具 MCP 插件按主题挂载）；平台 MCP 工具免审，外部 MCP 工具经 `Agent.beforeToolCall` 接入宿主标准 `ask`（`allow_once` / `allow_always` / `reject_once`）。
- **线性 JSONL 会话与 `SessionGoneError`**：会话保存于宿主数据目录 `data/adapter-pi/sessions/<sessionId>.jsonl`，首条消息延迟落盘，`systemPrompt` 仅保内存不写入转录；续接文件缺失或损坏抛出 `SessionGoneError` 对齐宿主自动重开与 `handoff` 交接；中途换模型续接由 `pi-ai` 内置 `transformMessages` 处理。
- **原始错误透传与密钥脱敏**：回合失败时不做客户端侧上游错误分类或限流等待计算，只上报脱敏后的原始错误文本，交由宿主统一处理。
- **随包官方图标（`0.1.0-alpha.2`）**：随包附带 `pi.dev` 官方几何标志 `icon.svg`，通过 `plugin.yaml` 与 `/api/plugins/adapter-pi/icon` 在「能力扩展」和「添加成员」列表同步展示。
- **不包含 OAuth 订阅登录**：不声明 `account`，不使用或借用 pi 的 Google AI Ultra OAuth Client，也不读取本机 `~/.pi/agent/auth.json`。

## 构建、测试与安装

```sh
npm ci
npm run typecheck
npm test
npm run build   # 生成 dist/index.mjs 与 dist/THIRD-PARTY-NOTICES.txt
npm pack        # 生成离线安装包 .tgz，上传至 Hostlet「能力扩展」安装
```
