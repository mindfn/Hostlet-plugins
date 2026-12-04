# 参与贡献

欢迎修复问题、改进已有插件，或者投稿新插件。

## 先看边界

Hostlet 的核心保持很小，场景能力都做成插件。插件只能通过宿主公开的服务、钩子、操作和事件与核心协作。如果你的插件必须改核心才能实现，请先到 [hostlet](https://github.com/mindfn/hostlet/issues) 开 Issue，说明缺的是哪种通用能力，不要在插件里绕过宿主。

## 本地准备

独立仓库编写外部插件时，可直接 `npm install -D hostlet` 获取 `hostlet/sdk` 与 `hostlet/adapter-kit` 类型。若在本仓库内联动宿主源码开发和测试，请将两个仓库放在同一个父目录下：

```sh
git clone https://github.com/mindfn/hostlet.git
git clone https://github.com/mindfn/Hostlet-plugins.git hostlet-plugins
cd hostlet && npm ci && npm run build
```

需要 Node.js 24 或更新版本。

## 改已有插件

1. 在插件目录执行 `npm run typecheck` 和 `npm test`，确认都通过。
2. 改了界面，就在隔离宿主上实际点一遍。在 hostlet 目录执行 `HOSTLET_PORT=4190 node bin/hostlet.js --home /tmp/hostlet-try`，再从目录安装你改过的插件。不要拿日常使用的宿主做实验。
3. 改了行为，就同步改 `package.json` 和 `plugin.yaml` 里的版本号，并更新插件的 README。
4. 官方插件发版：先在 npm 对应包的 **Trusted Publisher → GitHub Actions** 绑定 `mindfn` / `Hostlet-plugins` / `publish-plugin.yml` / 环境 `npm`（仅首次发版前绑一次，之后永久免 token），再推送 `<插件目录名>@<版本号>` 标签或在 GitHub Actions 手动运行 **Publish a plugin**，工作流会自动验证测试、通过 OIDC 发布到 npm 并刷新官方插件目录。

## 投稿新插件

1. 用 `node scripts/new-plugin.mjs <plugin-id> "显示名"` 从模板开始，按 [插件开发指南](docs/plugin-development.md) 编写。
2. 插件要有 README，写清它做什么、有哪些前置依赖、有哪些配置项、怎样安装。成员会用到的操作，要在随包 Skill 里讲清什么时候用、怎么用。
3. 删除、花钱、对外发送这类操作用 `agent: 'approve'`，交给机主批准。
4. 运行时用到的 npm 依赖要随包交付。不需要外部依赖的插件更容易被收录。
5. 测试至少覆盖：插件能装进 `testHost()` 并成功启动，每个操作分别以机主和成员身份调用一次。

## 提交 Pull Request 前

- [ ] 改动涉及的插件 `npm run typecheck` 和 `npm test` 都通过
- [ ] 代码、测试夹具和文档里没有个人路径、令牌、真实账号、聊天记录或内网地址
- [ ] TypeScript 只用可擦除语法（宿主直接运行源码）
- [ ] 界面改动附上隔离宿主里的截图
- [ ] 提交信息用英文写，标题说明改动之后的行为

## 安全问题

请不要在公开 Issue 里贴漏洞细节。按 [hostlet 的安全说明](https://github.com/mindfn/hostlet/security) 私下报告。

## 许可

提交贡献即表示你同意它以 [MIT](LICENSE) 许可发布。
