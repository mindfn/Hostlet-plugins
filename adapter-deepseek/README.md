# DeepSeek 适配器（`adapter-deepseek`）

通过 `dsh --profile acp` 接入官方 DeepSeek Harness。支持本机 dsh 凭据、Hostlet 托管 DeepSeek 账号登录与 Hostlet API 密钥，实例回收后按原主题目录续接，工作台显示工具步骤和上下文占用。

## 安装

1. 准备 Node.js 24.9 或更新版本。插件 `0.1.0-alpha.10` 随包附带官方 DeepSeek 图标（`icon.svg`，同时用于能力扩展页与添加成员列表），在插件详情页提供「客户端版本与升级」单按钮状态机（默认「检查更新」，发现 npm `latest` 新版本后原地切换为「升级客户端」，缺命令时提供「安装客户端」，经本地内嵌终端执行 `npm install -g @deepseek-ai/dsh@latest`），并需要宿主同时支持 ACP `session/resume`、`ClientAccount.methods` 和 `adapter-kit` 的 `createClientSetup`（宿主 5c49391 起，升级方案自带 `latest`）。从旧宿主迁移托管账号时，使用宿主的离线账号转换流程。已有 DeepSeek 账号沿用原编号、目录和凭据，「DeepSeek 账号登录」方式登记为 `login`。
2. 安装已验证的 CLI 版本，确认宿主进程的 PATH 能找到 `dsh`。 [官方 CLI](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5/apps/cli)

   ```sh
   npm install -g @deepseek-ai/dsh@0.2.2-rc.5
   dsh --version
   ```

3. 在 Hostlet 的「能力扩展 → 从目录安装」选择本目录。添加成员时选择「DeepSeek」。

## 凭据与账号

三种方式均可使用，按成员所选凭据自动生效：

1. **Hostlet 托管 DeepSeek 账号**：在「密钥 → 添加客户端账号」选择「DeepSeek」。Hostlet 会为每个账号分配独立 `DSH_HOME` 并清除继承的 `DEEPSEEK_API_KEY`。点击「登录」会在终端拉起隔离环境的 `dsh --profile web --port 0` 打开浏览器完成 DeepSeek 账号登录，凭据写入后终端自动退出；注销由 Hostlet 直接删除该账号目录下的 `.credentials.yaml`，不删会话。绑定托管账号的成员会自动通过 `--patch` 切换到 `deepseek-account` 路由。
2. **Hostlet 托管 API 密钥**：在「密钥」页添加 API 密钥（支持 `anthropic`、`openai`、`openai-responses`、`gemini`）。成员选择该密钥和模型后，插件通过一次性 `--patch` 文件声明独立环境变量 `HOSTLET_DSH_API_KEY`（密钥仅走子进程环境、不落盘），不会被本机 `~/.dsh/.credentials.yaml` 里已存的 `DEEPSEEK_API_KEY` 覆盖。`anthropic` 协议且地址为 `https://api.deepseek.com` / `https://api.deepseek.com/anthropic` 时走 `deepseek-official` 原生路由；其余协议与自定义网关走 `llm-pi-ai` 路由。
3. **本机 dsh 默认凭据**：成员不选 Hostlet 凭据时，沿用宿主默认 `DSH_HOME`（通常 `~/.dsh`）中 `dsh web` 保存的凭据或环境变量 `DEEPSEEK_API_KEY`（dsh 规则下 `.credentials.yaml` 优先于环境变量）。 [官方模型配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/user/guide/providers.md)

## 会话与用量

DeepSeek Harness 每次处理一条 prompt，Hostlet 将后续消息排队。dsh 在主题目录的 `.dsh/skills` 发现项目技能，并在自己的数据目录保存会话。同一主题续接需要保持 `DSH_HOME` 和主题的物理目录一致。

dsh ACP 上报当前上下文占用和窗口大小。回合 token、账号额度和跨目录会话导入在成员页保持缺省。需要登录或配置 API key 时，Hostlet 会保留 dsh 提供的提示。

## 开发验证

在同级目录准备 Hostlet 源码，按仓库贡献指南构建 SDK 后，在本插件目录运行。

```sh
npm run typecheck
npm test
```
