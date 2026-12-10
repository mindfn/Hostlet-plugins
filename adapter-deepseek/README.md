# DeepSeek 适配器（`adapter-deepseek`）

通过 `dsh --profile acp` 接入官方 DeepSeek Harness。成员使用 dsh 的模型和推理等级选项，实例回收后按原主题目录续接，工作台显示工具步骤和上下文占用。

## 安装

1. 准备 Node.js 24.9 或更新版本，以及支持 ACP `session/resume` 的 Hostlet。
2. 安装已验证的 CLI 版本，确认宿主进程的 PATH 能找到 `dsh`。 [官方 CLI](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.5/apps/cli)

   ```sh
   npm install -g @deepseek-ai/dsh@0.2.2-rc.5
   dsh --version
   ```

3. 在 `dsh web` 的「设置 → 模型 → DeepSeek API」保存 API key，或给启动 dsh 的环境设置 `DEEPSEEK_API_KEY`。Hostlet 启动的 dsh 应使用同一个 `DSH_HOME`（默认 `~/.dsh`）。dsh 保存的 key 优先于环境变量。 [官方模型配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/user/guide/providers.md)
4. 在 Hostlet 的「能力扩展 → 从目录安装」选择本目录。添加成员时选择「DeepSeek」。模型和推理等级可沿用 dsh 默认值。

## 会话与用量

DeepSeek Harness 每次处理一条 prompt，Hostlet 将后续消息排队。dsh 在主题目录的 `.dsh/skills` 发现项目技能，并在自己的数据目录保存会话。同一主题续接需要保持 `DSH_HOME` 和主题的物理目录一致。

dsh ACP 上报当前上下文占用和窗口大小。回合 token、账号额度和跨目录会话导入在成员页保持缺省。需要登录或配置 API key 时，Hostlet 会保留 dsh 提供的提示。

## 开发验证

在同级目录准备 Hostlet 源码，按仓库贡献指南构建 SDK 后，在本插件目录运行。

```sh
npm run typecheck
npm test
```
